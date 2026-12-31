//! V05: active-session catalog, bounded local reconciliation and current in-memory fingerprints.
use crate::{
    error::{AppError, AppResult},
    journal::{self, Check, Journal, Observation, Operation},
    managed::{self, ManagedState},
    models::*,
    permission::{LockStatus, WorkspaceAccess, WorkspaceRole},
    storage::{self, WorkspaceSession},
};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;
mod node_ops;
mod style_ops;
mod view_ops;
pub(crate) use node_ops::{DuplicateCandidate, RegenerationResult, TrashEntry};
pub(crate) use style_ops::StyleApplyResult;
pub(crate) use view_ops::{NodeOrderItem, NodeViewUpdate};
pub const INTERVAL_MS: u64 = 1_800_000;
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Audit {
    pub at: String,
    pub reason: String,
    pub recursive: bool,
    pub enumerated: Vec<String>,
    pub read: Vec<String>,
    pub registered: Vec<String>,
    pub raw_events: usize,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    pub session_id: String,
    pub interval_ms: u64,
    pub full_scans: u64,
    pub local_checks: u64,
    pub light_checks: u64,
    pub raw_events: u64,
    pub fixture_mode: bool,
    pub lock: LockStatus,
    pub audits: Vec<Audit>,
}
pub struct SyncEngine {
    pub session: WorkspaceSession,
    pub snapshot: Snapshot,
    pub diagnostics: Diagnostics,
    known: HashMap<String, NodeDto>,
    duplicate_nodes: Vec<NodeDto>,
    quarantined_nodes: Vec<NodeDto>,
    duplicate_handles: HashMap<String, String>,
    hashes: HashMap<String, String>,
    alarms: HashMap<String, Issue>,
    pub selected: Option<String>,
    pub fixture_mode: bool,
    access: WorkspaceAccess,
    published: Option<(ManagedState, String)>,
    journal: Option<Journal>,
    pub(crate) index_projection: Option<Vec<(String, String, Option<String>, String)>>,
    managed_available: bool,
}
fn hash(path: &Path) -> AppResult<String> {
    let (b, _) = crate::document::read_version(path)?;
    Ok(format!("{:x}", Sha256::digest(b)))
}
impl SyncEngine {
    pub fn new(session: WorkspaceSession) -> AppResult<Self> {
        let access = WorkspaceAccess::acquire(session.workspace_id);
        Self::with_access(session, access)
    }

    pub(crate) fn with_access(
        session: WorkspaceSession,
        access: WorkspaceAccess,
    ) -> AppResult<Self> {
        let mut engine = Self::prepare_open(session, access)?;
        engine.finish_open();
        Ok(engine)
    }

    pub(crate) fn access(&self) -> &WorkspaceAccess {
        &self.access
    }

    pub(crate) fn prepare_open(
        session: WorkspaceSession,
        access: WorkspaceAccess,
    ) -> AppResult<Self> {
        Self::prepare_open_with_progress(session, access, |_| {})
    }

    pub(crate) fn prepare_open_with_progress(
        session: WorkspaceSession,
        access: WorkspaceAccess,
        found: impl FnMut(usize),
    ) -> AppResult<Self> {
        let identity_path = session.root.join("workspace.json");
        if access.workspace_id != session.workspace_id {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "会话身份与互斥身份不一致",
                Some(&identity_path),
            ));
        }
        let initial_hash = hash(&identity_path)?;
        let initial = session.scan_with_progress(found)?;
        if let Some(issue) = initial.issues.iter().find(|issue| {
            issue.code == "TEMP_UNAVAILABLE" && Path::new(&issue.path) == session.root
        }) {
            return Err(AppError::new(
                "TEMP_UNAVAILABLE",
                &issue.message,
                Some(&session.root),
            ));
        }
        if Uuid::parse_str(&initial.workspace.workspace_id).ok() != Some(session.workspace_id)
            || hash(&identity_path)? != initial_hash
        {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "打开期间知识库身份或配置变化",
                Some(&identity_path),
            ));
        }
        #[cfg(all(feature = "v05-test", debug_assertions))]
        let fixture_mode = std::env::var("KG_V05_FIXTURES").ok().as_deref() == Some("1");
        #[cfg(not(all(feature = "v05-test", debug_assertions)))]
        let fixture_mode = false;
        let mut me = Self {
            diagnostics: Diagnostics {
                session_id: session.session_id.clone(),
                interval_ms: INTERVAL_MS,
                full_scans: 0,
                local_checks: 0,
                light_checks: 0,
                raw_events: 0,
                fixture_mode,
                lock: access.status.clone(),
                audits: vec![],
            },
            session,
            snapshot: initial,
            known: HashMap::new(),
            duplicate_nodes: Vec::new(),
            quarantined_nodes: Vec::new(),
            duplicate_handles: HashMap::new(),
            hashes: HashMap::new(),
            alarms: HashMap::new(),
            selected: None,
            fixture_mode,
            access,
            published: None,
            journal: None,
            index_projection: None,
            managed_available: true,
        };
        me.hashes.insert("workspace.json".into(), initial_hash);
        for node in me.snapshot.nodes.clone() {
            for f in [".kg-node.json", ".kg-resources.json"] {
                let p = me.session.root.join(&node.relative_path).join(f);
                if let Ok(h) = hash(&p) {
                    me.hashes.insert(format!("{}/{f}", node.node.node_id), h);
                }
            }
            me.known.insert(node.relative_path.clone(), node);
        }
        if !me.fixture_mode {
            match Journal::read(&me.session.root, me.session.workspace_id) {
                Ok(log) => me.journal = Some(log),
                Err(e) => me.alarm(
                    &me.session.root.join(journal::RELATIVE_PATH),
                    &e.code,
                    e.message,
                ),
            }
            match managed::read(&me.session.root, me.session.workspace_id) {
                Ok(state) => me.published = state,
                Err(e) => {
                    me.managed_available = false;
                    me.alarm(
                        &me.session.root.join(managed::RELATIVE_PATH),
                        &e.code,
                        e.message,
                    );
                }
            }
            if !me.managed_available {
                me.hashes.retain(|key, _| key == "workspace.json");
                me.known.clear();
            }
            if let Some((state, _)) = &me.published {
                // Drop all values tentatively obtained from the current disk scan.
                // Only the previous ledger can vouch for an already enrolled identity.
                me.hashes.retain(|key, _| key == "workspace.json");
                me.hashes.extend(state.entries.clone());
                me.known.retain(|relative, node| {
                    let id = &node.node.node_id;
                    let key = format!("{id}/.kg-node.json");
                    state
                        .expected_id(relative)
                        .is_none_or(|expected| expected.eq_ignore_ascii_case(id))
                        && state.entries.contains_key(&key)
                        && hash(&me.session.root.join(relative).join(".kg-node.json"))
                            .ok()
                            .as_ref()
                            == state.entries.get(&key)
                });
            }
        }
        Ok(me)
    }

    pub(crate) fn finish_open(&mut self) {
        if !self.fixture_mode {
            self.reconcile_journal();
            self.full_scan("open");
        }
    }

    fn rel(&self, p: &Path) -> String {
        p.strip_prefix(&self.session.root)
            .unwrap_or(p)
            .to_string_lossy()
            .replace('\\', "/")
    }
    fn alarm(&mut self, path: &Path, code: &str, message: impl Into<String>) {
        self.alarms.insert(
            self.rel(path),
            Issue {
                code: code.into(),
                path: path.display().to_string(),
                message: message.into(),
            },
        );
    }
    fn managed(&mut self, id: &str, name: &str, path: &Path, audit: &mut Audit) -> bool {
        audit.read.push(self.rel(path));
        let key = format!("{id}/{name}");
        match hash(path) {
            Ok(h) => match self.hashes.get(&key) {
                _ if self.access.role() == WorkspaceRole::Reader
                    && self
                        .published
                        .as_ref()
                        .and_then(|(state, _)| state.entries.get(&key))
                        == Some(&h) =>
                {
                    self.hashes.insert(key, h);
                    self.alarms.remove(&self.rel(path));
                    true
                }
                Some(old) if *old != h => {
                    self.alarm(
                        path,
                        "MANAGED_EXTERNAL",
                        "内部管理文件发生未授权变化；保留原件并隔离该对象",
                    );
                    false
                }
                _ => {
                    self.hashes.entry(key).or_insert(h);
                    self.alarms.remove(&self.rel(path));
                    true
                }
            },
            Err(e) => {
                self.alarm(path, &e.code, e.message);
                false
            }
        }
    }
    pub fn ack(&mut self, id: &str) -> AppResult<()> {
        self.ack_files(id, &[".kg-node.json", ".kg-resources.json"])
    }

    pub(crate) fn ack_files(&mut self, id: &str, files: &[&str]) -> AppResult<()> {
        self.access.require_writer(&self.session.root)?;
        // Advance only metadata written by the operation.

        let n = self
            .session
            .scan()?
            .nodes
            .into_iter()
            .find(|n| n.node.node_id.eq_ignore_ascii_case(id))
            .ok_or_else(|| AppError::new("NOT_FOUND_CONFIRMED", "App操作后找不到节点", None))?;
        for f in files {
            let p = self.session.root.join(&n.relative_path).join(f);
            if let Ok(h) = hash(&p) {
                self.hashes.insert(format!("{id}/{f}"), h);
                self.alarms.remove(&self.rel(&p));
            }
        }
        Ok(())
    }
    pub fn authorize(&self, id: Option<&str>) -> AppResult<()> {
        self.authorize_management()?;
        self.check_managed(id)
    }

    fn authorize_management(&self) -> AppResult<()> {
        self.access.require_writer(&self.session.root)?;
        if !self.fixture_mode {
            let path = self.session.root.join(managed::RELATIVE_PATH);
            let expected = self.published.as_ref().map(|(_, sha)| sha);
            let valid = if let Some(expected) = expected {
                hash(&path).ok().as_ref() == Some(expected)
            } else {
                matches!(fs::symlink_metadata(&path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
            };
            if !self.managed_available || !valid {
                return Err(AppError::new(
                    "MANAGED_EXTERNAL",
                    "管理指纹凭据发生异常，暂停写入",
                    Some(&path),
                ));
            }
        }
        if !self.fixture_mode {
            self.operation_log()?.verify_unchanged(&self.session.root)?;
        }
        Ok(())
    }

    pub(crate) fn check_managed(&self, id: Option<&str>) -> AppResult<()> {
        if self.fixture_mode {
            return Ok(());
        }
        if hash(&self.session.root.join("workspace.json")).ok()
            != self.hashes.get("workspace.json").cloned()
        {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "workspace.json 异常变化；停止当前库写入或重新接纳",
                Some(&self.session.root),
            ));
        }
        if let Some(id) = id {
            let n = self
                .snapshot
                .nodes
                .iter()
                .find(|n| n.node.node_id.eq_ignore_ascii_case(id))
                .ok_or_else(|| {
                    AppError::new("NOT_FOUND_CONFIRMED", "节点已不存在于有效快照", None)
                })?;
            if n.availability != "available" {
                return Err(AppError::new(
                    "NODE_UNAVAILABLE",
                    "节点不可用，原路径不能继续写入",
                    None,
                ));
            }
            if self.pending_at(&n.relative_path) {
                return Err(AppError::new(
                    "JOURNAL_UNCERTAIN",
                    "节点有未核实的操作记录",
                    Some(&self.session.root.join(&n.relative_path)),
                ));
            }
            for f in [".kg-node.json", ".kg-resources.json"] {
                let p = self.session.root.join(&n.relative_path).join(f);
                if hash(&p).ok() != self.hashes.get(&format!("{}/{f}", n.node.node_id)).cloned() {
                    return Err(AppError::new(
                        "MANAGED_EXTERNAL",
                        "节点内部文件已变化；原文件保留",
                        Some(&p),
                    ));
                }
            }
        }
        Ok(())
    }
    pub(crate) fn metadata_hash(&self, id: &str) -> &str {
        self.hashes
            .get(&format!("{id}/.kg-node.json"))
            .map(String::as_str)
            .unwrap_or_default()
    }

    pub(crate) fn index_key(&self) -> Vec<(String, String, Option<String>, String)> {
        self.snapshot
            .nodes
            .iter()
            .filter(|n| n.availability == "available")
            .map(|n| {
                (
                    n.node.node_id.clone(),
                    n.relative_path.clone(),
                    n.parent_id.clone(),
                    format!(
                        "{}/{}",
                        self.metadata_hash(&n.node.node_id),
                        self.hashes
                            .get(&format!("{}/.kg-resources.json", n.node.node_id))
                            .map(String::as_str)
                            .unwrap_or_default()
                    ),
                )
            })
            .collect()
    }

    pub(crate) fn project_index(&mut self) {
        if self.access.role() == WorkspaceRole::Writer && !self.fixture_mode {
            let path = self.session.root.join(crate::index::PATH);
            let result = self.refresh_index(false);
            // Root management errors already carry their own A13 issue.
            if let Err(e) = result {
                if e.code.starts_with("INDEX_") {
                    self.alarm(&path, &e.code, e.message);
                }
            } else {
                self.alarms.remove(&self.rel(&path));
            }
            self.snapshot.issues = self.alarms.values().cloned().collect();
        }
    }

    pub(crate) fn project_node_metadata_updates(&mut self, updates: &[(String, f64, String)]) {
        if self.access.role() == WorkspaceRole::Writer && !self.fixture_mode {
            let path = self.session.root.join(crate::index::PATH);
            let result = self.update_index_metadata(updates);
            if let Err(e) = result {
                if e.code.starts_with("INDEX_") {
                    self.alarm(&path, &e.code, e.message);
                }
            } else {
                self.alarms.remove(&self.rel(&path));
            }
            self.snapshot.issues = self.alarms.values().cloned().collect();
        }
    }

    pub(crate) fn publish_managed(&mut self) -> AppResult<()> {
        self.authorize(None)?;
        if self.fixture_mode {
            return Ok(());
        }
        if !self.operation_log()?.pending().is_empty() {
            return Ok(());
        }
        let (mut entries, mut paths) = self.managed_baseline();
        if let Some(workspace_sha) = self.hashes.get("workspace.json") {
            entries.insert("workspace.json".into(), workspace_sha.clone());
        }
        let previous = self.published.as_ref().map(|(state, _)| state);
        for node in &self.snapshot.nodes {
            let id = &node.node.node_id;
            let metadata_key = format!("{id}/.kg-node.json");
            if node.availability != "available" || !self.hashes.contains_key(&metadata_key) {
                continue;
            }
            if let Some(old) = previous.and_then(|state| state.previous_path(id)) {
                paths.remove(old);
            }
            paths.insert(node.relative_path.clone(), id.clone());
            for file in [".kg-node.json", ".kg-resources.json"] {
                let key = format!("{id}/{file}");
                if let Some(sha) = self.hashes.get(&key) {
                    entries.insert(key, sha.clone());
                }
            }
        }
        self.write_baseline(entries, paths, None)
    }

    fn managed_baseline(&self) -> (BTreeMap<String, String>, BTreeMap<String, String>) {
        if let Some((state, _)) = &self.published {
            (state.entries.clone(), state.paths.clone())
        } else {
            let entries = self
                .hashes
                .get("workspace.json")
                .map(|h| ("workspace.json".into(), h.clone()));
            (entries.into_iter().collect(), BTreeMap::new())
        }
    }

    fn write_baseline(
        &mut self,
        entries: BTreeMap<String, String>,
        paths: BTreeMap<String, String>,
        pending: Option<managed::Pending>,
    ) -> AppResult<()> {
        self.access.require_writer(&self.session.root)?;
        if let Some(commit) = managed::publish(
            &self.session.root,
            self.session.workspace_id,
            self.published.as_ref(),
            entries,
            paths,
            pending,
        )? {
            self.published = Some(commit);
        }
        Ok(())
    }

    fn operation_log(&self) -> AppResult<&Journal> {
        self.journal.as_ref().ok_or_else(|| {
            AppError::new(
                "JOURNAL_INVALID",
                "操作日志不可用，暂停写入",
                Some(&self.session.root.join(journal::RELATIVE_PATH)),
            )
        })
    }

    fn pending_at(&self, relative: &str) -> bool {
        self.journal.as_ref().is_some_and(|log| {
            log.pending().iter().any(|op| op.touches(relative))
                || self
                    .published
                    .as_ref()
                    .and_then(|(state, _)| state.pending.as_ref())
                    .is_some_and(|expected| {
                        !log.pending()
                            .iter()
                            .any(|op| &managed::Pending::for_operation(op) == expected)
                    })
        })
    }

    fn commit_operation(&mut self, operation: &Operation, completed: bool) -> AppResult<()> {
        let root = self.session.root.clone();
        let (mut entries, mut paths) = self.managed_baseline();
        if let Some(workspace_sha) = self.hashes.get("workspace.json") {
            entries.insert("workspace.json".into(), workspace_sha.clone());
        }
        if completed {
            self.journal
                .as_mut()
                .unwrap()
                .mark_applied(&root, operation.operation_id)?;
            let id = operation
                .new_node_id
                .unwrap_or(operation.node_id)
                .to_string();
            if operation.new_node_id.is_some() {
                let old_id = operation.node_id.to_string();
                paths.retain(|_, known| !known.eq_ignore_ascii_case(&old_id));
                if let Some(retained) = &operation.retained_relative_path {
                    paths.insert(retained.clone(), old_id.clone());
                }
                if !operation.retain_old_id {
                    for name in [".kg-node.json", ".kg-resources.json"] {
                        let key = format!("{old_id}/{name}");
                        entries.remove(&key);
                        self.hashes.remove(&key);
                    }
                }
            }
            if let Some(source) = &operation.source_relative_path {
                // Move previously recorded descendants with the directory, without adopting their current bytes.
                paths = paths
                    .into_iter()
                    .map(|(relative, node_id)| {
                        let moved = relative
                            .strip_prefix(source)
                            .filter(|suffix| suffix.is_empty() || suffix.starts_with('/'))
                            .map(|suffix| format!("{}{}", operation.target_relative_path, suffix));
                        (moved.unwrap_or(relative), node_id)
                    })
                    .collect();
            }
            paths.retain(|_, known_id| !known_id.eq_ignore_ascii_case(&id));
            paths.insert(operation.target_relative_path.clone(), id.clone());
            for check in operation.after() {
                let Check::File {
                    relative_path,
                    sha256,
                    ..
                } = check
                else {
                    continue;
                };
                for name in [".kg-node.json", ".kg-resources.json"] {
                    if *relative_path == format!("{}/{name}", operation.target_relative_path) {
                        entries.insert(format!("{id}/{name}"), sha256.clone());
                    }
                }
                if managed::is_trash_entry(relative_path) || relative_path == "workspace.json" {
                    entries.insert(relative_path.clone(), sha256.clone());
                }
                if relative_path == "workspace.json" {
                    self.snapshot.workspace =
                        storage::read_json(&root.join(relative_path), "Workspace")?;
                }
            }
            if matches!(operation.kind, journal::Kind::NodeRestore) {
                if let Some(source) = &operation.source_relative_path {
                    if let Some(folder) = source.strip_suffix("/payload") {
                        entries.remove(&format!("{folder}/entry.json"));
                    }
                }
            }
        }
        self.write_baseline(entries, paths, None)?;
        self.journal
            .as_mut()
            .unwrap()
            .clear(&root, operation.operation_id)?;
        if let Some((state, _)) = &self.published {
            self.hashes.extend(state.entries.clone());
        }
        Ok(())
    }

    fn reconcile_journal(&mut self) {
        let pending = self
            .journal
            .as_ref()
            .map(|log| log.pending().to_vec())
            .unwrap_or_default();
        let linked = self
            .published
            .as_ref()
            .and_then(|(state, _)| state.pending.clone());
        if pending.len() > 1
            || linked.as_ref().is_some_and(|expected| {
                !pending
                    .iter()
                    .any(|op| &managed::Pending::for_operation(op) == expected)
            })
        {
            if self.access.role() == WorkspaceRole::Writer {
                self.managed_available = false;
            }
            self.alarm(
                &self.session.root.join(journal::RELATIVE_PATH),
                "JOURNAL_UNCERTAIN",
                "管理状态与待完成记录不一致，保留现场",
            );
            return;
        }
        for operation in pending {
            let result = operation.classify(&self.session.root);
            let writer = self.access.role() == WorkspaceRole::Writer;
            let recoverable = matches!(result, Observation::NotStarted | Observation::Completed);
            let outcome = if writer && recoverable {
                let workspace_matches_committed_operation = result == Observation::Completed
                    && linked.is_some()
                    && operation.after().iter().any(|check| {
                        matches!(check, Check::File { relative_path, .. } if relative_path == "workspace.json")
                    });
                let permission = if workspace_matches_committed_operation {
                    self.authorize_management()
                } else {
                    self.authorize(None)
                };
                permission.and_then(|_| {
                    // A completed operation without a Pending link may only be cleaned after
                    // the ledger has already recorded the exact outcome.
                    if result == Observation::Completed
                        && linked.is_none()
                        && !self.recorded_outcome(&operation)
                    {
                        return Err(AppError::new(
                            "JOURNAL_UNCERTAIN",
                            "缺少与完成结果相符的管理状态",
                            None,
                        ));
                    }
                    self.commit_operation(&operation, result == Observation::Completed)
                })
            } else {
                Ok(())
            };
            let (code, message) = match (result, outcome) {
                (_, Err(error)) => ("JOURNAL_UNCERTAIN", error.message),
                (Observation::NotStarted, Ok(())) => {
                    ("JOURNAL_NOT_STARTED", "文件仍符合写入前状态".into())
                }
                (Observation::Completed, Ok(())) => {
                    ("JOURNAL_COMPLETED", "文件符合已记录的目标状态".into())
                }
                (Observation::Partial | Observation::Unknown, Ok(())) => (
                    "JOURNAL_UNCERTAIN",
                    format!("操作文件状态为 {result:?}；保留记录与原件"),
                ),
            };
            self.alarms.insert(
                format!("{}#{}", journal::RELATIVE_PATH, operation.operation_id),
                Issue {
                    code: code.into(),
                    path: self
                        .session
                        .root
                        .join(&operation.target_relative_path)
                        .display()
                        .to_string(),
                    message,
                },
            );
        }
    }

    fn recorded_outcome(&self, operation: &Operation) -> bool {
        let id = operation
            .new_node_id
            .unwrap_or(operation.node_id)
            .to_string();
        self.published.as_ref().is_some_and(|(state, _)| {
            state.expected_id(&operation.target_relative_path) == Some(id.as_str())
                && operation.after().iter().all(|check| match check {
                    Check::File {
                        relative_path,
                        sha256,
                        ..
                    } if managed::is_trash_entry(relative_path)
                        || relative_path == "workspace.json" =>
                    {
                        state.entries.get(relative_path) == Some(sha256)
                    }
                    Check::File {
                        relative_path,
                        sha256,
                        ..
                    } => [".kg-node.json", ".kg-resources.json"].iter().all(|name| {
                        *relative_path != format!("{}/{name}", operation.target_relative_path)
                            || state.entries.get(&format!("{id}/{name}")) == Some(sha256)
                    }),
                    _ => true,
                })
        })
    }

    pub(crate) fn run_recorded<T>(
        &mut self,
        write: impl FnOnce(
            &WorkspaceSession,
            &mut dyn FnMut(Operation) -> AppResult<()>,
        ) -> AppResult<T>,
    ) -> AppResult<T> {
        self.authorize(None)?;
        if self.fixture_mode {
            return write(&self.session, &mut |_| Ok(()));
        }
        if !self.operation_log()?.pending().is_empty() {
            return Err(AppError::new(
                "JOURNAL_UNCERTAIN",
                "有待核实操作，暂停新的管理写入",
                Some(&self.session.root),
            ));
        }
        if self.published.is_none() {
            self.publish_managed()?;
        }
        let (entries, paths) = self.managed_baseline();
        let session = &self.session;
        let root = &session.root;
        let ledger = &mut self.published;
        let log = self.journal.as_mut().unwrap();
        let mut prepared = None;
        let result = write(session, &mut |operation: Operation| {
            let id = operation.node_id.to_string();
            let target = &operation.target_relative_path;
            let previous_path = operation
                .source_relative_path
                .as_ref()
                .unwrap_or(&operation.target_relative_path);
            if paths.iter().any(|(existing, known_id)| {
                managed::path_key(existing) == managed::path_key(target)
                    && !known_id.eq_ignore_ascii_case(&id)
            }) {
                return Err(AppError::new(
                    "MANAGED_EXTERNAL",
                    "目标目录仍关联原登记节点",
                    Some(&root.join(target)),
                ));
            }
            if !matches!(operation.kind, journal::Kind::NodeCreate) {
                for check in operation.before() {
                    let Check::File {
                        relative_path,
                        sha256,
                        ..
                    } = check
                    else {
                        continue;
                    };
                    if (managed::is_trash_entry(relative_path) || relative_path == "workspace.json")
                        && entries.get(relative_path) != Some(sha256)
                    {
                        return Err(AppError::new(
                            "MANAGED_EXTERNAL",
                            "操作记录的管理文件与原指纹不一致",
                            Some(&root.join(relative_path)),
                        ));
                    }
                    for name in [".kg-node.json", ".kg-resources.json"] {
                        if *relative_path == format!("{previous_path}/{name}")
                            && entries.get(&format!("{id}/{name}")) != Some(sha256)
                        {
                            return Err(AppError::new(
                                "MANAGED_EXTERNAL",
                                "写入意图与原管理指纹不一致",
                                Some(&root.join(relative_path)),
                            ));
                        }
                    }
                }
            }
            log.begin(root, operation.clone())?;
            if let Some(commit) = managed::publish(
                root,
                session.workspace_id,
                ledger.as_ref(),
                entries.clone(),
                paths.clone(),
                Some(managed::Pending::for_operation(&operation)),
            )? {
                *ledger = Some(commit);
            }
            operation_test_barrier(&operation, "prepared")?;
            prepared = Some(operation);
            Ok(())
        });
        let result = result.and_then(|value| {
            if let Some(operation) = prepared {
                operation_test_barrier(&operation, "filesApplied")?;
                self.commit_operation(&operation, true)?;
            }
            Ok(value)
        });
        if let Err(error) = &result {
            if let Some(target) = self
                .journal
                .as_ref()
                .and_then(|log| log.pending().first())
                .map(|op| self.session.root.join(&op.target_relative_path))
            {
                self.alarm(
                    &target,
                    "JOURNAL_UNCERTAIN",
                    format!("保留待核实操作：{}", error.message),
                );
                self.snapshot.issues = self.alarms.values().cloned().collect();
            }
        }
        result
    }

    fn observe_managed(&mut self) {
        if self.access.role() == WorkspaceRole::Reader && !self.fixture_mode {
            match managed::read(&self.session.root, self.session.workspace_id) {
                Ok(Some(state)) => {
                    self.published = Some(state);
                    self.managed_available = true;
                    self.alarms.remove(managed::RELATIVE_PATH);
                }
                Ok(None) if self.published.is_none() && self.managed_available => {}
                _ => {
                    self.managed_available = false;
                    self.alarm(
                        &self.session.root.join(managed::RELATIVE_PATH),
                        "MANAGED_EXTERNAL",
                        "管理指纹凭据不能读取",
                    );
                }
            }
            match Journal::read(&self.session.root, self.session.workspace_id) {
                Ok(log) => {
                    self.alarms.retain(|key, _| {
                        !key.starts_with(&format!("{}#", journal::RELATIVE_PATH))
                            || log
                                .pending()
                                .iter()
                                .any(|op| key.ends_with(&op.operation_id.to_string()))
                    });
                    self.journal = Some(log);
                    self.alarms.remove(journal::RELATIVE_PATH);
                }
                Err(e) => {
                    self.journal = None;
                    self.alarm(
                        &self.session.root.join(journal::RELATIVE_PATH),
                        &e.code,
                        e.message,
                    );
                }
            }
            self.observe_committed_workspace();
        }
    }

    fn observe_committed_workspace(&mut self) {
        if !self.managed_available
            || !self
                .journal
                .as_ref()
                .is_some_and(|log| log.pending().is_empty())
        {
            return;
        }
        let Some(expected) = self
            .published
            .as_ref()
            .filter(|(state, _)| state.pending.is_none())
            .and_then(|(state, _)| state.entries.get("workspace.json"))
            .filter(|expected| self.hashes.get("workspace.json") != Some(*expected))
        else {
            return;
        };
        let path = self.session.root.join("workspace.json");
        let Ok((bytes, fingerprint)) = crate::document::read_version(&path) else {
            return;
        };
        if &fingerprint.sha256 != expected {
            return;
        }
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            return;
        };
        if storage::validate(&value, "Workspace", &path).is_err() {
            return;
        }
        let Ok(workspace) = serde_json::from_value::<Workspace>(value) else {
            return;
        };
        if Uuid::parse_str(&workspace.workspace_id).ok() != Some(self.session.workspace_id) {
            return;
        }
        self.hashes
            .insert("workspace.json".into(), fingerprint.sha256);
        self.snapshot.workspace = workspace;
        self.alarms.remove("workspace.json");
    }

    fn begin(reason: &str, recursive: bool) -> Audit {
        Audit {
            at: chrono::Utc::now().to_rfc3339(),
            reason: reason.into(),
            recursive,
            enumerated: vec![],
            read: vec![],
            registered: vec![],
            raw_events: 0,
        }
    }
    fn finish(&mut self, audit: Audit) {
        self.snapshot.epoch += 1;
        self.session.epoch = self.snapshot.epoch;
        for n in &mut self.snapshot.nodes {
            if self.alarms.values().any(|i| {
                i.code == "TEMP_UNAVAILABLE"
                    && self
                        .session
                        .root
                        .join(&n.relative_path)
                        .starts_with(&i.path)
            }) {
                n.availability = "inaccessible".into();
            }
        }
        self.snapshot
            .nodes
            .sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        let mut ids = HashMap::<String, usize>::new();
        for n in &self.snapshot.nodes {
            *ids.entry(n.node.node_id.to_lowercase()).or_default() += 1;
        }
        self.alarms.retain(|_, issue| issue.code != "ID_DUPLICATE");
        self.duplicate_nodes = self
            .snapshot
            .nodes
            .iter()
            .filter(|n| ids[&n.node.node_id.to_lowercase()] > 1)
            .cloned()
            .collect();
        for n in self.duplicate_nodes.clone() {
            self.alarm(
                &self.session.root.join(&n.relative_path),
                "ID_DUPLICATE",
                "重复 NodeId；未自动修复",
            );
        }
        self.quarantined_nodes = self
            .snapshot
            .nodes
            .iter()
            .filter(|node| {
                self.duplicate_nodes
                    .iter()
                    .any(|candidate| journal::scoped(&candidate.relative_path, &node.relative_path))
            })
            .cloned()
            .collect();
        self.snapshot.nodes.retain(|node| {
            !self
                .quarantined_nodes
                .iter()
                .any(|blocked| blocked.relative_path == node.relative_path)
        });
        let byid: HashMap<_, _> = self
            .snapshot
            .nodes
            .iter()
            .map(|n| (n.node.node_id.clone(), n.node.node_kind.clone()))
            .collect();
        for n in self.snapshot.nodes.clone() {
            if n.node.node_kind == NodeKind::Category
                && n.parent_id
                    .as_ref()
                    .is_some_and(|p| byid.get(p) == Some(&NodeKind::Topic))
            {
                self.alarm(
                    &self.session.root.join(&n.relative_path),
                    "INVALID_HIERARCHY",
                    "Topic 下出现 Category；保持真实结构，不改类型",
                );
            }
        }
        for n in &self.snapshot.nodes {
            self.known.insert(n.relative_path.clone(), n.clone());
        }
        self.session.use_catalog(&self.snapshot.nodes);
        self.snapshot.issues = self.alarms.values().cloned().collect();
        self.snapshot.issues.sort_by(|a, b| a.path.cmp(&b.path));
        self.diagnostics.audits.push(audit);
        if self.diagnostics.audits.len() > 64 {
            self.diagnostics.audits.remove(0);
        }
    }
    fn inspect(&mut self, path: &Path, parent: Option<String>, a: &mut Audit) -> Option<NodeDto> {
        let rel = self.rel(path);
        if self
            .alarms
            .get(&rel)
            .is_some_and(|i| i.code == "TEMP_UNAVAILABLE")
        {
            if let Some(mut old) = self.known.get(&rel).cloned() {
                old.availability = "inaccessible".into();
                return Some(old);
            }
        }

        let mp = path.join(".kg-node.json");
        if !self.fixture_mode
            && (!self.managed_available || self.journal.is_none() || self.pending_at(&rel))
        {
            if self.access.role() == WorkspaceRole::Reader
                && self.journal.is_some()
                && self.managed_available
            {
                // A Writer may be between its business write and the ledger commit.
                // The journal and ledger notifications recheck this directory.
                return self.known.get(&rel).cloned().map(|mut node| {
                    node.availability = "temporarily_unavailable".into();
                    node
                });
            }
            return self.known.get(&rel).cloned().map(|mut node| {
                node.availability = "metadata_invalid".into();
                node
            });
        }
        a.read.push(self.rel(&mp));
        let raw = storage::read_json::<Node>(&mp, "Node");
        let mut node = match raw {
            Ok(n) => n,
            Err(e) => {
                if let Some(mut old) = self.known.get(&rel).cloned() {
                    old.availability = "metadata_invalid".into();
                    self.alarm(&mp, "NODE_IDENTITY_DAMAGED", e.message);
                    return Some(old);
                }
                self.alarm(&mp, &e.code, e.message);
                return None;
            }
        };
        let prior = self.known.get(&rel).cloned();
        let expected_id = self
            .published
            .as_ref()
            .and_then(|(state, _)| state.expected_id(&rel))
            .or_else(|| prior.as_ref().map(|old| old.node.node_id.as_str()));
        let missing_proof = self.published.as_ref().is_some_and(|(state, _)| {
            !state
                .entries
                .contains_key(&format!("{}/.kg-node.json", node.node_id))
                && !self
                    .hashes
                    .contains_key(&format!("{}/.kg-node.json", node.node_id))
        });
        let ambiguous_move = self.published.as_ref().is_some_and(|(state, _)| {
            state.previous_path(&node.node_id).is_some_and(|old| {
                if managed::path_key(old) == managed::path_key(&rel) {
                    return false;
                }
                let previous = self.session.root.join(old);
                match fs::symlink_metadata(&previous) {
                    Ok(_) => {
                        hash(&previous.join(".kg-node.json")).ok().as_ref()
                            != state
                                .entries
                                .get(&format!("{}/.kg-node.json", node.node_id))
                    }
                    Err(error) => error.kind() != std::io::ErrorKind::NotFound,
                }
            })
        });
        if !self.fixture_mode
            && (expected_id.is_some_and(|id| !id.eq_ignore_ascii_case(&node.node_id))
                || missing_proof
                || ambiguous_move)
        {
            self.alarm(
                &mp,
                "MANAGED_EXTERNAL",
                "节点身份与已登记记录不符或缺少可信身份；保留原件",
            );
            return prior.map(|mut keep| {
                keep.availability = "metadata_invalid".into();
                keep
            });
        }
        let id = node.node_id.clone();
        let accepted = self.managed(&id, ".kg-node.json", &mp, a);
        if !accepted {
            node = self
                .known
                .values()
                .find(|n| n.node.node_id == id)?
                .node
                .clone();
        }
        let resources_ok = self.managed(
            &id,
            ".kg-resources.json",
            &path.join(".kg-resources.json"),
            a,
        );
        if resources_ok {
            if let Err(e) = self.session_resource_check(path) {
                self.alarm(&path.join(".kg-resources.json"), &e.code, e.message);
            }
        }
        a.read.push(self.rel(&path.join("content.json")));
        if let Err(e) = self.read_document_check(path) {
            self.alarm(&path.join("content.json"), &e.code, e.message);
        } else {
            self.alarms.remove(&self.rel(&path.join("content.json")));
        }
        node.title = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into();
        Some(NodeDto {
            node,
            parent_id: parent,
            relative_path: rel,
            availability: if accepted && resources_ok {
                "available"
            } else {
                "metadata_invalid"
            }
            .into(),
        })
    }
    fn session_resource_check(&self, p: &Path) -> AppResult<()> {
        let _: Value = storage::read_json(&p.join(".kg-resources.json"), "ResourceManifest")?;
        Ok(())
    }
    fn read_document_check(&self, p: &Path) -> AppResult<()> {
        let v: Value = storage::read_json(&p.join("content.json"), "Document")?;
        crate::document::validate_document(&v, &p.join("content.json"))
    }
    fn candidates(&mut self, parent: &Path, a: &mut Audit) -> Option<Vec<PathBuf>> {
        a.enumerated.push(self.rel(parent));
        if storage::is_reparse(parent).unwrap_or(true) {
            self.alarm(
                parent,
                "TEMP_UNAVAILABLE",
                "目录不可访问或是重解析点，保留已有状态",
            );
            return None;
        }
        let entries = match fs::read_dir(parent) {
            Ok(e) => e,
            Err(e) => {
                self.alarm(parent, "TEMP_UNAVAILABLE", e.to_string());
                return None;
            }
        };
        self.alarms.remove(&self.rel(parent));
        let mut dirs = vec![];
        for entry in entries {
            let e = match entry {
                Ok(e) => e,
                Err(e) => {
                    self.alarm(parent, "TEMP_UNAVAILABLE", e.to_string());
                    return None;
                }
            };
            let p = e.path();
            a.read.push(self.rel(&p));
            let name = e.file_name().to_string_lossy().to_string();
            match storage::is_reparse(&p) {
                Err(e) => {
                    self.alarm(&p, "TEMP_UNAVAILABLE", e.message);
                    if self.known.contains_key(&self.rel(&p)) {
                        dirs.push(p);
                    }
                    continue;
                }
                Ok(false) => {
                    if self
                        .alarms
                        .get(&self.rel(&p))
                        .is_some_and(|i| i.code == "TEMP_UNAVAILABLE")
                    {
                        self.alarms.remove(&self.rel(&p));
                    }
                }
                Ok(true) => {
                    self.alarm(&p, "REPARSE_SKIPPED", "不跟随符号链接、Junction 或挂载点");
                    continue;
                }
            }
            let isdir = e.file_type().is_ok_and(|t| t.is_dir());
            let reserved = if parent == self.session.root {
                match name.to_lowercase().as_str() {
                    ".kg" => Some(true),
                    "workspace.json" => Some(false),
                    _ => None,
                }
            } else {
                match name.to_lowercase().as_str() {
                    "__kg_resources" => Some(true),
                    ".kg-node.json" | ".kg-resources.json" | "content.json" => Some(false),
                    _ => None,
                }
            };
            if let Some(expected) = reserved {
                if isdir != expected {
                    self.alarm(
                        &p,
                        "NAME_RESERVED",
                        "内部保留名称被错误类型占用；不进入冲突路径",
                    );
                }
                continue;
            }
            if isdir {
                if let Err(e) = storage::check_name(&name, parent == self.session.root) {
                    self.alarm(&p, &e.code, e.message);
                } else {
                    dirs.push(p);
                }
            }
        }
        dirs.sort();
        Some(dirs)
    }
    fn fresh(&self, path: &Path) -> bool {
        let rel = self.rel(path);
        !self.known.contains_key(&rel)
            && !self.pending_at(&rel)
            && self
                .published
                .as_ref()
                .is_none_or(|(state, _)| state.expected_id(&rel).is_none())
            && !self.alarms.values().any(|issue| {
                issue.code == "TEMP_UNAVAILABLE" && path.starts_with(&issue.path)
            })
            && [
                ".kg-node.json",
                "content.json",
                ".kg-resources.json",
                "__kg_resources",
            ]
            .iter()
            .all(|f| matches!(fs::symlink_metadata(path.join(f)), Err(error) if error.kind() == std::io::ErrorKind::NotFound))
    }
    fn initialize(&mut self, path: &Path) -> AppResult<()> {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        self.run_recorded(|session, before| {
            session.initialize_node(path, &name, NodeKind::Topic, true, before)
        })
    }
    fn walk(
        &mut self,
        parent: PathBuf,
        parent_id: Option<String>,
        recursive: bool,
        a: &mut Audit,
        pending: &mut Vec<PathBuf>,
    ) -> Vec<NodeDto> {
        let Some(dirs) = self.candidates(&parent, a) else {
            return self
                .snapshot
                .nodes
                .iter()
                .filter(|n| {
                    self.session.root.join(&n.relative_path) != parent
                        && self
                            .session
                            .root
                            .join(&n.relative_path)
                            .starts_with(&parent)
                })
                .cloned()
                .map(|mut n| {
                    n.availability = "inaccessible".into();
                    n
                })
                .collect();
        };
        let mut out = vec![];
        for p in dirs {
            if self.pending_at(&self.rel(&p)) {
                if let Some(mut old) = self.known.get(&self.rel(&p)).cloned() {
                    old.availability = "metadata_invalid".into();
                    out.push(old);
                }
                continue;
            }
            if p.join("workspace.json").is_file()
                && storage::read_json::<Workspace>(&p.join("workspace.json"), "Workspace").is_ok()
            {
                a.read.push(self.rel(&p.join("workspace.json")));
                self.alarm(
                    &p,
                    "NESTED_WORKSPACE",
                    "发现另一个有效知识库根，未登记为节点或修改其资料",
                );
                continue;
            }
            if self.fresh(&p) {
                if self.access.role() == WorkspaceRole::Reader {
                    self.alarm(&p, "REGISTRATION_PENDING", "新目录等待写会话登记");
                    continue;
                }
                pending.push(p.clone());
                if recursive {
                    out.extend(self.walk(p, None, true, a, pending));
                }
                continue;
            }
            if let Some(n) = self.inspect(&p, parent_id.clone(), a) {
                if self
                    .alarms
                    .get(&self.rel(&p))
                    .is_some_and(|i| i.code == "REGISTRATION_PENDING")
                {
                    self.alarms.remove(&self.rel(&p));
                }
                let previous = self
                    .snapshot
                    .nodes
                    .iter()
                    .find(|old| old.node.node_id == n.node.node_id);
                let recurse = recursive
                    || previous.is_none()
                    || previous.is_some_and(|old| old.relative_path != n.relative_path);
                let id = n.node.node_id.clone();
                out.push(n);
                if recurse
                    && out
                        .last()
                        .is_some_and(|node| node.availability == "available")
                {
                    out.extend(self.walk(p, Some(id), true, a, pending));
                }
            }
        }
        out
    }
    pub fn full(&mut self, reason: &str) -> AppResult<()> {
        self.full_scan(reason);
        Ok(())
    }

    fn full_scan(&mut self, reason: &str) {
        self.observe_managed();
        let mut a = Self::begin(reason, true);
        self.diagnostics.full_scans += 1;
        // First pass is read-only. Registration begins only after successful root validation.
        a.read.push("workspace.json".into());
        if hash(&self.session.root.join("workspace.json")).ok()
            != self.hashes.get("workspace.json").cloned()
        {
            self.alarm(
                &self.session.root.join("workspace.json"),
                "MANAGED_EXTERNAL",
                "根身份或配置异常，保留上次快照，禁止初始化",
            );
            self.finish(a);
            return;
        }
        let mut pending = vec![];
        let root = self.session.root.clone();
        let mut nodes = self.walk(root.clone(), None, true, &mut a, &mut pending);
        for p in pending {
            if self.fresh(&p) {
                match self.initialize(&p) {
                    Ok(()) => a.registered.push(self.rel(&p)),
                    Err(e) => self.alarm(&p, &e.code, e.message),
                }
            }
        }
        if !a.registered.is_empty() {
            nodes = self.walk(root, None, true, &mut a, &mut vec![]);
        }
        self.snapshot.nodes = nodes;
        self.finish(a);
        self.publish_after_scan();
    }
    pub(crate) fn publish_after_scan(&mut self) {
        if self.access.role() == WorkspaceRole::Writer && !self.fixture_mode {
            match self.publish_managed() {
                Ok(()) => {
                    self.alarms.remove(managed::RELATIVE_PATH);
                }
                Err(e) => self.alarm(
                    &self.session.root.join(managed::RELATIVE_PATH),
                    &e.code,
                    e.message,
                ),
            }
            self.snapshot.issues = self.alarms.values().cloned().collect();
        }
    }

    pub fn reconcile(&mut self, paths: &[PathBuf], raw: usize) -> AppResult<Vec<String>> {
        if !self.duplicate_nodes.is_empty() {
            self.diagnostics.raw_events += raw as u64;
            self.full_scan("duplicate-reconciliation");
            return Ok(self
                .snapshot
                .nodes
                .iter()
                .map(|node| node.node.node_id.clone())
                .collect());
        }
        let previous_pending: Vec<PathBuf> = self
            .journal
            .iter()
            .flat_map(|log| log.pending())
            .flat_map(|op| {
                std::iter::once(&op.target_relative_path).chain(op.source_relative_path.as_ref())
            })
            .map(|relative| self.session.root.join(relative))
            .collect();
        self.observe_managed();
        let mut a = Self::begin("events", false);
        a.raw_events = raw;
        self.diagnostics.raw_events += raw as u64;
        self.diagnostics.local_checks += 1;
        let mut parents = HashSet::new();
        let mut changed = HashSet::new();
        for input in paths {
            let clean = |v: &Path| PathBuf::from(v.to_string_lossy().trim_start_matches(r"\\?\"));
            let root_clean = clean(&self.session.root);
            let input_clean = clean(input);
            let normalized = if input.starts_with(&self.session.root) {
                input.clone()
            } else if let Ok(rel) = input_clean.strip_prefix(&root_clean) {
                self.session.root.join(rel)
            } else {
                continue;
            };
            let p = &normalized;
            if !p.starts_with(&self.session.root) {
                continue;
            }
            let rel = self.rel(p);
            if rel.starts_with(".kg/") || rel == ".kg" {
                if rel == journal::RELATIVE_PATH || rel == managed::RELATIVE_PATH {
                    if self.access.role() == WorkspaceRole::Writer {
                        if rel == journal::RELATIVE_PATH {
                            let stable = self
                                .operation_log()
                                .and_then(|log| log.verify_unchanged(&self.session.root));
                            if let Err(e) = stable {
                                self.alarm(p, "MANAGED_EXTERNAL", e.message);
                            } else if self
                                .alarms
                                .get(&rel)
                                .is_some_and(|issue| issue.code == "MANAGED_EXTERNAL")
                            {
                                self.alarms.remove(&rel);
                            }
                        }
                        continue;
                    }
                    parents.extend(
                        previous_pending
                            .iter()
                            .filter_map(|path| path.parent().map(Path::to_path_buf)),
                    );
                    for issue in self
                        .alarms
                        .values()
                        .filter(|i| i.code == "MANAGED_EXTERNAL")
                    {
                        let path = Path::new(&issue.path);
                        if path
                            .file_name()
                            .is_some_and(|n| n == ".kg-node.json" || n == ".kg-resources.json")
                        {
                            if let Some(parent) = path.parent().and_then(Path::parent) {
                                parents.insert(parent.to_owned());
                            }
                        }
                    }
                } else if rel.starts_with(".kg/trash/") {
                    if self.pending_at(&rel) {
                        continue;
                    }
                    if let Err(error) = self.verify_trash_path(&rel) {
                        self.alarm(p, "MANAGED_EXTERNAL", error.message);
                    } else if self
                        .alarms
                        .get(&rel)
                        .is_some_and(|issue| issue.code == "MANAGED_EXTERNAL")
                    {
                        self.alarms.remove(&rel);
                    }
                } else if rel != managed::RELATIVE_PATH
                    && !rel.starts_with(".kg/logs/.managed-")
                    && (rel.starts_with(".kg/logs/") || rel.starts_with(".kg/backups/"))
                {
                    self.alarm(
                        p,
                        "MANAGED_EXTERNAL",
                        "内部管理区域出现非本阶段App操作，保留现场",
                    );
                }
                continue;
            }
            if p.file_name().is_some_and(|n| {
                let s = n.to_string_lossy();
                s.starts_with(".kg-save-")
                    || s.starts_with(".kg-resource-")
                    || s.starts_with(".kg-managed-")
            }) {
                continue;
            }
            if let Some(n) = self
                .snapshot
                .nodes
                .iter()
                .filter(|n| p.starts_with(self.session.root.join(&n.relative_path)))
                .max_by_key(|n| n.relative_path.len())
            {
                changed.insert(n.node.node_id.clone());
            }
            if p == &self.session.root.join("workspace.json") {
                if hash(p).ok() != self.hashes.get("workspace.json").cloned() {
                    self.alarm(p, "MANAGED_EXTERNAL", "workspace.json 被外部改写，保留原件");
                } else {
                    self.alarms.remove(&rel);
                }
                continue;
            }
            // Skip redundant parent re-walk when Writer itself already committed this exact
            // .kg-node.json hash and no anomaly alarm is active for this path.
            if self.access.role() == WorkspaceRole::Writer
                && !self.alarms.contains_key(&rel)
                && p.file_name().is_some_and(|n| n == ".kg-node.json")
            {
                if let Some(node_rel) = rel.strip_suffix("/.kg-node.json") {
                    if let Some(known) = self.known.get(node_rel) {
                        let key = format!("{}/.kg-node.json", known.node.node_id);
                        if hash(p).ok().as_ref() == self.hashes.get(&key) {
                            continue;
                        }
                    }
                }
            }
            let mut dir = p.parent().unwrap_or(&self.session.root).to_path_buf();
            if rel.contains("/__kg_resources/") || rel.ends_with("/__kg_resources") {
                if let Some(n) = self
                    .snapshot
                    .nodes
                    .iter()
                    .filter(|n| p.starts_with(self.session.root.join(&n.relative_path)))
                    .max_by_key(|n| n.relative_path.len())
                {
                    dir = self.session.root.join(&n.relative_path);
                }
            }
            // Direct managed-file changes require the containing node to be re-read by its parent.
            if p.file_name().is_some_and(|n| {
                [".kg-node.json", ".kg-resources.json", "content.json"]
                    .iter()
                    .any(|f| n == *f)
            }) {
                dir = dir.parent().unwrap_or(&self.session.root).to_path_buf();
            }
            if dir.starts_with(&self.session.root) {
                parents.insert(dir);
            }
        }
        let mut parents: Vec<_> = parents.into_iter().collect();
        parents.sort();
        for parent in parents {
            let id = self
                .snapshot
                .nodes
                .iter()
                .find(|n| {
                    self.session.root.join(&n.relative_path) == parent
                        && n.availability == "available"
                })
                .map(|n| n.node.node_id.clone());
            if parent != self.session.root && id.is_none() {
                continue;
            }
            let prefix = self.rel(&parent);
            let old_direct: Vec<_> = self
                .snapshot
                .nodes
                .iter()
                .filter(|n| n.parent_id == id)
                .cloned()
                .collect();
            let mut pending = vec![];
            let mut fresh = self.walk(parent.clone(), id.clone(), false, &mut a, &mut pending);
            for p in pending {
                if self.fresh(&p) {
                    match self.initialize(&p) {
                        Ok(()) => {
                            a.registered.push(self.rel(&p));
                            if let Some(n) = self.inspect(&p, id.clone(), &mut a) {
                                let child = n.node.node_id.clone();
                                fresh.push(n);
                                fresh.extend(self.walk(p, Some(child), true, &mut a, &mut vec![]));
                            }
                        }
                        Err(e) => self.alarm(&p, &e.code, e.message),
                    }
                }
            }
            let inaccessible = self
                .alarms
                .get(&prefix)
                .is_some_and(|i| i.code == "TEMP_UNAVAILABLE");
            if inaccessible {
                continue;
            }
            let seen: HashSet<_> = fresh.iter().map(|n| n.relative_path.clone()).collect();
            let old_roots: Vec<_> = old_direct.iter().map(|n| n.relative_path.clone()).collect();
            self.snapshot.nodes.retain(|n| {
                if n.parent_id == id {
                    return false;
                }
                for old in &old_roots {
                    if n.relative_path.starts_with(&(old.clone() + "/")) && !seen.contains(old) {
                        return false;
                    }
                }
                !seen.contains(&n.relative_path)
            });
            self.snapshot.nodes.extend(fresh);
        }
        self.finish(a);
        self.publish_after_scan();
        Ok(changed.into_iter().collect())
    }
    pub fn light(&mut self) -> AppResult<Vec<PathBuf>> {
        self.observe_managed();
        let mut a = Self::begin("light", false);
        self.diagnostics.light_checks += 1;
        let root = self.session.root.clone();
        a.read.push("workspace.json".into());
        if hash(&root.join("workspace.json")).ok() != self.hashes.get("workspace.json").cloned() {
            self.alarm(
                &root.join("workspace.json"),
                "MANAGED_EXTERNAL",
                "轻量核验发现根管理文件异常",
            );
        }
        // Read only root identity and the CURRENT node's immediate entries. No rotation over known nodes.
        let mut affected = vec![];
        if let Some(id) = &self.selected {
            if let Some(n) = self.snapshot.nodes.iter().find(|n| &n.node.node_id == id) {
                let n = n.clone();
                let p = root.join(&n.relative_path);
                for f in [".kg-node.json", ".kg-resources.json"] {
                    self.managed(&n.node.node_id, f, &p.join(f), &mut a);
                }
                a.enumerated.push(n.relative_path.clone());
                match fs::read_dir(&p) {
                    Ok(entries) => {
                        for e in entries {
                            if let Ok(e) = e {
                                a.read.push(self.rel(&e.path()));
                            }
                        }
                    }
                    Err(e) => {
                        self.alarm(&p, "TEMP_UNAVAILABLE", e.to_string());
                    }
                }
                affected.push(p);
            }
        }
        self.finish(a);
        Ok(affected)
    }
    pub fn snapshot(&self) -> Snapshot {
        let mut snapshot = self.snapshot.clone();
        snapshot.role = Some(self.access.role());
        if !self.fixture_mode
            && (!self.managed_available
                || self.journal.is_none()
                || self
                    .alarms
                    .get(journal::RELATIVE_PATH)
                    .is_some_and(|issue| {
                        matches!(issue.code.as_str(), "JOURNAL_CHANGED" | "MANAGED_EXTERNAL")
                    })
                || self
                    .alarms
                    .get("workspace.json")
                    .is_some_and(|issue| issue.code == "MANAGED_EXTERNAL")
                || self
                    .alarms
                    .get(managed::RELATIVE_PATH)
                    .is_some_and(|issue| issue.code == "MANAGED_EXTERNAL"))
        {
            snapshot.phase = "Restricted".into();
        }
        snapshot
    }
}

#[cfg(all(feature = "d1-02-test", debug_assertions))]
fn operation_test_barrier(operation: &Operation, stage: &str) -> AppResult<()> {
    let Some(dir) = std::env::var_os("KG_D1_02_TEST_OPERATION_BARRIER").map(PathBuf::from) else {
        return Ok(());
    };
    let kind = serde_json::to_value(operation.kind)
        .map_err(|e| AppError::new("TEST_BARRIER", e.to_string(), Some(&dir)))?;
    let kind = kind.as_str().unwrap_or_default();
    let arm = dir.join("arm");
    if fs::read_to_string(&arm).ok().as_deref().map(str::trim)
        != Some(format!("{kind}:{stage}").as_str())
    {
        return Ok(());
    }
    fs::remove_file(&arm).map_err(|e| AppError::io(e, &arm))?;
    storage::write_new(
        &dir.join("ready"),
        &serde_json::json!({
            "operationId": operation.operation_id,
            "targetRelativePath": operation.target_relative_path,
            "kind": kind,
            "stage": stage
        }),
    )?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
    while !dir.join("release").is_file() {
        if std::time::Instant::now() >= deadline {
            return Err(AppError::new(
                "TEST_BARRIER",
                "隔离测试断点未释放",
                Some(&dir),
            ));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Ok(())
}

#[cfg(not(all(feature = "d1-02-test", debug_assertions)))]
fn operation_test_barrier(_: &Operation, _: &str) -> AppResult<()> {
    Ok(())
}
