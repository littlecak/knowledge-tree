use crate::{
    document::{read_version, replace_file},
    error::{AppError, AppResult},
    journal::{Check, Operation},
    storage,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(crate) const RELATIVE_PATH: &str = ".kg/logs/managed-state.json";

#[derive(Clone)]
pub(crate) struct ManagedState {
    pub generation: u64,
    pub entries: BTreeMap<String, String>,
    pub paths: BTreeMap<String, String>,
    pub pending: Option<Pending>,
    stored: StoredState,
    path_index: BTreeMap<String, String>,
    id_index: BTreeMap<Uuid, String>,
}

impl ManagedState {
    pub fn previous_path(&self, node_id: &str) -> Option<&str> {
        self.id_index
            .get(&Uuid::parse_str(node_id).ok()?)
            .map(String::as_str)
    }

    pub fn expected_id(&self, relative_path: &str) -> Option<&str> {
        self.path_index
            .get(&path_key(relative_path)?)
            .map(String::as_str)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredState {
    schema_version: u32,
    workspace_id: Uuid,
    generation: u64,
    entries: BTreeMap<String, StoredEntry>,
    #[serde(default)]
    pending: Option<Pending>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Pending {
    pub operation_id: Uuid,
    old_fingerprints: BTreeMap<String, String>,
    new_fingerprints: BTreeMap<String, String>,
}

impl Pending {
    pub(crate) fn for_operation(operation: &Operation) -> Self {
        fn fingerprints(checks: &[Check]) -> BTreeMap<String, String> {
            checks
                .iter()
                .filter_map(|check| match check {
                    Check::File {
                        relative_path,
                        sha256,
                        ..
                    } if relative_path.ends_with("/.kg-node.json")
                        || relative_path.ends_with("/.kg-resources.json")
                        || relative_path == "workspace.json"
                        || is_trash_entry(relative_path) =>
                    {
                        Some((relative_path.clone(), sha256.clone()))
                    }
                    _ => None,
                })
                .collect()
        }
        Self {
            operation_id: operation.operation_id,
            old_fingerprints: fingerprints(operation.before()),
            new_fingerprints: fingerprints(operation.after()),
        }
    }

    fn valid(&self) -> bool {
        !self.operation_id.is_nil()
            && !self.new_fingerprints.is_empty()
            && self
                .old_fingerprints
                .iter()
                .chain(&self.new_fingerprints)
                .all(|(file, hash)| {
                    (file == "workspace.json"
                        || is_trash_entry(file)
                        || file.rsplit_once('/').is_some_and(|(dir, name)| {
                            path_key(dir).is_some()
                                && matches!(name, ".kg-node.json" | ".kg-resources.json")
                        }))
                        && hash.len() == 64
                        && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum StoredEntry {
    /// A V06 hash whose path and size have not yet been verified.
    Legacy(String),
    Record(Record),
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    relative_path: String,
    object_kind: ObjectKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    node_id: Option<String>,
    sha256: String,
    size: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ObjectKind {
    Workspace,
    Node,
    ResourceManifest,
    OperationJournal,
    Index,
    TrashEntry,
}

struct EntryKey<'a> {
    kind: ObjectKind,
    node_id: Option<&'a str>,
    file: &'a str,
}

pub(crate) fn is_trash_entry(path: &str) -> bool {
    path.strip_prefix(".kg/trash/")
        .and_then(|tail| tail.strip_suffix("/entry.json"))
        .and_then(|id| Uuid::parse_str(id).ok())
        .is_some()
}

fn entry_key(key: &str) -> Option<EntryKey<'_>> {
    let kind = match key {
        "workspace.json" => ObjectKind::Workspace,
        ".kg/operation-journal.json" => ObjectKind::OperationJournal,
        ".kg/index.sqlite" => ObjectKind::Index,
        path if is_trash_entry(path) => ObjectKind::TrashEntry,
        _ => {
            let (node_id, name) = key.split_once('/')?;
            Uuid::parse_str(node_id).ok()?;
            let (kind, file) = match name {
                ".kg-node.json" => (ObjectKind::Node, ".kg-node.json"),
                ".kg-resources.json" => (ObjectKind::ResourceManifest, ".kg-resources.json"),
                _ => return None,
            };
            return Some(EntryKey {
                kind,
                node_id: Some(node_id),
                file,
            });
        }
    };
    let file = match kind {
        ObjectKind::Workspace => "workspace.json",
        ObjectKind::OperationJournal => ".kg/operation-journal.json",
        ObjectKind::Index => ".kg/index.sqlite",
        ObjectKind::TrashEntry => key,
        _ => unreachable!(),
    };
    Some(EntryKey {
        kind,
        node_id: None,
        file,
    })
}

/// A relative path key for comparison only. The stored spelling remains portable and readable.
pub(crate) fn path_key(relative_path: &str) -> Option<String> {
    let normalized = relative_path.replace('\\', "/");
    if normalized.split('/').any(|part| {
        part.is_empty()
            || part.ends_with(['.', ' '])
            || part
                .chars()
                .any(|ch| ch.is_control() || matches!(ch, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    }) {
        return None;
    }
    Some(normalized.to_lowercase())
}

fn decode(stored: StoredState, workspace_id: Uuid) -> Option<ManagedState> {
    if !matches!(stored.schema_version, 1 | 2)
        || stored.workspace_id != workspace_id
        || stored.generation == 0
        || !stored.entries.contains_key("workspace.json")
        || stored
            .pending
            .as_ref()
            .is_some_and(|p| stored.schema_version == 1 || !p.valid())
    {
        return None;
    }
    let mut entries = BTreeMap::new();
    let mut paths = BTreeMap::new();
    let mut path_index = BTreeMap::new();
    let mut node_paths = BTreeMap::new();
    for (key, entry) in &stored.entries {
        let expected = entry_key(key)?;
        let hash = match entry {
            StoredEntry::Legacy(hash) => hash,
            StoredEntry::Record(record) => {
                if stored.schema_version != 2 || record.object_kind != expected.kind {
                    return None;
                }
                if let Some(id) = expected.node_id {
                    if !record
                        .node_id
                        .as_deref()
                        .is_some_and(|record_id| record_id.eq_ignore_ascii_case(id))
                    {
                        return None;
                    }
                    let (path, file) = record.relative_path.rsplit_once('/')?;
                    if file != expected.file {
                        return None;
                    }
                    let id = Uuid::parse_str(id).ok()?;
                    let path_key = path_key(path)?;
                    // A node's two records must agree, and each relative path has one owner.
                    if node_paths.get(&id).is_some_and(|known| *known != path)
                        || path_index.get(&path_key).is_some_and(|known: &String| {
                            !known
                                .eq_ignore_ascii_case(record.node_id.as_deref().unwrap_or_default())
                        })
                    {
                        return None;
                    }
                    node_paths.insert(id, path);
                    let node_id = id.to_string();
                    path_index.insert(path_key, node_id.clone());
                    paths.insert(path.to_string(), node_id);
                } else if record.node_id.is_some() || record.relative_path != expected.file {
                    return None;
                }
                &record.sha256
            }
        };
        if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        entries.insert(key.to_string(), hash.to_ascii_lowercase());
    }
    let id_index = node_paths
        .into_iter()
        .map(|(id, dir)| (id, dir.to_owned()))
        .collect();
    Some(ManagedState {
        generation: stored.generation,
        entries,
        paths,
        pending: stored.pending.clone(),
        stored,
        path_index,
        id_index,
    })
}

pub(crate) fn checked_directory(root: &Path, name: &str) -> AppResult<PathBuf> {
    let management = root.join(".kg");
    let directory = management.join(name);
    for path in [&management, &directory] {
        if storage::is_reparse(path)? || !path.is_dir() {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "管理目录不可用或为重解析点",
                Some(path),
            ));
        }
    }
    Ok(directory)
}

fn invalid(path: &Path) -> AppError {
    AppError::new(
        "MANAGED_EXTERNAL",
        "管理指纹凭据损坏、路径不一致或知识库身份不符",
        Some(path),
    )
}

pub(crate) fn read(root: &Path, workspace_id: Uuid) -> AppResult<Option<(ManagedState, String)>> {
    let path = checked_directory(root, "logs")?.join("managed-state.json");
    let (bytes, fingerprint) = match read_version(&path) {
        Ok(value) => value,
        Err(e) if e.code == "NOT_FOUND_CONFIRMED" => return Ok(None),
        Err(e) => return Err(e),
    };
    let stored = serde_json::from_slice(&bytes).map_err(|_| invalid(&path))?;
    let state = decode(stored, workspace_id).ok_or_else(|| invalid(&path))?;
    Ok(Some((state, fingerprint.sha256)))
}

fn record_entries(
    root: &Path,
    path: &Path,
    previous: Option<&ManagedState>,
    entries: &BTreeMap<String, String>,
    paths: &BTreeMap<String, String>,
) -> AppResult<BTreeMap<String, StoredEntry>> {
    let mut by_id = BTreeMap::new();
    for (relative, node_id) in paths {
        let id = Uuid::parse_str(node_id).map_err(|_| invalid(path))?;
        if path_key(relative).is_none() || by_id.insert(id, relative.replace('\\', "/")).is_some() {
            return Err(invalid(path));
        }
    }
    let mut records = BTreeMap::new();
    for (key, hash) in entries {
        let expected = entry_key(key).ok_or_else(|| invalid(path))?;
        let relative_path = if let Some(node_id) = expected.node_id {
            let id = Uuid::parse_str(node_id).map_err(|_| invalid(path))?;
            by_id.get(&id).map(|dir| format!("{dir}/{}", expected.file))
        } else {
            Some(expected.file.to_string())
        };
        let record = if let Some(relative_path) = relative_path {
            let matching_prior = previous
                .and_then(|state| state.stored.entries.get(key))
                .and_then(|entry| match entry {
                    StoredEntry::Record(record) if record.sha256.eq_ignore_ascii_case(hash) => {
                        Some(record.size)
                    }
                    _ => None,
                });
            let size = match matching_prior {
                Some(size) => size,
                None => {
                    let target = root.join(&relative_path);
                    let (_, current) = read_version(&target)?;
                    if !current.sha256.eq_ignore_ascii_case(hash) {
                        return Err(AppError::new(
                            "MANAGED_EXTERNAL",
                            "受管理文件与待发布指纹不一致；保留原凭据",
                            Some(&target),
                        ));
                    }
                    current.size
                }
            };
            StoredEntry::Record(Record {
                relative_path,
                object_kind: expected.kind,
                node_id: expected.node_id.map(str::to_owned),
                sha256: hash.to_ascii_lowercase(),
                size,
            })
        } else {
            StoredEntry::Legacy(hash.to_ascii_lowercase())
        };
        records.insert(key.to_owned(), record);
    }
    Ok(records)
}

pub(crate) fn publish(
    root: &Path,
    id: Uuid,
    previous: Option<&(ManagedState, String)>,
    entries: BTreeMap<String, String>,
    paths: BTreeMap<String, String>,
    pending: Option<Pending>,
) -> AppResult<Option<(ManagedState, String)>> {
    if previous.is_some_and(|(state, _)| {
        state.stored.schema_version == 2
            && state.entries == entries
            && state.paths == paths
            && state.pending == pending
    }) {
        return Ok(None);
    }
    let directory = checked_directory(root, "logs")?;
    let path = directory.join("managed-state.json");
    let generation = match previous {
        Some((state, _)) => state
            .generation
            .checked_add(1)
            .ok_or_else(|| invalid(&path))?,
        None => 1,
    };

    // Fast incremental path: when schema v2 paths are unchanged and no entry keys were
    // added or removed (typical for workspace_set_view / node_set_view / style / order),
    // update only the modified entries while preserving full disk verification.
    let state = if let Some((prev_state, _)) = previous.filter(|(s, _)| {
        s.stored.schema_version == 2
            && s.paths == paths
            && s.entries.len() == entries.len()
            && pending.as_ref().is_none_or(Pending::valid)
            && entries.keys().all(|k| s.entries.contains_key(k))
    }) {
        let mut next_stored = prev_state.stored.clone();
        next_stored.generation = generation;
        next_stored.pending = pending.clone();
        for (key, hash) in &entries {
            if prev_state.entries.get(key) == Some(hash) {
                continue;
            }
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid(&path));
            }
            let lower = hash.to_ascii_lowercase();
            match next_stored.entries.get_mut(key) {
                Some(StoredEntry::Record(rec)) => {
                    let target = root.join(&rec.relative_path);
                    let (_, current) = read_version(&target)?;
                    if !current.sha256.eq_ignore_ascii_case(&lower) {
                        return Err(AppError::new(
                            "MANAGED_EXTERNAL",
                            "受管理文件与待发布指纹不一致；保留原凭据",
                            Some(&target),
                        ));
                    }
                    rec.sha256 = lower;
                    rec.size = current.size;
                }
                Some(StoredEntry::Legacy(old)) => {
                    *old = lower;
                }
                None => return Err(invalid(&path)),
            }
        }
        ManagedState {
            generation,
            entries: entries
                .into_iter()
                .map(|(k, v)| (k, v.to_ascii_lowercase()))
                .collect(),
            paths: prev_state.paths.clone(),
            pending,
            stored: next_stored,
            path_index: prev_state.path_index.clone(),
            id_index: prev_state.id_index.clone(),
        }
    } else {
        let records = record_entries(
            root,
            &path,
            previous.map(|(state, _)| state),
            &entries,
            &paths,
        )?;
        let stored = StoredState {
            schema_version: 2,
            workspace_id: id,
            generation,
            entries: records,
            pending,
        };
        decode(stored, id).ok_or_else(|| invalid(&path))?
    };
    if let Some((_, expected)) = previous {
        let operation = Uuid::new_v4();
        let temporary = directory.join(format!(".managed-{operation}.tmp"));
        let backup = directory.join(format!(".managed-{operation}.old"));
        storage::write_new(&temporary, &state.stored)?;
        let (_, candidate) = read_version(&temporary)?;
        let (_, before) = read_version(&path)?;
        if &before.sha256 != expected {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "管理指纹凭据在写入前发生变化；保留原件",
                Some(&path),
            ));
        }
        replace_file(&path, &temporary, &backup).map_err(|e| AppError::io(e, &path))?;
        if read_version(&backup)?.1.sha256 != *expected
            || read_version(&path)?.1.sha256 != candidate.sha256
        {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "管理指纹提交遇到竞争，保留现场",
                Some(&path),
            ));
        }
        fs::remove_file(&backup).map_err(|e| AppError::io(e, &backup))?;
        return Ok(Some((state, candidate.sha256)));
    }
    storage::write_new(&path, &state.stored)?;
    Ok(Some((state, read_version(&path)?.1.sha256)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_v06_without_claiming_a_path_binding() {
        let workspace = Uuid::new_v4();
        let node = Uuid::new_v4();
        let hash = "a".repeat(64);
        let state = serde_json::from_value(json!({
            "schemaVersion": 1, "workspaceId": workspace, "generation": 9,
            "entries": {"workspace.json": hash, format!("{node}/.kg-node.json"): hash},
        }))
        .unwrap();
        let decoded = decode(state, workspace).unwrap();
        assert_eq!(decoded.generation, 9);
        assert_eq!(
            decoded.entries.get(&format!("{node}/.kg-node.json")),
            Some(&hash)
        );
        assert!(decoded.paths.is_empty());
    }

    #[test]
    fn validates_portable_record_paths_and_identity_binding() {
        let workspace = Uuid::new_v4();
        let node = Uuid::new_v4();
        let replacement = Uuid::new_v4();
        let operation = Uuid::new_v4();
        let hash = "b".repeat(64);
        let record = |node_id, relative_path: &str| {
            json!({
                "relativePath": relative_path,
                "objectKind": "node",
                "nodeId": node_id,
                "sha256": hash,
                "size": 75,
            })
        };
        let mut stored = json!({
            "schemaVersion": 2, "workspaceId": workspace, "generation": 9,
            "entries": {"workspace.json": hash, format!("{node}/.kg-node.json"): record(node, "Parent/Topic/.kg-node.json")},
            "pending": {"operationId": operation,"oldFingerprints":{},"newFingerprints":{"Parent/Topic/.kg-node.json":hash}},
        });
        let decoded = decode(serde_json::from_value(stored.clone()).unwrap(), workspace).unwrap();
        assert_eq!(decoded.paths.get("Parent/Topic"), Some(&node.to_string()));
        assert_eq!(
            decoded.expected_id("parent\\topic"),
            Some(node.to_string().as_str())
        );
        assert_eq!(
            decoded.pending.as_ref().map(|pending| pending.operation_id),
            Some(operation)
        );
        let key = format!("{replacement}/.kg-node.json");
        stored["entries"][&key] = record(replacement, "PARENT/TOPIC/.kg-node.json");
        assert!(decode(serde_json::from_value(stored.clone()).unwrap(), workspace).is_none());
        stored["entries"][&key] = record(replacement, "Parent/../Sibling/.kg-node.json");
        assert!(decode(serde_json::from_value(stored).unwrap(), workspace).is_none());
    }
}
