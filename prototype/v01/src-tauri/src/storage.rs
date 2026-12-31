use crate::{
    error::{AppError, AppResult},
    journal::{self, Check, Kind, Operation},
    models::*,
    permission::WorkspaceAccess,
};
use chrono::Utc;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::Write,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};
use uuid::Uuid;

static VALIDATORS: LazyLock<HashMap<&'static str, jsonschema::Validator>> = LazyLock::new(|| {
    let contract: Value = serde_json::from_str(include_str!("../schemas/contracts.json"))
        .expect("bundled contract JSON");
    ["Workspace", "Node", "Document", "ResourceManifest"]
        .into_iter()
        .map(|name| {
            let mut schema = contract.clone();
            schema["$ref"] = json!(format!("#/$defs/{name}"));
            let validator = jsonschema::options()
                .should_validate_formats(true)
                .build(&schema)
                .expect("bundled schema");
            (name, validator)
        })
        .collect()
});
pub fn validate(value: &Value, kind: &str, path: &Path) -> AppResult<()> {
    if let Err(error) = VALIDATORS[kind].validate(value) {
        return Err(AppError::new(
            "FORMAT_INVALID",
            format!("{kind} 格式校验失败：{error}"),
            Some(path),
        ));
    }
    Ok(())
}
pub fn read_json<T: DeserializeOwned>(path: &Path, kind: &str) -> AppResult<T> {
    let bytes = fs::read(path).map_err(|e| AppError::io(e, path))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(path)))?;
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(AppError::new(
            "FORMAT_UNSUPPORTED",
            "只支持 schemaVersion=1；保留原文件",
            Some(path),
        ));
    }
    validate(&value, kind, path)?;
    serde_json::from_value(value)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(path)))
}
pub(crate) fn encoded<T: Serialize>(value: &T) -> AppResult<Vec<u8>> {
    let mut bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), None))?;
    bytes.push(b'\n');
    Ok(bytes)
}
pub fn write_new<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    let bytes = encoded(value)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| AppError::io(e, path))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| AppError::io(e, path))
}
fn replace_metadata(path: &Path, expected: &[u8], node: &Node) -> AppResult<()> {
    let bytes = encoded(node)?;
    let temporary = path.with_file_name(format!(".kg-node-{}.tmp", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| AppError::io(e, &temporary))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| AppError::io(e, &temporary))?;
    drop(file);
    if fs::read(path).map_err(|e| AppError::io(e, path))? != expected {
        return Err(AppError::new(
            "REVISION_MISMATCH",
            "节点元数据在操作期间发生变化；保留原件和临时文件",
            Some(path),
        ));
    }
    fs::rename(&temporary, path).map_err(|e| AppError::io(e, path))
}
pub fn check_name(name: &str, root: bool) -> AppResult<()> {
    let invalid = name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(' ')
        || name.ends_with('.')
        || name
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c));
    let stem = name.split('.').next().unwrap_or("").to_uppercase();
    let device = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || (["COM", "LPT"].iter().any(|p| stem.starts_with(p))
            && stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9'));
    if invalid || device {
        return Err(AppError::new(
            "VALIDATION_FAILED",
            "名称含 Windows 非法字符、保留设备名、末尾空格/句点或为空",
            None,
        ));
    }
    let reserved: &[&str] = if root {
        &["workspace.json", ".kg"]
    } else {
        &[
            ".kg-node.json",
            ".kg-resources.json",
            "content.json",
            "__kg_resources",
        ]
    };
    if reserved.iter().any(|v| name.eq_ignore_ascii_case(v)) {
        return Err(AppError::new(
            "NAME_RESERVED",
            "名称与当前位置的内部保留用途冲突",
            None,
        ));
    }
    Ok(())
}
pub(crate) fn check_free(parent: &Path, name: &str, except: Option<&Path>) -> AppResult<()> {
    for entry in fs::read_dir(parent).map_err(|e| AppError::io(e, parent))? {
        let entry = entry.map_err(|e| AppError::io(e, parent))?;
        if except == Some(entry.path().as_path()) {
            continue;
        }
        if entry.file_name().to_string_lossy().to_lowercase() == name.to_lowercase() {
            return Err(AppError::new(
                "NAME_EXISTS",
                "同一父目录已经存在该名称（忽略大小写）",
                Some(&entry.path()),
            ));
        }
    }
    Ok(())
}
pub(crate) fn is_reparse(path: &Path) -> AppResult<bool> {
    let meta = fs::symlink_metadata(path).map_err(|e| AppError::io(e, path))?;
    Ok(has_reparse_tag(&meta))
}

fn has_reparse_tag(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn check_local_path(path: &Path) -> AppResult<()> {
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            let local = match prefix.kind() {
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) => true,
                Prefix::Verbatim(volume) => volume.to_str().is_some_and(|name| {
                    name.to_ascii_lowercase()
                        .strip_prefix("volume{")
                        .and_then(|id| id.strip_suffix('}'))
                        .is_some_and(|id| Uuid::parse_str(id).is_ok())
                }),
                _ => false,
            };
            if !local {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    "请选择本地磁盘目录；不接受网络路径或设备命名空间",
                    Some(path),
                ));
            }
        }
    }
    Ok(())
}

fn check_creation_directory(path: &Path) -> AppResult<()> {
    let metadata = fs::symlink_metadata(path).map_err(|e| AppError::io(e, path))?;
    if has_reparse_tag(&metadata) {
        return Err(AppError::new(
            "REPARSE_PATH",
            "新建知识库的路径不能经过 Junction、符号链接或其他重解析点",
            Some(path),
        ));
    }
    if !metadata.is_dir() {
        return Err(AppError::new(
            "VALIDATION_FAILED",
            "新建知识库的父路径不是目录",
            Some(path),
        ));
    }
    Ok(())
}

fn creation_parent(input: &Path) -> AppResult<PathBuf> {
    check_local_path(input)?;
    let mut visited = PathBuf::new();
    for component in input.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => {
                visited.push(component.as_os_str());
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if !visited.pop() {
                    return Err(AppError::new(
                        "VALIDATION_FAILED",
                        "父路径不能越过磁盘根目录",
                        Some(input),
                    ));
                }
            }
            Component::Normal(name) => {
                let mut segments = Path::new(name).components();
                if !matches!(segments.next(), Some(Component::Normal(_)))
                    || segments.next().is_some()
                {
                    return Err(AppError::new(
                        "VALIDATION_FAILED",
                        "父路径包含无效目录段",
                        Some(input),
                    ));
                }
                visited.push(name);
                check_creation_directory(&visited)?;
            }
        }
    }
    check_creation_directory(&visited)?;
    let physical = fs::canonicalize(&visited).map_err(|e| AppError::io(e, &visited))?;
    check_local_path(&physical)?;
    Ok(physical)
}

fn metadata_if_present(path: &Path) -> AppResult<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::io(e, path)),
    }
}

pub(crate) fn check_creation_ownership(parent: &Path) -> AppResult<()> {
    for ancestor in parent.ancestors() {
        let nested = || {
            AppError::new(
                "WORKSPACE_NESTED",
                "目标位于已有知识库或受管节点内；请选择独立位置",
                Some(ancestor),
            )
        };
        for name in ["workspace.json", ".kg-node.json"] {
            if metadata_if_present(&ancestor.join(name))?.is_some() {
                return Err(nested());
            }
        }
        // Keep the boundary when a workspace identity file is missing or damaged.
        let managed = ancestor.join(".kg");
        if let Some(metadata) = metadata_if_present(&managed)? {
            if metadata.is_dir()
                && !has_reparse_tag(&metadata)
                && metadata_if_present(&managed.join("operation-journal.json"))?.is_some()
            {
                return Err(nested());
            }
        }
    }
    Ok(())
}

fn workspace_creation_target(root: &Path) -> AppResult<PathBuf> {
    let input_parent = root.parent().ok_or_else(|| {
        AppError::new(
            "VALIDATION_FAILED",
            "不能将磁盘根目录创建为新知识库",
            Some(root),
        )
    })?;
    let folder = root
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| AppError::new("VALIDATION_FAILED", "目录名不是有效 Unicode", Some(root)))?;
    check_name(folder, true)?;
    let parent = creation_parent(input_parent)?;
    check_creation_ownership(&parent)?;
    check_free(&parent, folder, None)?;
    Ok(parent.join(folder))
}
fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[derive(Debug)]
pub struct WorkspaceSession {
    pub root: PathBuf,
    pub session_id: String,
    pub epoch: u64,
    pub(crate) workspace_id: Uuid,
    catalog: Option<HashMap<String, NodeDto>>,
}
impl WorkspaceSession {
    pub fn create(root: &Path, name: &str) -> AppResult<Self> {
        Self::create_with_access(root, name).map(|(session, _)| session)
    }

    pub(crate) fn create_with_access(
        root: &Path,
        name: &str,
    ) -> AppResult<(Self, WorkspaceAccess)> {
        if !root.is_absolute() || name.trim().is_empty() {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "请选择绝对路径并填写知识库名称",
                Some(root),
            ));
        }
        let target = workspace_creation_target(root)?;
        let id = Uuid::new_v4();
        let access = WorkspaceAccess::acquire(id);
        access.require_writer(&target)?;
        // Recheck the selected parent immediately before the first persistent change.
        if workspace_creation_target(root)? != target {
            return Err(AppError::new(
                "PATH_CHANGED",
                "新建知识库时目标路径已变化；请重新确认",
                Some(root),
            ));
        }
        let root = target.as_path();
        fs::create_dir(root).map_err(|e| AppError::io(e, root))?;
        for dir in [".kg/drafts", ".kg/trash", ".kg/backups", ".kg/logs"] {
            fs::create_dir_all(root.join(dir)).map_err(|e| AppError::io(e, root))?;
        }
        write_new(
            &root.join(".kg/operation-journal.json"),
            &json!({"schemaVersion":1,"pending":[]}),
        )?;
        let workspace = Workspace {
            schema_version: 1,
            workspace_id: id.to_string(),
            workspace_name: name.trim().into(),
            created_at: now(),
            default_layout: "tree".into(),
            theme: "light".into(),
            settings: Settings {
                auto_save_delay_ms: 30000,
                consistency_check_interval_ms: 1800000,
                show_attachments: true,
            },
            state: WorkspaceState {
                recent_items: vec![],
                search_history: vec![],
            },
            view_state: None,
        };
        write_new(&root.join("workspace.json"), &workspace)?;
        Ok((Self::open(root)?, access))
    }
    pub fn open(root: &Path) -> AppResult<Self> {
        if !root.is_absolute() {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "知识库路径必须是绝对路径",
                Some(root),
            ));
        }
        if is_reparse(root)? {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "不打开符号链接/Junction作为知识库根",
                Some(root),
            ));
        }
        let root = fs::canonicalize(root).map_err(|e| AppError::io(e, root))?;
        if !root.is_dir() {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "知识库根路径必须是目录",
                Some(&root),
            ));
        }
        let workspace_path = root.join("workspace.json");
        let workspace: Workspace = read_json(&workspace_path, "Workspace")?;
        let workspace_id = Uuid::parse_str(&workspace.workspace_id)
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&workspace_path)))?;
        Ok(Self {
            root,
            session_id: Uuid::new_v4().to_string(),
            epoch: 1,
            workspace_id,
            catalog: None,
        })
    }
    pub fn scan(&self) -> AppResult<Snapshot> {
        self.scan_with_progress(|_| {})
    }

    pub(crate) fn scan_with_progress(&self, mut found: impl FnMut(usize)) -> AppResult<Snapshot> {
        let workspace: Workspace = read_json(&self.root.join("workspace.json"), "Workspace")?;
        let mut nodes = Vec::new();
        let mut issues = Vec::new();
        let mut queue = vec![(self.root.clone(), None::<String>, None::<NodeKind>)];
        while let Some((parent, parent_id, parent_kind)) = queue.pop() {
            let entries = match fs::read_dir(&parent) {
                Ok(v) => v,
                Err(e) => {
                    issues.push(Issue {
                        code: "TEMP_UNAVAILABLE".into(),
                        path: parent.display().to_string(),
                        message: e.to_string(),
                    });
                    continue;
                }
            };
            for entry in entries {
                let entry = entry.map_err(|e| AppError::io(e, &parent))?;
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                if is_reparse(&path)? {
                    issues.push(Issue {
                        code: "REPARSE_SKIPPED".into(),
                        path: path.display().to_string(),
                        message: "不递归重解析点".into(),
                    });
                    continue;
                }
                let directory = entry
                    .file_type()
                    .map_err(|e| AppError::io(e, &path))?
                    .is_dir();
                let reserved = if parent == self.root {
                    if name.eq_ignore_ascii_case(".kg") {
                        Some(true)
                    } else if name.eq_ignore_ascii_case("workspace.json") {
                        Some(false)
                    } else {
                        None
                    }
                } else if name.eq_ignore_ascii_case("__kg_resources") {
                    Some(true)
                } else if [".kg-node.json", ".kg-resources.json", "content.json"]
                    .iter()
                    .any(|n| name.eq_ignore_ascii_case(n))
                {
                    Some(false)
                } else {
                    None
                };
                if let Some(expect_dir) = reserved {
                    if directory != expect_dir {
                        issues.push(Issue {
                            code: "NAME_RESERVED".into(),
                            path: path.display().to_string(),
                            message: "保留名称对象类型不符".into(),
                        });
                    }
                    continue;
                }
                if !directory {
                    continue;
                } // 根普通文件和直属附件均不形成Node
                let meta_path = path.join(".kg-node.json");
                let mut node: Node = match read_json(&meta_path, "Node") {
                    Ok(v) => v,
                    Err(e) => {
                        issues.push(Issue {
                            code: e.code,
                            path: meta_path.display().to_string(),
                            message: e.message,
                        });
                        continue;
                    }
                };
                if parent_kind == Some(NodeKind::Topic) && node.node_kind == NodeKind::Category {
                    issues.push(Issue {
                        code: "INVALID_HIERARCHY".into(),
                        path: path.display().to_string(),
                        message: "Topic下存在Category；保留真实目录".into(),
                    });
                }
                for (file, kind) in [
                    ("content.json", "Document"),
                    (".kg-resources.json", "ResourceManifest"),
                ] {
                    if let Err(e) = read_json::<Value>(&path.join(file), kind) {
                        issues.push(Issue {
                            code: e.code,
                            path: path.join(file).display().to_string(),
                            message: e.message,
                        });
                    }
                }
                node.title = name;
                let relative = path
                    .strip_prefix(&self.root)
                    .expect("scan below root")
                    .to_string_lossy()
                    .replace('\\', "/");
                queue.push((
                    path,
                    Some(node.node_id.clone()),
                    Some(node.node_kind.clone()),
                ));
                nodes.push(NodeDto {
                    node,
                    parent_id: parent_id.clone(),
                    relative_path: relative,
                    availability: "available".into(),
                });
                if nodes.len() == 1 || nodes.len() % 50 == 0 {
                    found(nodes.len());
                }
            }
        }
        found(nodes.len());
        let mut counts: HashMap<String, Vec<String>> = HashMap::new();
        for n in &nodes {
            counts
                .entry(n.node.node_id.to_lowercase())
                .or_default()
                .push(n.relative_path.clone());
        }
        let duplicate: HashSet<_> = counts
            .iter()
            .filter(|(_, paths)| paths.len() > 1)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &duplicate {
            for path in &counts[id] {
                issues.push(Issue {
                    code: "ID_DUPLICATE".into(),
                    path: path.clone(),
                    message: format!("重复NodeId：{id}，未合并或修改"),
                });
            }
        }
        nodes.retain(|n| !duplicate.contains(&n.node.node_id.to_lowercase()));
        nodes.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        Ok(Snapshot {
            session_id: self.session_id.clone(),
            epoch: self.epoch,
            phase: "Ready".into(),
            role: None,
            workspace,
            root_path: self.root.display().to_string(),
            nodes,
            issues,
        })
    }
    pub(crate) fn use_catalog(&mut self, nodes: &[NodeDto]) {
        self.catalog = Some(
            nodes
                .iter()
                .map(|n| (n.node.node_id.to_lowercase(), n.clone()))
                .collect(),
        );
    }
    pub fn get_node(&self, id: &str) -> AppResult<NodeDto> {
        if let Some(catalog) = &self.catalog {
            let n = catalog.get(&id.to_lowercase()).cloned().ok_or_else(|| {
                AppError::new(
                    "NOT_FOUND_CONFIRMED",
                    "当前扫描缓存未找到有效 NodeId",
                    Some(&self.root),
                )
            })?;
            let p = self.node_path(&n)?;
            let meta: Node = read_json(&p.join(".kg-node.json"), "Node")?;
            if !meta.node_id.eq_ignore_ascii_case(id) {
                return Err(AppError::new(
                    "NODE_IDENTITY_DAMAGED",
                    "目录身份与当前节点不符，禁止使用旧路径",
                    Some(&p),
                ));
            }
            return Ok(n);
        }

        self.scan()?
            .nodes
            .into_iter()
            .find(|n| n.node.node_id.eq_ignore_ascii_case(id))
            .ok_or_else(|| {
                AppError::new(
                    "NOT_FOUND_CONFIRMED",
                    "未找到唯一有效NodeId；请查看扫描问题",
                    Some(&self.root),
                )
            })
    }
    pub(crate) fn node_path(&self, dto: &NodeDto) -> AppResult<PathBuf> {
        let path = self.root.join(&dto.relative_path);
        let canonical = fs::canonicalize(&path).map_err(|e| AppError::io(e, &path))?;
        if !canonical.starts_with(&self.root) || is_reparse(&path)? {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "节点路径越界或为重解析点",
                Some(&path),
            ));
        }
        Ok(canonical)
    }
    pub fn create_node(
        &self,
        parent_id: Option<&str>,
        name: &str,
        kind: NodeKind,
    ) -> AppResult<Snapshot> {
        self.create_node_recorded(parent_id, name, kind, &mut |_| Ok(()))
    }

    pub(crate) fn create_node_recorded(
        &self,
        parent_id: Option<&str>,
        name: &str,
        kind: NodeKind,
        before: &mut dyn FnMut(Operation) -> AppResult<()>,
    ) -> AppResult<Snapshot> {
        let parent = match parent_id {
            Some(id) => {
                let node = self.get_node(id)?;
                if node.node.node_kind == NodeKind::Topic && kind == NodeKind::Category {
                    return Err(AppError::new(
                        "INVALID_HIERARCHY",
                        "Topic只能包含Topic",
                        None,
                    ));
                }
                self.node_path(&node)?
            }
            None => self.root.clone(),
        };
        check_name(name, parent == self.root)?;
        check_free(&parent, name, None)?;
        self.initialize_node(&parent.join(name), name, kind, false, before)?;
        self.scan()
    }

    pub(crate) fn initialize_node(
        &self,
        path: &Path,
        name: &str,
        kind: NodeKind,
        already_directory: bool,
        before: &mut dyn FnMut(Operation) -> AppResult<()>,
    ) -> AppResult<()> {
        let stamp = now();
        let id = Uuid::new_v4();
        let node = Node {
            schema_version: 1,
            node_id: id.to_string(),
            node_kind: kind,
            title: name.into(),
            created_at: stamp.clone(),
            updated_at: stamp.clone(),
            sort_order: 100.0,
            tags: vec![],
            style: NodeStyle::default(),
            view_state: NodeViewState {
                tree: Some(TreeNodeViewState {
                    collapsed: Some(false),
                }),
                mindmap: Some(MindmapNodeViewState {
                    collapsed: Some(false),
                    ..Default::default()
                }),
            },
            style_inheritance: None,
            child_style_defaults: None,
        };
        let content =
            json!({"schemaVersion":1,"document":{"type":"doc","content":[]},"updatedAt":stamp});
        let manifest = json!({"schemaVersion":1,"resources":[]});
        let relative = journal::relative(&self.root, path)?;
        let expected_before = if already_directory {
            vec![
                Check::directory(relative.clone()),
                Check::absent(format!("{relative}/content.json")),
                Check::absent(format!("{relative}/.kg-resources.json")),
                Check::absent(format!("{relative}/.kg-node.json")),
                Check::absent(format!("{relative}/__kg_resources")),
            ]
        } else {
            vec![Check::absent(relative.clone())]
        };
        before(Operation::new(
            self.workspace_id,
            Kind::NodeCreate,
            id,
            relative.clone(),
            expected_before,
            vec![
                Check::bytes(format!("{relative}/content.json"), &encoded(&content)?),
                Check::bytes(
                    format!("{relative}/.kg-resources.json"),
                    &encoded(&manifest)?,
                ),
                Check::bytes(format!("{relative}/.kg-node.json"), &encoded(&node)?),
                Check::directory(format!("{relative}/__kg_resources/images")),
                Check::directory(format!("{relative}/__kg_resources/attachments")),
            ],
        ))?;
        if !already_directory {
            fs::create_dir(path).map_err(|e| AppError::io(e, path))?;
        }
        write_new(&path.join("content.json"), &content)?;
        write_new(&path.join(".kg-resources.json"), &manifest)?;
        for dir in ["__kg_resources/images", "__kg_resources/attachments"] {
            fs::create_dir_all(path.join(dir)).map_err(|e| AppError::io(e, path))?;
        }
        write_new(&path.join(".kg-node.json"), &node)
    }

    pub fn rename_node(&self, id: &str, name: &str) -> AppResult<Snapshot> {
        self.rename_node_recorded(id, name, &mut |_| Ok(()))
    }

    pub(crate) fn rename_node_recorded(
        &self,
        id: &str,
        name: &str,
        before: &mut dyn FnMut(Operation) -> AppResult<()>,
    ) -> AppResult<Snapshot> {
        let dto = self.get_node(id)?;
        let old = self.node_path(&dto)?;
        let parent = old.parent().ok_or_else(|| {
            AppError::new("VALIDATION_FAILED", "不能重命名Workspace根", Some(&old))
        })?;
        check_name(name, parent == self.root)?;
        check_free(parent, name, Some(&old))?;
        if old.file_name().and_then(|s| s.to_str()) == Some(name) {
            return self.scan();
        }
        let old_bytes = fs::read(old.join(".kg-node.json")).map_err(|e| AppError::io(e, &old))?;
        let manifest_path = old.join(".kg-resources.json");
        let (_, manifest) = crate::document::read_version(&manifest_path)?;
        let mut metadata: Node = read_json(&old.join(".kg-node.json"), "Node")?;
        let node_id = Uuid::parse_str(&metadata.node_id)
            .map_err(|_| AppError::new("FORMAT_INVALID", "节点身份不是 UUID", Some(&old)))?;
        let new = parent.join(name);
        metadata.title = name.into();
        metadata.updated_at = now();
        let source = journal::relative(&self.root, &old)?;
        let target = journal::relative(&self.root, &new)?;
        let mut operation = Operation::new(
            self.workspace_id,
            Kind::NodeRename,
            node_id,
            target.clone(),
            vec![
                Check::absent(target.clone()),
                Check::bytes(format!("{source}/.kg-node.json"), &old_bytes),
                Check::file(
                    format!("{source}/.kg-resources.json"),
                    manifest.sha256.clone(),
                    manifest.size,
                ),
            ],
            vec![
                Check::absent(source.clone()),
                Check::bytes(format!("{target}/.kg-node.json"), &encoded(&metadata)?),
                Check::file(
                    format!("{target}/.kg-resources.json"),
                    manifest.sha256,
                    manifest.size,
                ),
            ],
        );
        let intermediate = if old
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|old_name| old_name.to_lowercase() == name.to_lowercase())
        {
            let p = parent.join(format!(".kg-rename-{}", operation.operation_id));
            operation.temporary_relative_path = Some(journal::relative(&self.root, &p)?);
            Some(p)
        } else {
            None
        };
        operation.source_relative_path = Some(source);
        before(operation)?;
        if let Some(intermediate) = intermediate {
            check_free(
                parent,
                intermediate.file_name().unwrap().to_str().unwrap(),
                None,
            )?;
            fs::rename(&old, &intermediate).map_err(|e| AppError::io(e, &old))?;
            check_free(parent, name, None)?;
            fs::rename(&intermediate, &new).map_err(|e| AppError::io(e, &intermediate))?;
        } else {
            fs::rename(&old, &new).map_err(|e| AppError::io(e, &old))?;
        }
        // UUID/type and all other fields are retained; only folder/cache/time change.
        replace_metadata(&new.join(".kg-node.json"), &old_bytes, &metadata)?;
        self.scan()
    }
}
