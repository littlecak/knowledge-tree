use crate::{
    document::{self, DocumentDto, Fingerprint},
    error::{AppError, AppResult},
    managed, storage,
    sync::SyncEngine,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalDraft {
    pub content: Value,
    pub edit_revision: u64,
    pub markdown: Option<String>,
    pub markdown_valid: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conflict {
    conflict_id: Uuid,
    workspace_id: Uuid,
    node_id: String,
    base: DocumentDto,
    local: LocalDraft,
    #[serde(default)]
    local_sha256: String,
    external: DocumentDto,
    disk_fingerprint: Fingerprint,
    replaced_operations: Vec<Uuid>,
    generation: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Choice {
    External,
    Local,
    Manual,
}

fn same(a: &Fingerprint, b: &Fingerprint) -> bool {
    a.sha256 == b.sha256 && a.size == b.size
}

fn conflict_path(engine: &SyncEngine, node_id: &str) -> AppResult<PathBuf> {
    let id = Uuid::parse_str(node_id)
        .map_err(|_| AppError::new("VALIDATION_FAILED", "无效 NodeId", None))?;
    Ok(managed::checked_directory(&engine.session.root, "drafts")?
        .join(format!("conflict-{id}.json")))
}

fn load(
    path: &Path,
    workspace_id: Uuid,
    node_id: &str,
) -> AppResult<Option<(Conflict, Fingerprint)>> {
    let (bytes, fingerprint) = match document::read_version(path) {
        Ok(value) => value,
        Err(e) if e.code == "NOT_FOUND_CONFIRMED" => return Ok(None),
        Err(e) => return Err(e),
    };
    let conflict: Conflict = serde_json::from_slice(&bytes)
        .map_err(|_| AppError::new("DRAFT_INVALID", "冲突材料损坏，保留原件", Some(path)))?;
    if conflict.workspace_id != workspace_id
        || !conflict.node_id.eq_ignore_ascii_case(node_id)
        || !conflict.base.node_id.eq_ignore_ascii_case(node_id)
        || !conflict.external.node_id.eq_ignore_ascii_case(node_id)
    {
        return Err(AppError::new(
            "DRAFT_INVALID",
            "冲突材料身份不一致",
            Some(path),
        ));
    }
    for content in [
        &conflict.base.content,
        &conflict.local.content,
        &conflict.external.content,
    ] {
        document::validate_document(content, path)?;
    }
    Ok(Some((conflict, fingerprint)))
}

fn write(path: &Path, value: &Conflict, previous: Option<&Fingerprint>) -> AppResult<()> {
    let Some(previous) = previous else {
        return storage::write_new(path, value);
    };
    let operation = Uuid::new_v4();
    let temp = path.with_file_name(format!(".conflict-{operation}.tmp"));
    let backup = path.with_file_name(format!(".conflict-{operation}.old"));
    storage::write_new(&temp, value)?;
    let candidate = document::read_version(&temp)?.1;
    if !same(&document::read_version(path)?.1, previous) {
        return Err(AppError::new(
            "DRAFT_CHANGED",
            "冲突材料在保护期间发生变化",
            Some(path),
        ));
    }
    document::replace_file(path, &temp, &backup).map_err(|e| AppError::io(e, path))?;
    if !same(&document::read_version(path)?.1, &candidate)
        || !same(&document::read_version(&backup)?.1, previous)
    {
        return Err(AppError::new(
            "DRAFT_CHANGED",
            "冲突材料在替换期间发生变化，保留实际旧版",
            Some(path),
        ));
    }
    fs::remove_file(&backup).map_err(|e| AppError::io(e, &backup))
}

fn actual_replaced(
    engine: &SyncEngine,
    node_id: &str,
    cause: Option<&AppError>,
) -> Option<(Uuid, DocumentDto)> {
    let backup = Path::new(cause?.details.get("protectedOriginal")?.as_str()?);
    let operation = Uuid::parse_str(
        backup
            .parent()?
            .file_name()?
            .to_str()?
            .strip_prefix("save-")?,
    )
    .ok()?;
    let drafts = managed::checked_directory(&engine.session.root, "drafts").ok()?;
    let directory = drafts.join(format!("save-{operation}"));
    if storage::is_reparse(&directory).ok()? {
        return None;
    }
    let path = directory.join("replaced.json");
    let (bytes, fingerprint) = document::read_version(&path).ok()?;
    Some((
        operation,
        DocumentDto {
            node_id: node_id.into(),
            content: document::parse(&bytes, &path).ok()?,
            fingerprint,
            saved_revision: None,
        },
    ))
}

pub(crate) fn recovery(engine: &SyncEngine, node_id: &str) -> AppResult<Option<Conflict>> {
    // The draft can outlive its node. Loading the draft must not touch the old node path.
    engine.authorize(None)?;
    let path = conflict_path(engine, node_id)?;
    Ok(load(&path, engine.session.workspace_id, node_id)?.map(|(record, _)| record))
}

pub(crate) fn protect(
    engine: &SyncEngine,
    node_id: &str,
    base: DocumentDto,
    local: LocalDraft,
    cause: Option<&AppError>,
) -> AppResult<Option<Conflict>> {
    engine.authorize(Some(node_id))?;
    let path = conflict_path(engine, node_id)?;
    let prior = load(&path, engine.session.workspace_id, node_id)?;
    document::validate_document(&local.content, &path)?;
    if !base.node_id.eq_ignore_ascii_case(node_id) {
        return Err(AppError::new(
            "VALIDATION_FAILED",
            "正文基线不是当前节点",
            Some(&path),
        ));
    }
    document::validate_document(&base.content, &path)?;
    let disk = engine.session.load_document(node_id)?;
    let actual = actual_replaced(engine, node_id, cause);
    if prior.is_none() && same(&base.fingerprint, &disk.fingerprint) && actual.is_none() {
        return Ok(None);
    }
    let mut record = match prior.as_ref() {
        Some((record, _)) => record.clone(),
        None => Conflict {
            conflict_id: Uuid::new_v4(),
            workspace_id: engine.session.workspace_id,
            node_id: disk.node_id.clone(),
            base,
            local: local.clone(),
            local_sha256: String::new(),
            external: disk.clone(),
            disk_fingerprint: disk.fingerprint.clone(),
            replaced_operations: vec![],
            generation: 0,
        },
    };
    if let Some((operation, previous_disk)) = actual {
        if !record.replaced_operations.contains(&operation) {
            record.replaced_operations.push(operation);
        }
        if disk.content["document"] == local.content["document"]
            && !same(&previous_disk.fingerprint, &record.base.fingerprint)
        {
            record.external = previous_disk;
        } else {
            record.external = disk.clone();
        }
    } else if !same(&record.disk_fingerprint, &disk.fingerprint) {
        record.external = disk.clone();
    }
    let is_current = prior.as_ref().is_some_and(|(previous, _)| {
        previous.local.edit_revision == local.edit_revision
            && previous.local.content == local.content
            && previous.local.markdown == local.markdown
            && previous.local.markdown_valid == local.markdown_valid
            && same(&previous.disk_fingerprint, &disk.fingerprint)
            && same(&previous.external.fingerprint, &record.external.fingerprint)
            && previous.replaced_operations == record.replaced_operations
    });
    if !is_current {
        let bytes = serde_json::to_vec(&local.content)
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&path)))?;
        record.local_sha256 = format!("{:x}", Sha256::digest(&bytes));
        record.local = local;
        record.disk_fingerprint = disk.fingerprint;
        record.generation += 1;
        write(
            &path,
            &record,
            prior.as_ref().map(|(_, fingerprint)| fingerprint),
        )?;
    }
    Ok(Some(record))
}

pub(crate) fn resolve(
    engine: &SyncEngine,
    node_id: &str,
    conflict_id: Uuid,
    generation: u64,
    choice: Choice,
    manual: Option<Value>,
) -> AppResult<DocumentDto> {
    engine.authorize(Some(node_id))?;
    let path = conflict_path(engine, node_id)?;
    let (record, draft_fingerprint) = load(&path, engine.session.workspace_id, node_id)?
        .ok_or_else(|| AppError::new("CONFLICT_STALE", "冲突材料已不存在", Some(&path)))?;
    let disk = engine.session.load_document(node_id)?;
    if record.conflict_id != conflict_id
        || record.generation != generation
        || !same(&record.disk_fingerprint, &disk.fingerprint)
    {
        protect(engine, node_id, record.base, record.local, None)?;
        return Err(AppError::new(
            "CONFLICT_STALE",
            "磁盘正文或冲突材料已更新，请核对后重新确认",
            Some(&path),
        ));
    }
    let result = if matches!(choice, Choice::External)
        && same(&record.external.fingerprint, &disk.fingerprint)
    {
        disk
    } else {
        let candidate = match choice {
            Choice::External => record.external.content.clone(),
            Choice::Local if record.local.markdown_valid => record.local.content.clone(),
            Choice::Local => {
                return Err(AppError::new(
                    "CONVERSION_UNSAFE",
                    "本地 Markdown 无法安全转换，请手动处理",
                    Some(&path),
                ))
            }
            Choice::Manual => manual.ok_or_else(|| {
                AppError::new("VALIDATION_FAILED", "请填写手动处理结果", Some(&path))
            })?,
        };
        match engine.session.save_document(
            node_id,
            &record.disk_fingerprint,
            record.local.edit_revision,
            candidate,
        ) {
            Ok(result) => result,
            Err(error) if error.code == "CONFLICT_EXTERNAL" => {
                protect(engine, node_id, record.base, record.local, Some(&error))?;
                return Err(error);
            }
            Err(error) => return Err(error),
        }
    };
    if !same(&document::read_version(&path)?.1, &draft_fingerprint) {
        return Err(AppError::new(
            "DRAFT_CHANGED",
            "冲突材料再次变更，保留现场",
            Some(&path),
        ));
    }
    let drafts = path.parent().expect("internal draft path has a parent");
    for operation in record.replaced_operations {
        let directory = drafts.join(format!("save-{operation}"));
        if storage::is_reparse(&directory)? {
            return Err(AppError::new(
                "DRAFT_INVALID",
                "原件保护目录为重解析点",
                Some(&directory),
            ));
        }
        let backup = directory.join("replaced.json");
        fs::remove_file(&backup).map_err(|e| AppError::io(e, &backup))?;
        fs::remove_dir(&directory).map_err(|e| AppError::io(e, &directory))?;
    }
    fs::remove_file(&path).map_err(|e| AppError::io(e, &path))?;
    Ok(result)
}
