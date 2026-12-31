use super::*;
use serde::Deserialize;

const NODE_META: &str = ".kg-node.json";
const RESOURCE_META: &str = ".kg-resources.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TrashEntry {
    schema_version: u32,
    pub trash_id: Uuid,
    item_type: String,
    pub original_node_id: Uuid,
    pub original_parent_id: Option<String>,
    pub original_relative_path: String,
    pub deleted_at: String,
    payload_relative_path: String,
    payload_fingerprint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DuplicateCandidate {
    pub handle: String,
    pub node_id: String,
    pub relative_path: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegeneratedNode {
    relative_path: String,
    old_node_id: String,
    new_node_id: Uuid,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegenerationResult {
    snapshot: Snapshot,
    completed: Vec<RegeneratedNode>,
    failure: Option<AppError>,
}

fn bad(code: &str, message: &str, path: &Path) -> AppError {
    AppError::new(code, message, Some(path))
}

fn parse_id(value: &str, path: &Path) -> AppResult<Uuid> {
    Uuid::parse_str(value).map_err(|_| bad("VALIDATION_FAILED", "节点或回收标识无效", path))
}

fn existing(root: &Path, relative: &str) -> AppResult<PathBuf> {
    journal::exact_path(root, relative)?.ok_or_else(|| {
        bad(
            "NOT_FOUND_CONFIRMED",
            "操作路径已失效，请先刷新",
            &root.join(relative),
        )
    })
}

fn checked_rename(from: &Path, to: &Path) -> AppResult<()> {
    let parent = to.parent().expect("operation target has parent");
    let name = to
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| bad("VALIDATION_FAILED", "无法解析目标名称", to))?;
    storage::check_free(parent, name, None)?;
    fs::rename(from, to).map_err(|e| AppError::io(e, from))
}

fn replacement_files(path: &Path, id: Uuid) -> [PathBuf; 2] {
    [
        path.with_file_name(format!(".kg-managed-{id}.tmp")),
        path.with_file_name(format!(".kg-managed-{id}.old")),
    ]
}

fn replacement_checks(root: &Path, path: &Path, id: Uuid) -> AppResult<Vec<Check>> {
    replacement_files(path, id)
        .into_iter()
        .map(|file| journal::relative(root, &file).map(Check::absent))
        .collect()
}

pub(super) fn replace_json(path: &Path, expected: &[u8], candidate: &Value, op_id: Uuid) -> AppResult<()> {
    let [temporary, backup] = replacement_files(path, op_id);
    storage::write_new(&temporary, candidate)?;
    let expected_bytes = storage::encoded(candidate)?;
    let (actual, _) = crate::document::read_version(path)?;
    if actual != expected {
        return Err(bad(
            "REVISION_MISMATCH",
            "文件在操作期间发生变化，保留原件及候选",
            path,
        ));
    }
    crate::document::replace_file(path, &temporary, &backup).map_err(|e| AppError::io(e, path))?;
    let (replaced, _) = crate::document::read_version(&backup)?;
    let (actual, _) = crate::document::read_version(path)?;
    if replaced != expected || actual != expected_bytes {
        return Err(bad(
            "REVISION_MISMATCH",
            "文件替换核验失败，保留实际文件与备份",
            path,
        ));
    }
    fs::remove_file(&backup).map_err(|e| AppError::io(e, &backup))
}

fn replace_checks_rel(checks: &[Check], source: &str, target: &str) -> Vec<Check> {
    checks
        .iter()
        .map(|check| match check {
            Check::File {
                relative_path,
                sha256,
                size,
            } => Check::file(
                format!(
                    "{target}{}",
                    relative_path.strip_prefix(source).expect("check in branch")
                ),
                sha256.clone(),
                *size,
            ),
            Check::Directory { relative_path } => Check::directory(format!(
                "{target}{}",
                relative_path.strip_prefix(source).expect("check in branch")
            )),
            Check::Absent { .. } => unreachable!("expected existing branch checks"),
        })
        .collect()
}

fn branch_fingerprint(checks: &[Check], source: &str) -> AppResult<String> {
    let portable = replace_checks_rel(checks, source, "payload");
    Ok(format!(
        "{:x}",
        Sha256::digest(storage::encoded(&portable)?)
    ))
}

fn split_parent(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

impl SyncEngine {
    fn mutation_snapshot(&mut self, reason: &str) -> AppResult<Snapshot> {
        self.full(reason)?;
        self.project_index();
        Ok(self.snapshot())
    }

    fn recorded_node_checks(&self, relative: &str, id: &str) -> AppResult<Vec<Check>> {
        let root = &self.session.root;
        let directory = existing(root, relative)?;
        let (state, _) = self
            .published
            .as_ref()
            .ok_or_else(|| bad("MANAGED_EXTERNAL", "缺少节点的受管身份记录", &directory))?;
        let node_path = existing(root, &format!("{relative}/{NODE_META}"))?;
        let node: Node = storage::read_json(&node_path, "Node")?;
        if !node.node_id.eq_ignore_ascii_case(id) {
            return Err(bad("NODE_IDENTITY_DAMAGED", "节点身份已变化", &node_path));
        }
        let checks = [NODE_META, RESOURCE_META]
            .iter()
            .map(|name| {
                let file = format!("{relative}/{name}");
                let actual = existing(root, &file)?;
                let (_, fp) = crate::document::read_version(&actual)?;
                if state.entries.get(&format!("{id}/{name}")) != Some(&fp.sha256) {
                    return Err(bad(
                        "MANAGED_EXTERNAL",
                        "节点或资源清单与管理指纹不一致",
                        &actual,
                    ));
                }
                Ok(Check::file(file, fp.sha256, fp.size))
            })
            .collect::<AppResult<Vec<_>>>()?;
        self.session_resource_check(&directory)?;
        Ok(checks)
    }

    fn branch_checks(
        &self,
        relative: &str,
        id: &str,
        capture_payload: bool,
    ) -> AppResult<Vec<Check>> {
        let root = &self.session.root;
        let source = existing(root, relative)?;
        let (state, _) = self
            .published
            .as_ref()
            .ok_or_else(|| bad("MANAGED_EXTERNAL", "缺少节点分支的受管身份记录", &source))?;
        if state.expected_id(relative) != Some(id) {
            return Err(bad(
                "NODE_IDENTITY_DAMAGED",
                "分支身份与登记路径不符",
                &source,
            ));
        }
        let mut pending = vec![(source, false)];
        let mut checks = Vec::new();
        while let Some((directory, in_resource)) = pending.pop() {
            let relative = journal::relative(root, &directory)?;
            let nested = directory.join("workspace.json");
            if !in_resource
                && nested.is_file()
                && !storage::is_reparse(&nested)?
                && storage::read_json::<Workspace>(&nested, "Workspace").is_ok()
            {
                return Err(bad(
                    "NESTED_WORKSPACE",
                    "分支包含另一个知识库，停止目录写入",
                    &directory,
                ));
            }
            let tracked = !in_resource
                && (state.expected_id(&relative).is_some()
                    || directory.join(NODE_META).exists()
                    || directory.join(RESOURCE_META).exists());
            if tracked {
                let id = state.expected_id(&relative).ok_or_else(|| {
                    bad(
                        "MANAGED_EXTERNAL",
                        "分支包含未核验节点或重复身份副本",
                        &directory,
                    )
                })?;
                checks.extend(self.recorded_node_checks(&relative, id)?);
            }
            if capture_payload {
                checks.push(Check::directory(relative));
            }
            for child in fs::read_dir(&directory).map_err(|e| AppError::io(e, &directory))? {
                let child = child.map_err(|e| AppError::io(e, &directory))?;
                let path = child.path();
                if storage::is_reparse(&path)? {
                    return Err(bad("REPARSE_SKIPPED", "分支包含重解析点，原件保留", &path));
                }
                let kind = child.file_type().map_err(|e| AppError::io(e, &path))?;
                if kind.is_dir() {
                    let nested_resource = in_resource
                        || (tracked
                            && child
                                .file_name()
                                .to_string_lossy()
                                .eq_ignore_ascii_case("__kg_resources"));
                    pending.push((path, nested_resource));
                } else if capture_payload
                    && (!tracked
                        || ![NODE_META, RESOURCE_META]
                            .iter()
                            .any(|name| child.file_name() == *name))
                {
                    let file = journal::relative(root, &path)?;
                    let (sha256, size) = journal::fingerprint_file(&path)?;
                    checks.push(Check::file(file, sha256, size));
                }
            }
        }
        checks.sort_by(|left, right| left.relative_path().cmp(right.relative_path()));
        Ok(checks)
    }

    fn destination(&self, parent_id: Option<&str>, kind: &NodeKind) -> AppResult<PathBuf> {
        let Some(parent_id) = parent_id else {
            return Ok(self.session.root.clone());
        };
        self.authorize(Some(parent_id))?;
        let parent = self.session.get_node(parent_id)?;
        let directory = self.session.node_path(&parent)?;
        if parent.node.node_kind == NodeKind::Topic && *kind == NodeKind::Category {
            return Err(bad(
                "INVALID_HIERARCHY",
                "Topic 只允许包含 Topic",
                &directory,
            ));
        }
        Ok(directory)
    }

    pub(crate) fn move_node(&mut self, id: &str, parent_id: Option<&str>) -> AppResult<Snapshot> {
        self.authorize(Some(id))?;
        let node = self.session.get_node(id)?;
        let source = self.session.node_path(&node)?;
        let parent = self.destination(parent_id, &node.node.node_kind)?;
        if source == parent || parent.starts_with(&source) {
            return Err(bad("NODE_CYCLE", "无法移动到当前节点或其后代", &parent));
        }
        if source.parent() == Some(parent.as_path()) {
            return Ok(self.snapshot());
        }
        let name = source
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| bad("VALIDATION_FAILED", "无法解析节点名称", &source))?;
        storage::check_name(name, parent == self.session.root)?;
        storage::check_free(&parent, name, None)?;
        let target = parent.join(name);
        let target_relative = journal::relative(&self.session.root, &target)?;
        let before = self.branch_checks(&node.relative_path, &node.node.node_id, false)?;
        let mut after = replace_checks_rel(&before, &node.relative_path, &target_relative);
        after.push(Check::absent(node.relative_path.clone()));
        let mut operation = Operation::new(
            self.session.workspace_id,
            journal::Kind::NodeMove,
            parse_id(id, &source)?,
            target_relative.clone(),
            [before, vec![Check::absent(target_relative)]].concat(),
            after,
        );
        operation.source_relative_path = Some(node.relative_path);
        self.run_recorded(|_, prepare| {
            prepare(operation)?;
            checked_rename(&source, &target)
        })?;
        self.mutation_snapshot("app-move")
    }

    pub(crate) fn change_node_kind(&mut self, id: &str, kind: NodeKind) -> AppResult<Snapshot> {
        self.authorize(Some(id))?;
        let node = self.session.get_node(id)?;
        let path = self.session.node_path(&node)?;
        self.destination(node.parent_id.as_deref(), &kind)?;
        if node.node.node_kind == kind {
            return Ok(self.snapshot());
        }
        self.branch_checks(&node.relative_path, &node.node.node_id, false)?;
        if kind == NodeKind::Topic {
            for entry in fs::read_dir(&path).map_err(|e| AppError::io(e, &path))? {
                let entry = entry.map_err(|e| AppError::io(e, &path))?;
                if !entry
                    .file_type()
                    .map_err(|e| AppError::io(e, &entry.path()))?
                    .is_dir()
                    || entry.file_name() == "__kg_resources"
                {
                    continue;
                }
                let metadata = entry.path().join(NODE_META);
                match storage::read_json::<Node>(&metadata, "Node") {
                    Ok(child) if child.node_kind == NodeKind::Category => {
                        return Err(bad(
                            "INVALID_HIERARCHY",
                            "存在 Category 子节点，不能改为 Topic",
                            &metadata,
                        ));
                    }
                    Ok(_) => {}
                    Err(error) if error.code == "NOT_FOUND_CONFIRMED" => {}
                    Err(error) => return Err(error),
                }
            }
        }
        let metadata = path.join(NODE_META);
        let (original, fp) = crate::document::read_version(&metadata)?;
        let mut edited: Value = serde_json::from_slice(&original)
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&metadata)))?;
        edited["nodeKind"] = if kind == NodeKind::Category {
            "category".into()
        } else {
            "topic".into()
        };
        let metadata_rel = format!("{}/{NODE_META}", node.relative_path);
        let resource_rel = format!("{}/{RESOURCE_META}", node.relative_path);
        let (_, resource) = crate::document::read_version(&path.join(RESOURCE_META))?;
        let unchanged = Check::file(resource_rel, resource.sha256, resource.size);
        let mut operation = Operation::new(
            self.session.workspace_id,
            journal::Kind::NodeKindChange,
            parse_id(id, &path)?,
            node.relative_path,
            vec![
                Check::file(metadata_rel.clone(), fp.sha256, fp.size),
                unchanged.clone(),
            ],
            vec![
                Check::bytes(metadata_rel, &storage::encoded(&edited)?),
                unchanged,
            ],
        );
        let op_id = operation.operation_id;
        operation.require_absent(replacement_checks(&self.session.root, &metadata, op_id)?);
        self.run_recorded(|_, prepare| {
            prepare(operation)?;
            replace_json(&metadata, &original, &edited, op_id)
        })?;
        self.mutation_snapshot("app-change-kind")
    }

    pub(crate) fn trash_node(&mut self, id: &str) -> AppResult<Snapshot> {
        self.authorize(Some(id))?;
        let node = self.session.get_node(id)?;
        let source = self.session.node_path(&node)?;
        let trash = managed::checked_directory(&self.session.root, "trash")?;
        let trash_id = Uuid::new_v4();
        let folder = trash.join(trash_id.to_string());
        let entry_path = folder.join("entry.json");
        let payload = folder.join("payload");
        let folder_relative = journal::relative(&self.session.root, &folder)?;
        let payload_relative = journal::relative(&self.session.root, &payload)?;
        let entry_relative = journal::relative(&self.session.root, &entry_path)?;
        let original = self.branch_checks(&node.relative_path, &node.node.node_id, true)?;
        let entry = TrashEntry {
            schema_version: 1,
            trash_id,
            item_type: "node".into(),
            original_node_id: parse_id(id, &source)?,
            original_parent_id: node.parent_id,
            original_relative_path: node.relative_path.clone(),
            deleted_at: chrono::Utc::now().to_rfc3339(),
            payload_relative_path: payload_relative.clone(),
            payload_fingerprint: branch_fingerprint(&original, &node.relative_path)?,
        };
        let mut after = replace_checks_rel(&original, &node.relative_path, &payload_relative);
        after.push(Check::absent(node.relative_path.clone()));
        after.push(Check::bytes(entry_relative, &storage::encoded(&entry)?));
        let mut operation = Operation::new(
            self.session.workspace_id,
            journal::Kind::NodeDelete,
            entry.original_node_id,
            payload_relative,
            [original, vec![Check::absent(folder_relative)]].concat(),
            after,
        );
        operation.source_relative_path = Some(node.relative_path);
        self.run_recorded(|_, prepare| {
            prepare(operation)?;
            fs::create_dir(&folder).map_err(|e| AppError::io(e, &folder))?;
            storage::write_new(&entry_path, &entry)?;
            checked_rename(&source, &payload)
        })?;
        self.mutation_snapshot("app-delete")
    }

    fn read_trash_entry(&self, id: Uuid) -> AppResult<TrashEntry> {
        let root = &self.session.root;
        let folder = format!(".kg/trash/{id}");
        let entry_relative = format!("{folder}/entry.json");
        let payload_relative = format!("{folder}/payload");
        let path = existing(root, &entry_relative)?;
        let (bytes, fp) = crate::document::read_version(&path)?;
        let trusted = self
            .published
            .as_ref()
            .and_then(|(state, _)| state.entries.get(&entry_relative));
        if trusted != Some(&fp.sha256) || self.pending_at(&payload_relative) {
            return Err(bad("MANAGED_EXTERNAL", "回收记录指纹不符或仍在处理", &path));
        }
        let entry: TrashEntry = serde_json::from_slice(&bytes)
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&path)))?;
        if entry.schema_version != 1
            || entry.item_type != "node"
            || entry.trash_id != id
            || entry.payload_relative_path != payload_relative
        {
            return Err(bad("FORMAT_INVALID", "回收元数据无效", &path));
        }
        Ok(entry)
    }

    pub(super) fn verify_trash_path(&self, relative: &str) -> AppResult<()> {
        let root = &self.session.root;
        let tail = relative.strip_prefix(".kg/trash/").unwrap_or_default();
        let id = tail
            .split('/')
            .next()
            .and_then(|id| Uuid::parse_str(id).ok());
        let Some(id) = id else {
            if journal::exact_path(root, relative)?.is_none() {
                return Ok(());
            }
            return Err(bad(
                "MANAGED_EXTERNAL",
                "回收区存在来源未确认的对象",
                &root.join(relative),
            ));
        };
        let folder = format!(".kg/trash/{id}");
        let key = format!("{folder}/entry.json");
        let tracked = self
            .published
            .as_ref()
            .is_some_and(|(state, _)| state.entries.contains_key(&key));
        if !tracked && journal::exact_path(root, &folder)?.is_none() {
            return Ok(());
        }
        let entry = self.read_trash_entry(id)?;
        self.branch_checks(
            &entry.payload_relative_path,
            &entry.original_node_id.to_string(),
            false,
        )?;
        Ok(())
    }

    pub(crate) fn list_trash(&self) -> AppResult<Vec<TrashEntry>> {
        self.check_managed(None)?;
        let trash = managed::checked_directory(&self.session.root, "trash")?;
        let mut items = Vec::new();
        for child in fs::read_dir(&trash).map_err(|e| AppError::io(e, &trash))? {
            let child = child.map_err(|e| AppError::io(e, &trash))?;
            let Some(id) = child
                .file_name()
                .to_str()
                .and_then(|s| Uuid::parse_str(s).ok())
            else {
                continue;
            };
            if let Ok(entry) = self.read_trash_entry(id) {
                items.push(entry);
            }
        }
        items.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at));
        Ok(items)
    }

    pub(crate) fn restore_node(&mut self, trash_id: &str) -> AppResult<Snapshot> {
        self.authorize(None)?;
        let root = &self.session.root;
        let entry = self.read_trash_entry(parse_id(trash_id, root)?)?;
        let source = existing(root, &entry.payload_relative_path)?;
        let node: Node = storage::read_json(&source.join(NODE_META), "Node")?;
        let parent = self.destination(entry.original_parent_id.as_deref(), &node.node_kind)?;
        let (original_parent, name) = split_parent(&entry.original_relative_path);
        let actual_parent = if parent == *root {
            String::new()
        } else {
            journal::relative(root, &parent)?
        };
        if actual_parent != original_parent {
            return Err(bad(
                "RESTORE_LOCATION_CHANGED",
                "原父节点的路径已变化，保留回收内容",
                &parent,
            ));
        }
        storage::check_name(name, parent == *root)?;
        storage::check_free(&parent, name, None)?;
        let target = parent.join(name);
        let target_relative = journal::relative(root, &target)?;
        let folder = source.parent().expect("trash payload parent").to_path_buf();
        let folder_relative = journal::relative(root, &folder)?;
        let entry_path = folder.join("entry.json");
        let entry_relative = journal::relative(root, &entry_path)?;
        let mut before = self.branch_checks(
            &entry.payload_relative_path,
            &entry.original_node_id.to_string(),
            true,
        )?;
        if branch_fingerprint(&before, &entry.payload_relative_path)? != entry.payload_fingerprint {
            return Err(bad(
                "MANAGED_EXTERNAL",
                "回收内容与记录不一致，保留现场",
                &source,
            ));
        }
        if fs::read_dir(&folder)
            .map_err(|e| AppError::io(e, &folder))?
            .count()
            != 2
        {
            return Err(bad(
                "MANAGED_EXTERNAL",
                "回收目录包含额外记录，保留现场",
                &folder,
            ));
        }
        let mut after = replace_checks_rel(&before, &entry.payload_relative_path, &target_relative);
        let (_, entry_fp) = crate::document::read_version(&entry_path)?;
        before.push(Check::file(
            entry_relative,
            entry_fp.sha256.clone(),
            entry_fp.size,
        ));
        before.push(Check::absent(target_relative.clone()));
        after.push(Check::absent(folder_relative));
        let mut operation = Operation::new(
            self.session.workspace_id,
            journal::Kind::NodeRestore,
            entry.original_node_id,
            target_relative,
            before,
            after,
        );
        operation.source_relative_path = Some(entry.payload_relative_path);
        self.run_recorded(|_, prepare| {
            prepare(operation)?;
            checked_rename(&source, &target)?;
            if crate::document::read_version(&entry_path)?.1.sha256 != entry_fp.sha256 {
                return Err(bad(
                    "MANAGED_EXTERNAL",
                    "确认期间回收记录已变化，保留现场",
                    &entry_path,
                ));
            }
            fs::remove_file(&entry_path).map_err(|e| AppError::io(e, &entry_path))?;
            fs::remove_dir(&folder).map_err(|e| AppError::io(e, &folder))
        })?;
        self.mutation_snapshot("app-restore")
    }

    fn refresh_duplicate_scope(&mut self) -> AppResult<()> {
        self.check_managed(None)?;
        self.observe_managed();
        let mut audit = Self::begin("duplicate-scope", true);
        let root = self.session.root.clone();
        // An event batch can see the copy root before its descendants. Preview and
        // confirmation both walk the actual tree without registering or publishing anything.
        let nodes = self.walk(root, None, true, &mut audit, &mut vec![]);
        self.snapshot.nodes = nodes;
        self.finish(audit);
        Ok(())
    }

    pub(crate) fn duplicate_candidates(&mut self) -> AppResult<Vec<DuplicateCandidate>> {
        self.refresh_duplicate_scope()?;
        let mut candidates = Vec::new();
        self.duplicate_handles.clear();
        for candidate in &self.duplicate_nodes {
            let handle = Uuid::new_v4().to_string();
            let scope = self.duplicate_scope(&candidate.relative_path)?;
            candidates.push(DuplicateCandidate {
                handle: handle.clone(),
                node_id: candidate.node.node_id.clone(),
                relative_path: candidate.relative_path.clone(),
                paths: scope.into_iter().map(|node| node.relative_path).collect(),
            });
            self.duplicate_handles
                .insert(handle, candidate.relative_path.clone());
        }
        Ok(candidates)
    }

    fn duplicate_scope(&self, relative: &str) -> AppResult<Vec<NodeDto>> {
        let mut scope: Vec<_> = self
            .quarantined_nodes
            .iter()
            .chain(&self.snapshot.nodes)
            .filter(|node| journal::scoped(relative, &node.relative_path))
            .cloned()
            .collect();
        scope.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        if scope.is_empty() {
            return Err(bad(
                "NOT_FOUND_CONFIRMED",
                "重复身份分支已变化，请刷新",
                &self.session.root.join(relative),
            ));
        }
        Ok(scope)
    }

    pub(crate) fn regenerate_ids(
        &mut self,
        handle: &str,
        confirmed_paths: &[String],
    ) -> AppResult<RegenerationResult> {
        self.authorize(None)?;
        let relative = self.duplicate_handles.get(handle).cloned().ok_or_else(|| {
            AppError::new(
                "INVALID_HANDLE",
                "请选择当前重复身份候选，并确认改写范围",
                None,
            )
        })?;
        self.refresh_duplicate_scope()?;
        let scope = self.duplicate_scope(&relative)?;
        let current_paths = scope
            .iter()
            .map(|node| node.relative_path.as_str())
            .collect::<Vec<_>>();
        if !current_paths
            .iter()
            .copied()
            .eq(confirmed_paths.iter().map(String::as_str))
        {
            return Err(AppError::new(
                "SCOPE_CHANGED",
                "重复身份处理范围发生变化，请重新确认",
                None,
            ));
        }
        if !self
            .duplicate_nodes
            .iter()
            .any(|node| node.relative_path == relative)
        {
            return Err(AppError::new(
                "SCOPE_CHANGED",
                "所选路径已不处于重复身份冲突中",
                None,
            ));
        }
        let root = &self.session.root;
        if self.alarms.values().any(|issue| {
            Path::new(&issue.path).starts_with(root.join(&relative))
                && matches!(
                    issue.code.as_str(),
                    "MANAGED_EXTERNAL"
                        | "NODE_IDENTITY_DAMAGED"
                        | "TEMP_UNAVAILABLE"
                        | "REPARSE_SKIPPED"
                        | "NESTED_WORKSPACE"
                )
        }) {
            return Err(bad(
                "MANAGED_EXTERNAL",
                "重复分支含无法核验的受管资料",
                &root.join(&relative),
            ));
        }
        for node in &scope {
            self.recorded_node_checks(&node.relative_path, &node.node.node_id)?;
        }
        self.duplicate_handles.remove(handle);
        let mut completed = Vec::new();
        let mut failure = None;
        for node in &scope {
            match self.regenerate_one(node) {
                Ok(item) => completed.push(item),
                Err(error) if completed.is_empty() => return Err(error),
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        let snapshot = self.mutation_snapshot("app-regenerate")?;
        Ok(RegenerationResult {
            snapshot,
            completed,
            failure,
        })
    }

    fn regenerate_one(&mut self, node: &NodeDto) -> AppResult<RegeneratedNode> {
        let root = &self.session.root;
        let relative = &node.relative_path;
        let old_id = &node.node.node_id;
        let target = existing(root, relative)?.join(NODE_META);
        let old_uuid = parse_id(old_id, &target)?;
        let new_id = Uuid::new_v4();
        let mut before = self.recorded_node_checks(relative, old_id)?;
        let mut after = before.clone();
        let (original, fp) = crate::document::read_version(&target)?;
        if !matches!(&before[0], Check::File { sha256, .. } if sha256 == &fp.sha256) {
            return Err(bad(
                "REVISION_MISMATCH",
                "节点元数据在确认期间发生变化",
                &target,
            ));
        }
        let mut edited: Value = serde_json::from_slice(&original)
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&target)))?;
        edited["nodeId"] = new_id.to_string().into();
        after[0] = Check::bytes(
            format!("{relative}/{NODE_META}"),
            &storage::encoded(&edited)?,
        );

        let mut survivors = Vec::new();
        for candidate in &self.duplicate_nodes {
            if candidate.relative_path == *relative
                || !candidate.node.node_id.eq_ignore_ascii_case(old_id)
            {
                continue;
            }
            // A previous item in this same explicit operation may already have a new identity.
            let path = existing(root, &candidate.relative_path)?.join(NODE_META);
            let actual: Node = storage::read_json(&path, "Node")?;
            if actual.node_id.eq_ignore_ascii_case(old_id) {
                let checks = self.recorded_node_checks(&candidate.relative_path, old_id)?;
                before.extend(checks.clone());
                after.extend(checks);
                survivors.push(candidate.relative_path.clone());
            }
        }
        let previous = self
            .published
            .as_ref()
            .and_then(|(state, _)| state.previous_path(old_id));
        let retained = if survivors.len() == 1 {
            survivors.first().cloned()
        } else {
            previous.and_then(|previous| survivors.iter().find(|path| *path == previous).cloned())
        };

        let workspace_path = root.join("workspace.json");
        let workspace_change = if survivors.len() != 1
            && self
                .snapshot
                .workspace
                .state
                .recent_items
                .iter()
                .any(|item| item.node_id.eq_ignore_ascii_case(old_id))
        {
            let (bytes, fp) = crate::document::read_version(&workspace_path)?;
            let mut value: Value = serde_json::from_slice(&bytes).map_err(|e| {
                AppError::new("FORMAT_INVALID", e.to_string(), Some(&workspace_path))
            })?;
            let recent = value["state"]["recentItems"]
                .as_array_mut()
                .ok_or_else(|| {
                    bad(
                        "FORMAT_INVALID",
                        "知识库最近访问记录格式无效",
                        &workspace_path,
                    )
                })?;
            recent.retain(|item| {
                !item["nodeId"]
                    .as_str()
                    .is_some_and(|value| value.eq_ignore_ascii_case(old_id))
            });
            before.push(Check::file("workspace.json".into(), fp.sha256, fp.size));
            after.push(Check::bytes(
                "workspace.json".into(),
                &storage::encoded(&value)?,
            ));
            Some((bytes, value))
        } else {
            None
        };

        let mut operation = Operation::new(
            self.session.workspace_id,
            journal::Kind::NodeRegenerate,
            old_uuid,
            relative.clone(),
            before,
            after,
        );
        operation.new_node_id = Some(new_id);
        operation.retain_old_id = !survivors.is_empty();
        operation.retained_relative_path = retained;
        let op_id = operation.operation_id;
        operation.require_absent(replacement_checks(root, &target, op_id)?);
        if workspace_change.is_some() {
            operation.require_absent(replacement_checks(root, &workspace_path, op_id)?);
        }
        self.run_recorded(|_, prepare| {
            prepare(operation)?;
            replace_json(&target, &original, &edited, op_id)?;
            if let Some((bytes, value)) = workspace_change {
                replace_json(&workspace_path, &bytes, &value, op_id)?;
            }
            Ok(())
        })?;
        Ok(RegeneratedNode {
            relative_path: relative.clone(),
            old_node_id: old_id.clone(),
            new_node_id: new_id,
        })
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> (Self, SyncEngine) {
            let root = std::env::temp_dir().join(format!("kg-d104-node-{}", Uuid::new_v4()));
            let session = WorkspaceSession::create(&root, "D1-04").unwrap();
            (Self { root }, SyncEngine::new(session).unwrap())
        }

        fn copy_folder(source: &Path, target: &Path) {
            fs::create_dir(target).unwrap();
            for child in fs::read_dir(source).unwrap() {
                let child = child.unwrap();
                let destination = target.join(child.file_name());
                if child.file_type().unwrap().is_dir() {
                    Self::copy_folder(&child.path(), &destination);
                } else {
                    fs::copy(child.path(), destination).unwrap();
                }
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn node(engine: &mut SyncEngine, parent: Option<&str>, name: &str, kind: NodeKind) -> String {
        let snapshot = engine
            .run_recorded(|session, prepare| {
                session.create_node_recorded(parent, name, kind, prepare)
            })
            .unwrap();
        let id = snapshot
            .nodes
            .iter()
            .find(|node| node.node.title == name)
            .unwrap()
            .node
            .node_id
            .clone();
        engine.full("test-create").unwrap();
        id
    }

    #[test]
    fn move_kind_trash_and_restore_keep_branch_identity_and_file_bytes() {
        let (fixture, mut engine) = Fixture::new();
        let first = node(&mut engine, None, "甲", NodeKind::Category);
        let second = node(&mut engine, None, "乙", NodeKind::Category);
        let child = node(&mut engine, Some(&first), "子", NodeKind::Category);
        let leaf = node(&mut engine, Some(&child), "正文", NodeKind::Topic);
        let data = fs::read(fixture.root.join("甲/子/正文/content.json")).unwrap();

        assert_eq!(
            engine.move_node(&first, Some(&child)).unwrap_err().code,
            "NODE_CYCLE"
        );
        assert_eq!(
            engine
                .change_node_kind(&first, NodeKind::Topic)
                .unwrap_err()
                .code,
            "INVALID_HIERARCHY"
        );
        let moved = engine.move_node(&child, Some(&second)).unwrap();
        assert!(moved
            .nodes
            .iter()
            .any(|node| node.node.node_id == leaf && node.relative_path == "乙/子/正文"));
        assert!(!fixture.root.join("甲/子").exists());
        assert_eq!(
            fs::read(fixture.root.join("乙/子/正文/content.json")).unwrap(),
            data
        );
        assert_eq!(
            engine
                .change_node_kind(&child, NodeKind::Topic)
                .unwrap()
                .nodes
                .iter()
                .find(|node| node.node.node_id == child)
                .unwrap()
                .node
                .node_kind,
            NodeKind::Topic
        );
        assert_eq!(
            engine
                .change_node_kind(&leaf, NodeKind::Category)
                .unwrap_err()
                .code,
            "INVALID_HIERARCHY"
        );

        let removed = engine.trash_node(&child).unwrap();
        assert!(removed
            .nodes
            .iter()
            .all(|node| node.node.node_id != child && node.node.node_id != leaf));
        assert!(!fixture.root.join("乙/子").exists());
        let entries = engine.list_trash().unwrap();
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(entry.original_parent_id.as_deref(), Some(second.as_str()));
        assert_eq!(
            fs::read(
                fixture
                    .root
                    .join(&entry.payload_relative_path)
                    .join("正文/content.json")
            )
            .unwrap(),
            data
        );
        let trash_dir = fixture
            .root
            .join(&entry.payload_relative_path)
            .parent()
            .unwrap()
            .to_path_buf();
        assert!(engine.operation_log().unwrap().pending().is_empty());
        let restored = engine.restore_node(&entry.trash_id.to_string()).unwrap();
        assert!(restored
            .nodes
            .iter()
            .any(|node| node.node.node_id == leaf && node.relative_path == "乙/子/正文"));
        assert_eq!(
            fs::read(fixture.root.join("乙/子/正文/content.json")).unwrap(),
            data
        );
        assert!(!trash_dir.exists());
        assert!(engine.list_trash().unwrap().is_empty());
        assert!(engine.operation_log().unwrap().pending().is_empty());
    }

    #[test]
    fn duplicate_confirmation_changes_only_selected_subtree_ids() {
        let (fixture, mut engine) = Fixture::new();
        let source = node(&mut engine, None, "根", NodeKind::Category);
        let leaf = node(&mut engine, Some(&source), "叶", NodeKind::Topic);
        Fixture::copy_folder(&fixture.root.join("根"), &fixture.root.join("副本"));
        let old_content = fs::read(fixture.root.join("副本/叶/content.json")).unwrap();
        let old_manifest = fs::read(fixture.root.join("副本/叶/.kg-resources.json")).unwrap();
        engine.full("duplicate-copy").unwrap();
        assert!(engine
            .snapshot
            .nodes
            .iter()
            .all(|n| n.node.node_id != source && n.node.node_id != leaf));
        let candidates = engine.duplicate_candidates().unwrap();
        assert!(candidates.iter().any(|c| c.relative_path == "根"));
        let selected = candidates
            .iter()
            .find(|c| c.relative_path == "副本")
            .unwrap();
        assert_eq!(
            engine
                .regenerate_ids(&selected.handle, &[])
                .unwrap_err()
                .code,
            "SCOPE_CHANGED"
        );
        let repaired = engine
            .regenerate_ids(&selected.handle, &selected.paths)
            .unwrap();
        assert!(repaired.failure.is_none());
        assert_eq!(repaired.completed.len(), 2);
        assert_eq!(repaired.completed[0].old_node_id, source);
        assert_eq!(repaired.completed[1].old_node_id, leaf);
        assert!(repaired
            .snapshot
            .nodes
            .iter()
            .any(|n| n.node.node_id == leaf && n.relative_path == "根/叶"));
        assert!(repaired
            .snapshot
            .nodes
            .iter()
            .any(|n| n.relative_path == "副本/叶" && n.node.node_id != leaf));
        assert_eq!(
            fs::read(fixture.root.join("副本/叶/content.json")).unwrap(),
            old_content
        );
        assert_eq!(
            fs::read(fixture.root.join("副本/叶/.kg-resources.json")).unwrap(),
            old_manifest
        );
        assert!(engine.operation_log().unwrap().pending().is_empty());
    }

    #[test]
    fn reader_cannot_use_new_write_entries_and_tampered_trash_stays_preserved() {
        let (fixture, mut engine) = Fixture::new();
        let parent = node(&mut engine, None, "原目录", NodeKind::Category);
        let leaf = node(&mut engine, Some(&parent), "叶", NodeKind::Topic);
        let reader_session = WorkspaceSession::open(&fixture.root).unwrap();
        let mut reader = SyncEngine::new(reader_session).unwrap();
        assert_eq!(reader.move_node(&leaf, None).unwrap_err().code, "READ_ONLY");
        assert_eq!(
            reader
                .change_node_kind(&leaf, NodeKind::Category)
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(reader.trash_node(&leaf).unwrap_err().code, "READ_ONLY");
        assert_eq!(
            reader
                .restore_node(&Uuid::new_v4().to_string())
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(
            reader.regenerate_ids("expired", &[]).unwrap_err().code,
            "READ_ONLY"
        );
        drop(reader);

        engine.trash_node(&leaf).unwrap();
        let entry = engine.list_trash().unwrap().remove(0);
        let path = fixture
            .root
            .join(format!(".kg/trash/{}/entry.json", entry.trash_id));
        fs::write(&path, b"{\"invalid\":true}\n").unwrap();
        assert_eq!(
            engine
                .restore_node(&entry.trash_id.to_string())
                .unwrap_err()
                .code,
            "MANAGED_EXTERNAL"
        );
        assert_eq!(fs::read(path).unwrap(), b"{\"invalid\":true}\n");
        assert!(fixture.root.join(&entry.payload_relative_path).is_dir());
        assert!(!fixture.root.join("原目录/叶").exists());
    }

    #[test]
    fn actual_branch_preflight_and_payload_data_protect_before_watcher() {
        let (fixture, mut engine) = Fixture::new();
        let parent = node(&mut engine, None, "甲", NodeKind::Category);
        let destination = node(&mut engine, None, "乙", NodeKind::Category);
        let branch = node(&mut engine, Some(&parent), "待移动", NodeKind::Topic);

        let path = fixture.root.join("甲/待移动");
        let nested = path.join("外来库");
        fs::create_dir(&nested).unwrap();
        fs::copy(
            fixture.root.join("workspace.json"),
            nested.join("workspace.json"),
        )
        .unwrap();
        assert_eq!(
            engine
                .move_node(&branch, Some(&destination))
                .unwrap_err()
                .code,
            "NESTED_WORKSPACE"
        );
        fs::remove_file(nested.join("workspace.json")).unwrap();
        fs::remove_dir(nested).unwrap();

        let copied = path.join("尚未核验的外部节点");
        Fixture::copy_folder(&fixture.root.join("乙"), &copied);
        assert_eq!(
            engine.trash_node(&branch).unwrap_err().code,
            "MANAGED_EXTERNAL"
        );
        assert!(copied.join(".kg-node.json").is_file());
        fs::rename(copied, fixture.root.join("收到的外部节点")).unwrap();
        fs::write(path.join("普通资料.txt"), b"business file").unwrap();
        engine.trash_node(&branch).unwrap();
        let entry = engine.list_trash().unwrap().remove(0);
        let payload = fixture.root.join(&entry.payload_relative_path);
        assert_eq!(
            fs::read(payload.join("普通资料.txt")).unwrap(),
            b"business file"
        );
        let trash_id = entry.trash_id.to_string();
        fs::write(payload.join("content.json"), b"external bytes").unwrap();
        assert_eq!(
            engine.restore_node(&trash_id).unwrap_err().code,
            "MANAGED_EXTERNAL"
        );
        assert!(!path.exists());
        assert_eq!(
            fs::read(payload.join("content.json")).unwrap(),
            b"external bytes"
        );
    }

    #[test]
    fn reader_observes_committed_recent_cleanup_and_rejects_untracked_root_edit() {
        let (fixture, mut writer) = Fixture::new();
        let source = node(&mut writer, None, "来源", NodeKind::Category);
        let leaf = node(&mut writer, Some(&source), "旧访问节点", NodeKind::Topic);
        let root_file = fixture.root.join("workspace.json");
        let (bytes, fp) = crate::document::read_version(&root_file).unwrap();
        let mut workspace: Value = serde_json::from_slice(&bytes).unwrap();
        workspace["state"]["recentItems"] = serde_json::json!([
            {"nodeId":source,"accessedAt":"2026-01-01T00:00:00Z"},
            {"nodeId":leaf,"accessedAt":"2026-01-01T00:00:00Z"}
        ]);
        let mut before = writer.recorded_node_checks("来源", &source).unwrap();
        let mut after = before.clone();
        before.push(Check::file("workspace.json".into(), fp.sha256, fp.size));
        after.push(Check::bytes(
            "workspace.json".into(),
            &storage::encoded(&workspace).unwrap(),
        ));
        let operation = Operation::new(
            writer.session.workspace_id,
            journal::Kind::NodeKindChange,
            Uuid::parse_str(&source).unwrap(),
            "来源".into(),
            before,
            after,
        );
        writer
            .run_recorded(|_, prepare| {
                prepare(operation)?;
                fs::write(&root_file, storage::encoded(&workspace)?)
                    .map_err(|error| AppError::io(error, &root_file))
            })
            .unwrap();

        let mut reader = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        assert_eq!(reader.snapshot.workspace.state.recent_items.len(), 2);
        Fixture::copy_folder(&fixture.root.join("来源"), &fixture.root.join("复制"));
        fs::rename(
            fixture.root.join("来源/旧访问节点"),
            fixture.root.join(".kg/backups/fixture-retired"),
        )
        .unwrap();
        writer.full("new-duplicates").unwrap();
        let selected = writer
            .duplicate_candidates()
            .unwrap()
            .into_iter()
            .find(|candidate| candidate.relative_path == "复制")
            .unwrap();
        let done = writer
            .regenerate_ids(&selected.handle, &selected.paths)
            .unwrap();
        assert_eq!(done.completed.len(), 2);
        assert!(done.failure.is_none());
        reader.full("observe-write").unwrap();
        let recent = &reader.snapshot.workspace.state.recent_items;
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].node_id, source);
        assert_eq!(reader.snapshot().phase, "Ready");
        assert_eq!(
            reader.hashes.get("workspace.json"),
            writer.hashes.get("workspace.json")
        );

        workspace["workspaceName"] = "库外编辑".into();
        fs::write(&root_file, storage::encoded(&workspace).unwrap()).unwrap();
        reader.full("observe-external").unwrap();
        assert_eq!(reader.snapshot().phase, "Restricted");
        assert_ne!(reader.snapshot.workspace.workspace_name, "库外编辑");
    }
}
