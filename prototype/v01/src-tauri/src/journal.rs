//! A12 records only unfinished operations. Inspection never changes filesystem state.
use crate::{
    document::{read_version, replace_file},
    error::{AppError, AppResult},
    storage,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(crate) const RELATIVE_PATH: &str = ".kg/operation-journal.json";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Kind {
    NodeCreate,
    NodeRename,
    NodeMove,
    NodeDelete,
    NodeRestore,
    NodeKindChange,
    NodeRegenerate,
    ResourceImport,
    DocumentSave,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Stage {
    Prepared,
    FilesApplied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Observation {
    NotStarted,
    Completed,
    Partial,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Check {
    Absent {
        relative_path: String,
    },
    Directory {
        relative_path: String,
    },
    File {
        relative_path: String,
        sha256: String,
        size: u64,
    },
}

impl Check {
    pub(crate) fn absent(relative_path: String) -> Self {
        Self::Absent { relative_path }
    }

    pub(crate) fn directory(relative_path: String) -> Self {
        Self::Directory { relative_path }
    }

    pub(crate) fn file(relative_path: String, sha256: String, size: u64) -> Self {
        Self::File {
            relative_path,
            sha256,
            size,
        }
    }

    pub(crate) fn bytes(relative_path: String, bytes: &[u8]) -> Self {
        Self::file(
            relative_path,
            format!("{:x}", Sha256::digest(bytes)),
            bytes.len() as u64,
        )
    }

    pub(crate) fn relative_path(&self) -> &str {
        match self {
            Self::Absent { relative_path }
            | Self::Directory { relative_path }
            | Self::File { relative_path, .. } => relative_path,
        }
    }

    fn valid(&self) -> bool {
        valid_relative(self.relative_path())
            && match self {
                Self::File { sha256, .. } => {
                    sha256.len() == 64
                        && sha256
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                }
                _ => true,
            }
    }

    fn observe(root: &Path, relative_path: &str) -> AppResult<Self> {
        let value = match exact_path(root, relative_path)? {
            None => Self::absent(relative_path.into()),
            Some(path) => {
                let metadata = fs::metadata(&path).map_err(|error| AppError::io(error, &path))?;
                if metadata.is_dir() {
                    Self::directory(relative_path.into())
                } else if metadata.is_file() {
                    let (hash, size) = fingerprint_file(&path)?;
                    Self::file(relative_path.into(), hash, size)
                } else {
                    return Err(AppError::new(
                        "JOURNAL_UNKNOWN",
                        "日志目标不是普通文件或目录",
                        Some(&path),
                    ));
                }
            }
        };
        Ok(value)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Operation {
    pub operation_id: Uuid,
    pub workspace_id: Uuid,
    pub kind: Kind,
    pub node_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_node_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retain_old_id: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retained_relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_relative_path: Option<String>,
    pub target_relative_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporary_relative_path: Option<String>,
    stage: Stage,
    expected_before: Vec<Check>,
    expected_after: Vec<Check>,
    created_at: chrono::DateTime<chrono::Utc>,
}

impl Operation {
    pub(crate) fn new(
        workspace_id: Uuid,
        kind: Kind,
        node_id: Uuid,
        target_relative_path: String,
        expected_before: Vec<Check>,
        expected_after: Vec<Check>,
    ) -> Self {
        Self {
            operation_id: Uuid::new_v4(),
            workspace_id,
            kind,
            node_id,
            new_node_id: None,
            retain_old_id: false,
            retained_relative_path: None,
            resource_id: None,
            source_relative_path: None,
            target_relative_path,
            temporary_relative_path: None,
            stage: Stage::Prepared,
            expected_before,
            expected_after,
            created_at: chrono::Utc::now(),
        }
    }

    pub(crate) fn require_absent(&mut self, paths: impl IntoIterator<Item = Check>) {
        let absent: Vec<_> = paths.into_iter().collect();
        self.expected_before.extend(absent.clone());
        self.expected_after.extend(absent);
    }

    pub(crate) fn before(&self) -> &[Check] {
        &self.expected_before
    }
    pub(crate) fn after(&self) -> &[Check] {
        &self.expected_after
    }

    pub(crate) fn classify(&self, root: &Path) -> Observation {
        if !self.valid(self.workspace_id) {
            return Observation::Unknown;
        }
        if let Some(path) = &self.temporary_relative_path {
            match exact_path(root, path) {
                Ok(Some(_)) => return Observation::Partial,
                Ok(None) => {}
                Err(_) => return Observation::Unknown,
            }
        }
        let mut actual = BTreeMap::new();
        for check in self.expected_before.iter().chain(&self.expected_after) {
            let path = check.relative_path();
            if actual.contains_key(path) {
                continue;
            }
            let Ok(observed) = Check::observe(root, path) else {
                return Observation::Unknown;
            };
            actual.insert(path, observed);
        }

        let before = self
            .expected_before
            .iter()
            .all(|check| actual[check.relative_path()] == *check);
        let after = self
            .expected_after
            .iter()
            .all(|check| actual[check.relative_path()] == *check);
        match (before, after) {
            (true, false) if self.stage == Stage::Prepared => Observation::NotStarted,
            (false, true) => Observation::Completed,
            (false, false)
                if actual.values().all(|observed| {
                    agrees_with(&self.expected_before, observed)
                        || agrees_with(&self.expected_after, observed)
                }) =>
            {
                Observation::Partial
            }
            _ => Observation::Unknown,
        }
    }

    pub(crate) fn touches(&self, relative: &str) -> bool {
        [&*self.target_relative_path]
            .into_iter()
            .chain(self.source_relative_path.as_deref())
            .chain(self.temporary_relative_path.as_deref())
            .chain(
                self.expected_before
                    .iter()
                    .chain(&self.expected_after)
                    .map(Check::relative_path),
            )
            .any(|path| scoped(path, relative) || scoped(relative, path))
    }

    fn valid(&self, workspace_id: Uuid) -> bool {
        let valid_checks = |checks: &[Check]| {
            !checks.is_empty()
                && checks.iter().all(Check::valid)
                && checks
                    .iter()
                    .map(Check::relative_path)
                    .collect::<BTreeSet<_>>()
                    .len()
                    == checks.len()
        };
        self.workspace_id == workspace_id
            && !self.operation_id.is_nil()
            && !self.node_id.is_nil()
            && (matches!(self.kind, Kind::NodeRegenerate) == self.new_node_id.is_some())
            && self
                .new_node_id
                .is_none_or(|id| !id.is_nil() && id != self.node_id)
            && (!self.retain_old_id || self.new_node_id.is_some())
            && self
                .retained_relative_path
                .as_deref()
                .is_none_or(|path| self.retain_old_id && valid_relative(path))
            && valid_relative(&self.target_relative_path)
            && self
                .source_relative_path
                .as_deref()
                .is_none_or(valid_relative)
            && self
                .temporary_relative_path
                .as_deref()
                .is_none_or(valid_relative)
            && valid_checks(&self.expected_before)
            && valid_checks(&self.expected_after)
    }
}

fn agrees_with(expected: &[Check], observed: &Check) -> bool {
    if let Some(check) = expected
        .iter()
        .find(|check| check.relative_path() == observed.relative_path())
    {
        return check == observed;
    }
    // An absent directory also makes all of its descendants absent.
    matches!(observed, Check::Absent { .. })
        && expected.iter().any(|check| {
            matches!(check, Check::Absent { .. })
                && observed
                    .relative_path()
                    .strip_prefix(check.relative_path())
                    .is_some_and(|suffix| suffix.starts_with('/'))
        })
}

pub(crate) fn scoped(ancestor: &str, descendant: &str) -> bool {
    let mut components = descendant.split('/');
    ancestor.split('/').all(|part| {
        components.next().is_some_and(|actual| {
            actual.eq_ignore_ascii_case(part) || actual.to_lowercase() == part.to_lowercase()
        })
    })
}

fn valid_relative(path: &str) -> bool {
    path.split('/')
        .all(|segment| match storage::check_name(segment, false) {
            Ok(()) => true,
            Err(error) => error.code == "NAME_RESERVED",
        })
}

pub(crate) fn relative(root: &Path, path: &Path) -> AppResult<String> {
    let path_text = path
        .strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .map(|s| s.replace('\\', "/"));
    match path_text.filter(|value| valid_relative(value)) {
        Some(value) => Ok(value),
        None => Err(AppError::new(
            "JOURNAL_INVALID",
            "操作日志只记录库内相对路径",
            Some(path),
        )),
    }
}

pub(crate) fn exact_path(root: &Path, relative_path: &str) -> AppResult<Option<PathBuf>> {
    if !valid_relative(relative_path) {
        return Err(AppError::new(
            "JOURNAL_INVALID",
            "操作日志中的相对路径无效",
            Some(root),
        ));
    }
    let mut current = root.to_path_buf();
    if storage::is_reparse(&current)? {
        return Err(AppError::new(
            "JOURNAL_UNKNOWN",
            "操作日志不能通过重解析库根核验",
            Some(&current),
        ));
    }
    // Exact spelling distinguishes the two paths of a case-only rename on Windows.
    for part in relative_path.split('/') {
        let mut found = None;
        for entry in fs::read_dir(&current).map_err(|error| AppError::io(error, &current))? {
            let entry = entry.map_err(|error| AppError::io(error, &current))?;
            if entry.file_name() == OsStr::new(part) {
                found = Some(entry.path());
                break;
            }
        }
        let Some(path) = found else { return Ok(None) };
        if storage::is_reparse(&path)? {
            return Err(AppError::new(
                "JOURNAL_UNKNOWN",
                "操作日志不能经过重解析点核验",
                Some(&path),
            ));
        }
        current = path;
    }
    Ok(Some(current))
}

pub(crate) fn fingerprint_file(path: &Path) -> AppResult<(String, u64)> {
    let mut file = File::open(path).map_err(|error| AppError::io(error, path))?;
    let before = file.metadata().map_err(|error| AppError::io(error, path))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0; 16 * 1024];
    let mut size = 0;
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| AppError::io(error, path))?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hasher.update(&buffer[..read]);
    }
    let after = fs::metadata(path).map_err(|error| AppError::io(error, path))?;
    if size != before.len()
        || size != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return Err(AppError::new(
            "JOURNAL_UNKNOWN",
            "操作核验期间文件发生变化",
            Some(path),
        ));
    }
    Ok((format!("{:x}", hasher.finalize()), size))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_id: Option<Uuid>,
    pending: Vec<Operation>,
}

#[derive(Debug, Clone)]
pub(crate) struct Journal {
    workspace_id: Uuid,
    current: Envelope,
    sha256: String,
}

fn checked_path(root: &Path) -> AppResult<PathBuf> {
    let management = root.join(".kg");
    if storage::is_reparse(root)? || storage::is_reparse(&management)? || !management.is_dir() {
        return Err(AppError::new(
            "JOURNAL_INVALID",
            "操作日志目录不可用或经过重解析点",
            Some(&management),
        ));
    }
    Ok(root.join(RELATIVE_PATH))
}

impl Journal {
    pub(crate) fn read(root: &Path, workspace_id: Uuid) -> AppResult<Self> {
        let path = checked_path(root)?;
        let unexpected = || {
            AppError::new(
                "JOURNAL_INVALID",
                "操作日志缺失、损坏或与知识库身份不一致",
                Some(&path),
            )
        };
        let (bytes, fingerprint) = read_version(&path).map_err(|error| {
            if matches!(
                error.code.as_str(),
                "NOT_FOUND_CONFIRMED" | "FORMAT_UNSUPPORTED"
            ) {
                unexpected()
            } else {
                error
            }
        })?;
        let current: Envelope = serde_json::from_slice(&bytes).map_err(|_| unexpected())?;
        let mut ids = BTreeSet::new();
        if current.schema_version != 1
            || !matches!(current.workspace_id, Some(id) if id == workspace_id)
                && !(current.workspace_id.is_none() && current.pending.is_empty())
            || current
                .pending
                .iter()
                .any(|op| !op.valid(workspace_id) || !ids.insert(op.operation_id))
        {
            return Err(unexpected());
        }
        Ok(Self {
            workspace_id,
            current,
            sha256: fingerprint.sha256,
        })
    }

    pub(crate) fn pending(&self) -> &[Operation] {
        &self.current.pending
    }

    #[cfg(test)]
    pub(crate) fn fingerprint(&self) -> &str {
        &self.sha256
    }

    pub(crate) fn verify_unchanged(&self, root: &Path) -> AppResult<()> {
        let path = checked_path(root)?;
        if read_version(&path).is_ok_and(|(_, fingerprint)| fingerprint.sha256 == self.sha256) {
            Ok(())
        } else {
            Err(AppError::new(
                "JOURNAL_CHANGED",
                "操作日志发生外部变化，保留实际文件",
                Some(&path),
            ))
        }
    }

    pub(crate) fn begin(&mut self, root: &Path, operation: Operation) -> AppResult<()> {
        if !operation.valid(self.workspace_id)
            || self.current.pending.iter().any(|entry| {
                entry.operation_id == operation.operation_id
                    || entry.node_id == operation.node_id
                    || entry.touches(&operation.target_relative_path)
                    || operation
                        .source_relative_path
                        .as_deref()
                        .is_some_and(|path| entry.touches(path))
            })
            || operation.classify(root) != Observation::NotStarted
        {
            return Err(AppError::new(
                "JOURNAL_UNCERTAIN",
                "操作前状态未通过核验或已有待完成操作",
                Some(&root.join(&operation.target_relative_path)),
            ));
        }
        let mut next = self.current.clone();
        next.pending.push(operation);
        self.publish(root, next)
    }

    pub(crate) fn mark_applied(&mut self, root: &Path, operation_id: Uuid) -> AppResult<()> {
        let mut next = self.current.clone();
        let entry = next
            .pending
            .iter_mut()
            .find(|op| op.operation_id == operation_id)
            .ok_or_else(|| self.not_pending(root))?;
        if entry.classify(root) != Observation::Completed {
            return Err(AppError::new(
                "JOURNAL_UNCERTAIN",
                "操作后状态无法确认，保留待完成记录",
                Some(&root.join(&entry.target_relative_path)),
            ));
        }
        if entry.stage == Stage::FilesApplied {
            return self.verify_unchanged(root);
        }
        entry.stage = Stage::FilesApplied;
        self.publish(root, next)
    }

    pub(crate) fn clear(&mut self, root: &Path, operation_id: Uuid) -> AppResult<()> {
        let entry = self
            .current
            .pending
            .iter()
            .find(|op| op.operation_id == operation_id)
            .ok_or_else(|| self.not_pending(root))?;
        if !matches!(
            entry.classify(root),
            Observation::Completed | Observation::NotStarted
        ) {
            return Err(AppError::new(
                "JOURNAL_UNCERTAIN",
                "操作状态无法确认，保留待完成记录",
                Some(&root.join(&entry.target_relative_path)),
            ));
        }
        let mut next = self.current.clone();
        next.pending.retain(|op| op.operation_id != operation_id);
        self.publish(root, next)
    }

    fn not_pending(&self, root: &Path) -> AppError {
        AppError::new(
            "JOURNAL_INVALID",
            "找不到指定待完成操作",
            Some(&root.join(RELATIVE_PATH)),
        )
    }

    fn publish(&mut self, root: &Path, mut next: Envelope) -> AppResult<()> {
        self.verify_unchanged(root)?;
        next.workspace_id = Some(self.workspace_id);
        let path = checked_path(root)?;
        let suffix = Uuid::new_v4();
        let temporary = path.with_file_name(format!(".journal-{suffix}.tmp"));
        let backup = path.with_file_name(format!(".journal-{suffix}.old"));
        storage::write_new(&temporary, &next)?;
        let (_, expected) = read_version(&temporary)?;
        self.verify_unchanged(root)?;
        replace_file(&path, &temporary, &backup).map_err(|error| AppError::io(error, &path))?;
        if read_version(&backup)?.1.sha256 != self.sha256
            || read_version(&path)?.1.sha256 != expected.sha256
        {
            return Err(AppError::new(
                "JOURNAL_CHANGED",
                "替换操作日志时发生竞争，已保留实际文件",
                Some(&path),
            ));
        }
        self.current = next;
        self.sha256 = expected.sha256;
        fs::remove_file(&backup).map_err(|error| AppError::io(error, &backup))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("kg-journal-{}", Uuid::new_v4()));
            fs::create_dir_all(path.join(".kg")).unwrap();
            storage::write_new(
                &path.join(RELATIVE_PATH),
                &json!({"schemaVersion":1,"pending":[]}),
            )
            .unwrap();
            Self(path)
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            // Only the exact UUID-named test folder above is owned here.
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn create(workspace: Uuid) -> Operation {
        Operation::new(
            workspace,
            Kind::NodeCreate,
            Uuid::new_v4(),
            "node".into(),
            vec![Check::absent("node".into())],
            vec![
                Check::directory("node".into()),
                Check::bytes("node/.kg-node.json".into(), b"new"),
            ],
        )
    }

    #[test]
    fn observes_before_partial_unknown_and_after_without_writing() {
        let temp = Temp::new();
        let op = create(Uuid::new_v4());
        let path = temp.0.join(RELATIVE_PATH);
        let original = fs::read(&path).unwrap();
        assert_eq!(op.classify(&temp.0), Observation::NotStarted);
        fs::create_dir(temp.0.join("node")).unwrap();
        assert_eq!(op.classify(&temp.0), Observation::Partial);
        fs::write(temp.0.join("node/.kg-node.json"), b"third").unwrap();
        assert_eq!(op.classify(&temp.0), Observation::Unknown);
        fs::write(temp.0.join("node/.kg-node.json"), b"new").unwrap();
        assert_eq!(op.classify(&temp.0), Observation::Completed);
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn legacy_empty_is_read_only_and_invalid_or_changed_log_is_preserved() {
        let temp = Temp::new();
        let workspace = Uuid::new_v4();
        let log = Journal::read(&temp.0, workspace).unwrap();
        assert!(log.pending().is_empty());
        let original = read_version(&temp.0.join(RELATIVE_PATH)).unwrap().1.sha256;
        assert_eq!(log.fingerprint(), original);
        let path = temp.0.join(RELATIVE_PATH);
        fs::write(&path, b"{ malformed").unwrap();
        assert_eq!(
            Journal::read(&temp.0, workspace).unwrap_err().code,
            "JOURNAL_INVALID"
        );
        assert_eq!(
            log.verify_unchanged(&temp.0).unwrap_err().code,
            "JOURNAL_CHANGED"
        );
        assert_eq!(fs::read(path).unwrap(), b"{ malformed");
    }

    #[test]
    fn rejects_malformed_relative_checks_and_respects_scope() {
        let temp = Temp::new();
        let mut op = create(Uuid::new_v4());
        assert!(op.touches("node/descendant"));
        assert!(op.touches("NODE"));
        assert!(!op.touches("node-other"));
        op.expected_after.push(Check::absent("../other".into()));
        assert_eq!(op.classify(&temp.0), Observation::Unknown);
    }

    #[cfg(windows)]
    #[test]
    fn reader_observes_pending_and_writer_clears_only_verified_states() {
        let temp = Temp::new();
        let id = Uuid::new_v4();
        let mut log = Journal::read(&temp.0, id).unwrap();
        let op = create(id);
        let operation_id = op.operation_id;
        log.begin(&temp.0, op).unwrap();
        assert_eq!(
            Journal::read(&temp.0, id).unwrap().pending()[0].classify(&temp.0),
            Observation::NotStarted
        );
        fs::create_dir(temp.0.join("node")).unwrap();
        assert_eq!(
            log.clear(&temp.0, operation_id).unwrap_err().code,
            "JOURNAL_UNCERTAIN"
        );
        fs::write(temp.0.join("node/.kg-node.json"), b"new").unwrap();
        log.mark_applied(&temp.0, operation_id).unwrap();
        log.clear(&temp.0, operation_id).unwrap();
        assert!(Journal::read(&temp.0, id).unwrap().pending().is_empty());
    }
}
