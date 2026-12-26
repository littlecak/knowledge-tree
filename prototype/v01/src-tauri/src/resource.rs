//! V04: per-node manifest identity, single-file imports and scoped resolution.
use crate::{
    document::{read_version, replace_file},
    error::{AppError, AppResult},
    journal::{self, Check, Kind, Operation},
    storage::{self, WorkspaceSession},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Resource {
    pub resource_id: String,
    pub resource_type: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceManifest {
    pub schema_version: u32,
    pub resources: Vec<Resource>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceManifestDto {
    pub node_id: String,
    pub manifest: ResourceManifest,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedResource {
    pub node_id: String,
    pub resource: Resource,
    pub path: Option<String>,
    pub sha256: Option<String>,
    pub size: Option<u64>,
}
fn invalid(message: impl Into<String>, path: &Path) -> AppError {
    AppError::new("VALIDATION_FAILED", message, Some(path))
}

/// Paths are plain UTF-8 JSON strings with "/" separators, not URL encoded.
fn relative_parts(relative: &str, node: &Path) -> AppResult<Vec<String>> {
    let parts: Vec<_> = relative.split('/').map(str::to_owned).collect();
    if relative.is_empty()
        || relative.contains(['\\', ':'])
        || parts.iter().any(|s| s.is_empty() || s == "." || s == "..")
        || (parts.len() > 1 && parts[0] != "__kg_resources")
    {
        return Err(invalid(
            "资源路径只能是节点直属文件或当前节点资源容器中的相对路径",
            node,
        ));
    }
    for (i, part) in parts.iter().enumerate() {
        // The container is allowed only in its fixed first component.
        if i == 0 && part == "__kg_resources" {
            continue;
        }
        if let Err(error) = storage::check_name(part, false) {
            if error.code != "NAME_RESERVED" || parts.len() == 1 {
                return Err(error);
            }
        }
    }
    if parts.len() == 1 && parts[0].eq_ignore_ascii_case("__kg_resources") {
        return Err(invalid("资源路径不能指向资源容器目录", node));
    }
    Ok(parts)
}
fn checked_resource_path(directory: &Path, relative: &str) -> AppResult<PathBuf> {
    let mut current = directory.to_path_buf();
    for part in relative_parts(relative, directory)? {
        current.push(part);
        if storage::is_reparse(&current)? {
            return Err(invalid("资源路径不允许符号链接或其他重解析点", &current));
        }
    }
    if !fs::metadata(&current)
        .map_err(|e| AppError::io(e, &current))?
        .is_file()
    {
        return Err(invalid("资源必须指向普通文件", &current));
    }
    Ok(current)
}
fn parse_manifest(bytes: &[u8], path: &Path, node: &Path) -> AppResult<ResourceManifest> {
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(path)))?;
    if value["schemaVersion"] != 1 {
        return Err(AppError::new(
            "FORMAT_UNSUPPORTED",
            "资源清单只支持 schemaVersion=1；保留原件",
            Some(path),
        ));
    }
    storage::validate(&value, "ResourceManifest", path)?;
    let manifest: ResourceManifest = serde_json::from_value(value)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(path)))?;
    let mut ids = HashSet::new();
    for resource in &manifest.resources {
        let id = Uuid::parse_str(&resource.resource_id)
            .map_err(|_| invalid("ResourceId 必须为 UUID", path))?;
        if !ids.insert(id) {
            return Err(AppError::new(
                "RESOURCE_ID_DUPLICATE",
                "当前节点资源清单内存在重复 ResourceId；保留原记录，禁止自动重编号",
                Some(path),
            ));
        }
        if let Some(relative) = &resource.relative_path {
            relative_parts(relative, node)?;
        }
    }
    Ok(manifest)
}
pub(crate) fn read_manifest(directory: &Path) -> AppResult<(ResourceManifest, Vec<u8>)> {
    let path = directory.join(".kg-resources.json");
    let (bytes, _) = read_version(&path)?;
    Ok((parse_manifest(&bytes, &path, directory)?, bytes))
}
fn hash_file(path: &Path) -> AppResult<(String, u64)> {
    let before = fs::metadata(path).map_err(|e| AppError::io(e, path))?;
    let mut input = File::open(path).map_err(|e| AppError::io(e, path))?;
    let mut digest = Sha256::new();
    let mut size = 0;
    let mut buffer = [0u8; 65536];
    loop {
        let n = input.read(&mut buffer).map_err(|e| AppError::io(e, path))?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
        size += n as u64;
    }
    let after = fs::metadata(path).map_err(|e| AppError::io(e, path))?;
    if before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || size != after.len()
    {
        return Err(AppError::new(
            "REVISION_MISMATCH",
            "资源读取期间发生变化，请重试",
            Some(path),
        ));
    }
    Ok((format!("{:x}", digest.finalize()), size))
}
fn is_png_or_jpeg(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.starts_with(&[0xff, 0xd8, 0xff])
}
fn import_directory(directory: &Path, resource_type: &str) -> AppResult<PathBuf> {
    let container = directory.join("__kg_resources");
    let target = container.join(if resource_type == "image" {
        "images"
    } else {
        "attachments"
    });
    for path in [&container, &target] {
        if storage::is_reparse(path)? {
            return Err(invalid("导入目标不允许重解析点", path));
        }
        if !fs::metadata(path)
            .map_err(|e| AppError::io(e, path))?
            .is_dir()
        {
            return Err(invalid("导入目标必须是节点内的正式资源目录", path));
        }
    }
    Ok(target)
}

/// Reuses V03's stable read and ReplaceFileW primitive; not a transaction/history system.
fn replace_manifest(
    root: &Path,
    directory: &Path,
    expected: &[u8],
    manifest: &ResourceManifest,
) -> AppResult<()> {
    let path = directory.join(".kg-resources.json");
    let mut bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&path)))?;
    bytes.push(b'\n');
    parse_manifest(&bytes, &path, directory)?;
    let (current, _) = read_version(&path)?;
    if current != expected {
        return Err(AppError::new(
            "CONFLICT_EXTERNAL",
            "导入期间资源清单已变化；拒绝覆盖",
            Some(&path),
        ));
    }
    if fs::metadata(&path)
        .map_err(|e| AppError::io(e, &path))?
        .permissions()
        .readonly()
    {
        return Err(AppError::new(
            "TEMP_UNAVAILABLE",
            "资源清单只读，导入失败",
            Some(&path),
        ));
    }
    // Unique paths, all on the same volume. Protect the actual replaced manifest.
    let op = Uuid::new_v4().to_string();
    let temporary = directory.join(format!(".kg-resource-{op}.tmp"));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| AppError::io(e, &temporary))?;
    if let Err(error) = output.write_all(&bytes).and_then(|_| output.sync_all()) {
        drop(output);
        let _ = fs::remove_file(&temporary);
        return Err(AppError::io(error, &temporary));
    }
    drop(output);
    let backup_directory = root.join(".kg/drafts").join(format!("resource-{op}"));
    let prepare = || -> AppResult<()> {
        for parent in [root.join(".kg"), root.join(".kg/drafts")] {
            if storage::is_reparse(&parent)? {
                return Err(invalid("资源写入保护目录不允许重解析点", &parent));
            }
        }
        let (fresh, _) = read_version(&path)?;
        if fresh != expected {
            return Err(AppError::new(
                "CONFLICT_EXTERNAL",
                "写入前资源清单发生变化；拒绝覆盖",
                Some(&path),
            ));
        }
        fs::create_dir(&backup_directory).map_err(|e| AppError::io(e, &backup_directory))
    };
    if let Err(e) = prepare() {
        let _ = fs::remove_file(&temporary);
        return Err(e);
    }
    let backup = backup_directory.join("replaced.json");
    if let Err(error) = replace_file(&path, &temporary, &backup) {
        let mut e = AppError::io(error, &path);
        e.details = json!({"temporary":temporary,"protectedOriginal":backup,"state":"replace_uncertain","message":"保留当前文件和保护材料，需核查实际状态"});
        return Err(e);
    }
    let actual = fs::read(&path);
    let replaced = fs::read(&backup);
    if actual.as_deref().ok() != Some(bytes.as_slice())
        || replaced.as_deref().ok() != Some(expected)
    {
        let mut e = AppError::new(
            "CONFLICT_EXTERNAL",
            "清单替换核验未通过；保留新资源及实际原清单，未确认导入成功",
            Some(&path),
        );
        e.details = json!({"protectedOriginal":backup,"state":"replace_uncertain"});
        return Err(e);
    }
    // A cleanup error does not undo a verified import; remaining material is reported
    // separately, rather than falsely saying that the new file is not registered.
    if let Err(error) = fs::remove_file(&backup).and_then(|_| fs::remove_dir(&backup_directory)) {
        let mut e = AppError::new(
            "IO_ERROR",
            "清单已登记，但临时保护材料清理失败；请勿重复导入",
            Some(&backup_directory),
        );
        e.details = json!({"state":"manifest_committed","cleanupError":error.to_string(),"protectedOriginal":backup});
        return Err(e);
    }
    Ok(())
}

impl WorkspaceSession {
    pub fn list_resources(&self, node_id: &str) -> AppResult<ResourceManifestDto> {
        let node = self.get_node(node_id)?;
        let directory = self.node_path(&node)?;
        let (manifest, _) = read_manifest(&directory)?;
        Ok(ResourceManifestDto {
            node_id: node.node.node_id,
            manifest,
        })
    }
    pub fn resolve_resource(
        &self,
        node_id: &str,
        resource_id: &str,
    ) -> AppResult<ResolvedResource> {
        let node = self.get_node(node_id)?;
        let directory = self.node_path(&node)?;
        let (manifest, _) = read_manifest(&directory)?;
        let id = Uuid::parse_str(resource_id)
            .map_err(|_| invalid("ResourceId 必须为 UUID", &directory))?;
        let resource = manifest
            .resources
            .into_iter()
            .find(|r| Uuid::parse_str(&r.resource_id).ok() == Some(id))
            .ok_or_else(|| {
                AppError::new(
                    "RESOURCE_MISSING",
                    "该节点清单中不存在指定资源；不跨节点回退查找",
                    Some(&directory),
                )
            })?;
        let (path, sha256, size) = if let Some(relative) = &resource.relative_path {
            let path = checked_resource_path(&directory, relative)?;
            let (hash, size) = hash_file(&path)?;
            (Some(path.display().to_string()), Some(hash), Some(size))
        } else {
            (None, None, None)
        };
        Ok(ResolvedResource {
            node_id: node.node.node_id,
            resource,
            path,
            sha256,
            size,
        })
    }
    pub fn import_resource(
        &self,
        node_id: &str,
        source_path: &Path,
        resource_type: &str,
    ) -> AppResult<Resource> {
        self.import_resource_recorded(node_id, source_path, resource_type, &mut |_| Ok(()))
    }

    pub(crate) fn import_resource_recorded(
        &self,
        node_id: &str,
        source_path: &Path,
        resource_type: &str,
        before: &mut dyn FnMut(Operation) -> AppResult<()>,
    ) -> AppResult<Resource> {
        if !matches!(resource_type, "image" | "attachment") {
            return Err(invalid(
                "本次导入接口只支持 image 或 attachment",
                source_path,
            ));
        }
        let node = self.get_node(node_id)?;
        let directory = self.node_path(&node)?;
        let manifest_path = directory.join(".kg-resources.json");
        let (mut manifest, old) = read_manifest(&directory)?;
        if fs::metadata(&manifest_path)
            .map_err(|e| AppError::io(e, &manifest_path))?
            .permissions()
            .readonly()
        {
            return Err(AppError::new(
                "TEMP_UNAVAILABLE",
                "资源清单只读，未导入文件",
                Some(&manifest_path),
            ));
        }
        if !source_path.is_absolute() || storage::is_reparse(source_path)? {
            return Err(invalid(
                "源文件必须为普通文件的绝对路径，不能为重解析点",
                source_path,
            ));
        }
        let source_meta = fs::metadata(source_path).map_err(|e| AppError::io(e, source_path))?;
        if !source_meta.is_file() {
            return Err(invalid("不能将目录作为资源导入", source_path));
        }
        let display_name = source_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| invalid("源文件名不是有效 Unicode", source_path))?
            .to_owned();
        if let Err(error) = storage::check_name(&display_name, false) {
            if error.code != "NAME_RESERVED" {
                return Err(error);
            }
        }
        let mut input = File::open(source_path).map_err(|e| AppError::io(e, source_path))?;
        let mut signature = [0u8; 8];
        let n = input
            .read(&mut signature)
            .map_err(|e| AppError::io(e, source_path))?;
        if resource_type == "image" && !is_png_or_jpeg(&signature[..n]) {
            return Err(AppError::new(
                "FORMAT_UNSUPPORTED",
                "V04 图片样例导入支持 PNG/JPEG；源文件保持原样",
                Some(source_path),
            ));
        }
        drop(input);
        let target_directory = import_directory(&directory, resource_type)?;
        let resource_id = loop {
            let id = Uuid::new_v4().to_string();
            if !manifest
                .resources
                .iter()
                .any(|r| r.resource_id.eq_ignore_ascii_case(&id))
            {
                break id;
            }
        };
        let extension = source_path
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| format!(".{s}"))
            .unwrap_or_default();
        // Allocate the physical file and manifest entry before the first persistent write.
        let target = target_directory.join(format!("{}{extension}", Uuid::new_v4()));
        let folder = if resource_type == "image" {
            "images"
        } else {
            "attachments"
        };
        let resource = Resource {
            resource_id,
            resource_type: resource_type.into(),
            display_name,
            relative_path: Some(format!(
                "__kg_resources/{folder}/{}",
                target.file_name().unwrap().to_string_lossy()
            )),
            url: None,
            description: None,
        };
        manifest.resources.push(resource.clone());
        let (source_hash, source_size) = hash_file(source_path)?;
        let relative = journal::relative(&self.root, &directory)?;
        let file_path = journal::relative(&self.root, &target)?;
        let manifest_rel = format!("{relative}/.kg-resources.json");
        let (_, node_fingerprint) = read_version(&directory.join(".kg-node.json"))?;
        let node_check = Check::file(
            format!("{relative}/.kg-node.json"),
            node_fingerprint.sha256,
            node_fingerprint.size,
        );
        let node_uuid = Uuid::parse_str(&node.node.node_id)
            .map_err(|_| invalid("节点身份不是 UUID", &directory))?;
        let mut operation = Operation::new(
            self.workspace_id,
            Kind::ResourceImport,
            node_uuid,
            relative,
            vec![
                node_check.clone(),
                Check::bytes(manifest_rel.clone(), &old),
                Check::absent(file_path.clone()),
            ],
            vec![
                node_check,
                Check::bytes(manifest_rel, &storage::encoded(&manifest)?),
                Check::file(file_path, source_hash.clone(), source_size),
            ],
        );
        operation.resource_id = Uuid::parse_str(&resource.resource_id).ok();
        before(operation)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| AppError::io(e, &target))?;
        let mut copy_result = || -> AppResult<(String, u64)> {
            let mut input = File::open(source_path).map_err(|e| AppError::io(e, source_path))?;
            let size =
                std::io::copy(&mut input, &mut output).map_err(|e| AppError::io(e, &target))?;
            output.sync_all().map_err(|e| AppError::io(e, &target))?;
            let (target_hash, target_size) = hash_file(&target)?;
            let after = fs::metadata(source_path).map_err(|e| AppError::io(e, source_path))?;
            if size != source_size
                || size != target_size
                || source_hash != target_hash
                || source_meta.len() != after.len()
                || source_meta.modified().ok() != after.modified().ok()
            {
                return Err(AppError::new(
                    "REVISION_MISMATCH",
                    "导入期间源文件变化或复制校验失败",
                    Some(source_path),
                ));
            }
            Ok((target_hash, target_size))
        };
        let copy_result = copy_result();
        drop(output);
        let (target_hash, target_size) = match copy_result {
            Ok(value) => value,
            Err(mut e) => {
                if let Err(cleanup) = fs::remove_file(&target) {
                    e.details = json!({"state":"unregistered_file_retained","newFile":target,"cleanupError":cleanup.to_string()});
                }
                return Err(e);
            }
        };
        if let Err(mut e) = replace_manifest(&self.root, &directory, &old, &manifest) {
            // Only remove our unique file when we can prove no current manifest references it.
            let safe_to_remove = fs::read(&manifest_path).ok().as_deref() == Some(old.as_slice())
                && e.details["state"] != "manifest_committed";
            if safe_to_remove {
                let still_ours =
                    hash_file(&target).is_ok_and(|(h, s)| h == target_hash && s == target_size);
                if still_ours {
                    if let Err(cleanup) = fs::remove_file(&target) {
                        e.details = json!({"state":"unregistered_file_retained","newFile":target,"cleanupError":cleanup.to_string()});
                    } else {
                        e.details["newFileRemoved"] = json!(true);
                    }
                } else {
                    e.details = json!({"state":"unregistered_file_retained","newFile":target,"message":"本次新文件状态已变化，未自动清理"});
                }
            } else {
                let mut details = e.details.as_object().cloned().unwrap_or_default();
                details.insert("newFile".into(), json!(target));
                details.insert("resourceId".into(), json!(resource.resource_id));
                details.insert(
                    "message".into(),
                    json!("未确认完成；保留新资源与清单，核查后再重试"),
                );
                e.details = Value::Object(details);
            }
            return Err(e);
        }
        Ok(resource)
    }
}
