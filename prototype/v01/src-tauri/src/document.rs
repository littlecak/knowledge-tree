//! V03: manual document I/O, finite syntax checks and node-scoped image reads.
use crate::{
    error::{AppError, AppResult},
    storage::{self, WorkspaceSession},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    time::UNIX_EPOCH,
};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fingerprint {
    pub sha256: String,
    pub size: u64,
    pub modified_at_ms: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentDto {
    pub node_id: String,
    pub content: Value,
    pub fingerprint: Fingerprint,
    pub saved_revision: Option<u64>,
}

fn unsupported(message: impl Into<String>) -> AppError {
    AppError::new("FORMAT_UNSUPPORTED", message, None)
}
pub fn validate_document(value: &Value, path: &Path) -> AppResult<()> {
    if value["schemaVersion"] != 1 {
        return Err(unsupported("正文只支持 schemaVersion=1；保留原件"));
    }
    storage::validate(value, "Document", path)?;
    fn walk(n: &Value) -> AppResult<()> {
        let t = n["type"]
            .as_str()
            .ok_or_else(|| unsupported("缺少节点类型"))?;
        let children = n["content"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let allowed: &[&str] = match t {
            "heading" => &[
                "level",
                "align",
                "indent",
                "lineHeight",
                "spacingBefore",
                "spacingAfter",
            ],
            "paragraph" => &[
                "align",
                "indent",
                "lineHeight",
                "spacingBefore",
                "spacingAfter",
            ],
            "orderedList" => &["start"],
            "taskItem" => &["checked"],
            "codeBlock" => &["language"],
            "tableCell" | "tableHeader" => &["colspan", "rowspan", "colwidth"],
            "resourceImage" => &[
                "resourceId",
                "alt",
                "title",
                "caption",
                "width",
                "height",
                "align",
            ],
            "resourceLink" => &["resourceId"],
            "inlineMath" | "blockMath" => &["latex"],
            _ => &[],
        };
        if let Some(attrs) = n["attrs"].as_object() {
            for key in attrs.keys() {
                if !allowed.contains(&key.as_str()) {
                    return Err(unsupported(format!("{t} 不支持属性 {key}，禁止过滤后保存")));
                }
            }
        }
        let block = |v: &Value| {
            matches!(
                v["type"].as_str(),
                Some(
                    "paragraph"
                        | "heading"
                        | "bulletList"
                        | "orderedList"
                        | "taskList"
                        | "blockquote"
                        | "codeBlock"
                        | "horizontalRule"
                        | "table"
                        | "resourceImage"
                        | "blockMath"
                )
            )
        };
        let inline = |v: &Value| {
            matches!(
                v["type"].as_str(),
                Some("text" | "hardBreak" | "inlineMath" | "resourceLink")
            )
        };
        let a = &n["attrs"];
        let valid = match t {
            "doc" => children.iter().all(block),
            "paragraph" | "heading" | "resourceLink" => children.iter().all(inline),
            "text" => n["text"].as_str().is_some_and(|s| !s.is_empty()) && children.is_empty(),
            "bulletList" | "orderedList" => {
                !children.is_empty() && children.iter().all(|v| v["type"] == "listItem")
            }
            "taskList" => !children.is_empty() && children.iter().all(|v| v["type"] == "taskItem"),
            "listItem" | "taskItem" => {
                children.first().is_some_and(|v| v["type"] == "paragraph")
                    && children.iter().all(block)
            }
            "blockquote" => !children.is_empty() && children.iter().all(block),
            "codeBlock" => children
                .iter()
                .all(|v| v["type"] == "text" && v["marks"].as_array().is_none_or(Vec::is_empty)),
            "table" => !children.is_empty() && children.iter().all(|v| v["type"] == "tableRow"),
            "tableRow" => {
                !children.is_empty()
                    && children
                        .iter()
                        .all(|v| v["type"] == "tableCell" || v["type"] == "tableHeader")
            }
            "tableCell" | "tableHeader" => !children.is_empty() && children.iter().all(block),
            "hardBreak" | "horizontalRule" | "resourceImage" | "inlineMath" | "blockMath" => {
                children.is_empty()
            }
            _ => false,
        };
        if !valid {
            return Err(unsupported(format!("{t} 的子结构不受支持；保留原文")));
        }
        if t != "text" && n.get("text").is_some() {
            return Err(unsupported("非 text 节点不能携带 text"));
        }
        if t == "heading" && !a["level"].as_u64().is_some_and(|v| (1..=6).contains(&v)) {
            return Err(unsupported("标题 level 必须为 1～6"));
        }
        if t == "orderedList"
            && !a["start"].is_null()
            && !a["start"].as_u64().is_some_and(|v| v > 0)
        {
            return Err(unsupported("有序列表 start 必须为正整数"));
        }
        if t == "taskItem" && !a["checked"].is_boolean() {
            return Err(unsupported("任务 checked 必须为布尔"));
        }
        if t.ends_with("Math") && !a["latex"].is_string() {
            return Err(unsupported("公式必须保存 latex 字符串"));
        }
        if matches!(t, "resourceImage" | "resourceLink")
            && a["resourceId"]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .is_none()
        {
            return Err(unsupported("资源引用必须使用节点范围内 UUID"));
        }
        if t == "resourceImage" {
            for k in ["width", "height"] {
                if !a[k].is_null() && a[k] != "auto" && !a[k].as_f64().is_some_and(|v| v > 0.0) {
                    return Err(unsupported("图片尺寸必须为正数或 auto"));
                }
            }
            for k in ["alt", "title", "caption"] {
                if !a[k].is_null() && !a[k].is_string() {
                    return Err(unsupported("图片文字属性必须为字符串"));
                }
            }
        }
        if matches!(t, "paragraph" | "heading" | "resourceImage")
            && !a["align"].is_null()
            && !["left", "center", "right", "justify"]
                .iter()
                .any(|s| a["align"] == *s)
        {
            return Err(unsupported("align 无效"));
        }
        if t == "codeBlock" && !a["language"].is_null() && !a["language"].is_string() {
            return Err(unsupported("language 必须为字符串"));
        }
        if let Some(marks) = n["marks"].as_array() {
            if !inline(n) || t == "resourceLink" {
                return Err(unsupported("块节点不允许 marks"));
            }
            for mark in marks {
                let kind = mark["type"].as_str().unwrap_or("");
                let keys: &[&str] = match kind {
                    "bold" | "italic" | "strike" | "underline" => &[],
                    "link" => &["href", "title"],
                    "textStyle" => &["fontFamily", "fontSize", "color"],
                    _ => return Err(unsupported("未知 mark")),
                };
                if mark["attrs"]
                    .as_object()
                    .is_some_and(|attrs| attrs.keys().any(|k| !keys.contains(&k.as_str())))
                {
                    return Err(unsupported(format!("未知 {kind} mark 属性")));
                }
                if kind == "link"
                    && !mark["attrs"]["href"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("https://") || s.starts_with("http://"))
                {
                    return Err(unsupported("链接只支持 http/https"));
                }
            }
        }
        if matches!(t, "tableCell" | "tableHeader") {
            for k in ["colspan", "rowspan"] {
                if !a[k].is_null() && !a[k].as_u64().is_some_and(|v| v > 0) {
                    return Err(unsupported("表格跨度必须为正整数"));
                }
            }
            if !a["colwidth"].is_null()
                && !a["colwidth"]
                    .as_array()
                    .is_some_and(|v| v.iter().all(|n| n.as_u64().is_some_and(|i| i > 0)))
            {
                return Err(unsupported("表格列宽必须为正数数组或 null"));
            }
        }
        if t == "table" {
            let mut occupied = vec![
                vec![
                    false;
                    children
                        .iter()
                        .map(|r| r["content"].as_array().map_or(0, |cells| cells
                            .iter()
                            .map(|c| c["attrs"]["colspan"].as_u64().unwrap_or(1) as usize)
                            .sum()))
                        .max()
                        .unwrap_or(0)
                ];
                children.len()
            ];
            let mut widths = vec![];
            for (row_i, row) in children.iter().enumerate() {
                let mut col = 0;
                for cell in row["content"].as_array().unwrap() {
                    while col < occupied[row_i].len() && occupied[row_i][col] {
                        col += 1;
                    }
                    let width = cell["attrs"]["colspan"].as_u64().unwrap_or(1) as usize;
                    let height = cell["attrs"]["rowspan"].as_u64().unwrap_or(1) as usize;
                    if width == 0
                        || height == 0
                        || height > children.len() - row_i
                        || col + width > occupied[row_i].len()
                    {
                        return Err(unsupported("表格合并范围无效"));
                    }
                    for row in occupied.iter_mut().skip(row_i).take(height) {
                        for slot in row.iter_mut().skip(col).take(width) {
                            if *slot {
                                return Err(unsupported("表格合并重叠"));
                            }
                            *slot = true;
                        }
                    }
                    col += width;
                }
                widths.push(
                    occupied[row_i]
                        .iter()
                        .rposition(|v| *v)
                        .map_or(0, |v| v + 1),
                );
            }
            if widths.iter().any(|w| *w != widths[0]) {
                return Err(unsupported("表格各行宽度不一致"));
            }
        }
        for child in children {
            walk(child)?;
        }
        Ok(())
    }
    if value["document"]["type"] != "doc" {
        return Err(unsupported("正文根必须为 doc"));
    }
    walk(&value["document"])
}
#[cfg(all(feature = "v06-test", debug_assertions))]
fn wait_at_replace_barrier() -> AppResult<()> {
    use std::time::{Duration, Instant};
    let Some(directory) = std::env::var_os("KG_V06_TEST_REPLACE_BARRIER") else {
        return Ok(());
    };
    let directory = std::path::PathBuf::from(directory);
    let arm = directory.join("arm");
    if !arm.is_file() {
        return Ok(());
    }
    fs::remove_file(&arm).map_err(|e| AppError::io(e, &arm))?;
    let ready = directory.join("ready");
    let release = directory.join("release");
    fs::write(&ready, b"before ReplaceFileW").map_err(|e| AppError::io(e, &ready))?;
    let started = Instant::now();
    while !release.is_file() {
        if started.elapsed() > Duration::from_secs(10) {
            return Err(AppError::new(
                "IO_ERROR",
                "V06 试验屏障等待超时",
                Some(&ready),
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    fs::remove_file(&release).map_err(|e| AppError::io(e, &release))?;
    Ok(())
}

pub(crate) fn read_version(path: &Path) -> AppResult<(Vec<u8>, Fingerprint)> {
    if storage::is_reparse(path)? {
        return Err(unsupported("正文或资源不得通过重解析点读取"));
    }
    let before = fs::metadata(path).map_err(|e| AppError::io(e, path))?;
    let bytes = fs::read(path).map_err(|e| AppError::io(e, path))?;
    let after = fs::metadata(path).map_err(|e| AppError::io(e, path))?;
    if before.len() != after.len() || before.modified().ok() != after.modified().ok() {
        return Err(AppError::new(
            "REVISION_MISMATCH",
            "文件读取期间发生变化，请重试",
            Some(path),
        ));
    }
    let fp = Fingerprint {
        sha256: format!("{:x}", Sha256::digest(&bytes)),
        size: bytes.len() as u64,
        modified_at_ms: after
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis().to_string())
            .unwrap_or_default(),
    };
    Ok((bytes, fp))
}
pub(crate) fn parse(bytes: &[u8], path: &Path) -> AppResult<Value> {
    let value = serde_json::from_slice(bytes)
        .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(path)))?;
    validate_document(&value, path)?;
    Ok(value)
}
impl WorkspaceSession {
    pub fn load_document(&self, node_id: &str) -> AppResult<DocumentDto> {
        let node = self.get_node(node_id)?;
        let path = self.node_path(&node)?.join("content.json");
        let (bytes, fingerprint) = read_version(&path)?;
        Ok(DocumentDto {
            node_id: node.node.node_id,
            content: parse(&bytes, &path)?,
            fingerprint,
            saved_revision: None,
        })
    }
    pub fn save_document(
        &self,
        node_id: &str,
        baseline: &Fingerprint,
        edit_revision: u64,
        mut content: Value,
    ) -> AppResult<DocumentDto> {
        let node = self.get_node(node_id)?;
        let path = self.node_path(&node)?.join("content.json");
        validate_document(&content, &path)?;
        let (old, fp) = read_version(&path)?;
        parse(&old, &path)?;
        if fp.sha256 != baseline.sha256 || fp.size != baseline.size {
            return Err(AppError::new(
                "CONFLICT_EXTERNAL",
                "磁盘正文已经变化；当前编辑保留，未覆盖磁盘",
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
                "正文文件只读，保存失败；请保留当前编辑",
                Some(&path),
            ));
        }
        content["updatedAt"] =
            json!(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let mut bytes =
            serde_json::to_vec_pretty(&content).map_err(|e| unsupported(e.to_string()))?;
        bytes.push(b'\n');
        let op = Uuid::new_v4().to_string();
        let temporary = path.with_file_name(format!(".kg-save-{op}.tmp"));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| AppError::io(e, &temporary))?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| AppError::io(e, &temporary))?;
        drop(file);
        let (staged, _) = read_version(&temporary)?;
        parse(&staged, &temporary)?;
        if staged != bytes {
            return Err(AppError::new(
                "IO_ERROR",
                "暂存正文与候选不一致",
                Some(&temporary),
            ));
        }
        let fresh = fs::read(&path).map_err(|e| AppError::io(e, &path))?;
        if fresh != old {
            let _ = fs::remove_file(&temporary);
            return Err(AppError::new(
                "CONFLICT_EXTERNAL",
                "保存准备期间磁盘变化；拒绝覆盖",
                Some(&path),
            ));
        }
        let drafts = self.root.join(".kg/drafts");
        if storage::is_reparse(&drafts)? {
            return Err(unsupported("临时保护目录不允许重解析点"));
        }
        let operation = drafts.join(format!("save-{op}"));
        fs::create_dir(&operation).map_err(|e| AppError::io(e, &operation))?;
        let backup = operation.join("replaced.json");
        #[cfg(all(feature = "v06-test", debug_assertions))]
        wait_at_replace_barrier()?;
        let replaced = replace_file(&path, &temporary, &backup);
        let formal = fs::read(&path);
        let actual_old = fs::read(&backup);
        if let Err(e) = replaced {
            let changed = actual_old
                .as_deref()
                .is_ok_and(|actual| actual != old.as_slice());
            let mut error = AppError::io(e, &path);
            if changed {
                error.code = "CONFLICT_EXTERNAL".into();
                error.message_key = error.code.clone();
            }
            error.details = json!({"temporary":temporary,"protectedOriginal":backup,"message":"核查实际文件状态；保留材料，当前编辑保持 Dirty"});
            return Err(error);
        }
        if formal.as_deref().ok() != Some(bytes.as_slice())
            || actual_old.as_deref().ok() != Some(old.as_slice())
        {
            let mut e = AppError::new(
                "CONFLICT_EXTERNAL",
                "替换后检测到变化；保留实际旧版，停止继续保存",
                Some(&path),
            );
            e.details = json!({"protectedOriginal":backup,"temporary":temporary});
            return Err(e);
        }
        let result = self.load_document(node_id)?;
        if result.fingerprint.sha256 != format!("{:x}", Sha256::digest(&bytes)) {
            let mut error = AppError::new(
                "CONFLICT_EXTERNAL",
                "保存后磁盘再次变化，未确认成功",
                Some(&path),
            );
            error.details = json!({"protectedOriginal":backup,"temporary":temporary});
            return Err(error);
        }
        fs::remove_file(&backup).map_err(|e| AppError::io(e, &backup))?;
        fs::remove_dir(&operation).map_err(|e| AppError::io(e, &operation))?;
        Ok(DocumentDto {
            saved_revision: Some(edit_revision),
            ..result
        })
    }
    pub fn read_document_image(&self, node_id: &str, resource_id: &str) -> AppResult<String> {
        let resolved = self.resolve_resource(node_id, resource_id)?;
        if resolved.resource.resource_type != "image" {
            return Err(AppError::new(
                "RESOURCE_MISSING",
                "当前节点指定资源不是图片，原引用保留",
                None,
            ));
        }
        let path = std::path::PathBuf::from(
            resolved
                .path
                .ok_or_else(|| unsupported("图片必须指向节点内文件"))?,
        );
        if resolved.size.unwrap_or_default() > 20 * 1024 * 1024 {
            return Err(unsupported("V03/V04 图片样例显示限制为 20 MiB"));
        }
        let (bytes, fp) = read_version(&path)?;
        if Some(fp.sha256) != resolved.sha256 {
            return Err(AppError::new(
                "REVISION_MISMATCH",
                "图片读取期间发生变化，请重试",
                Some(&path),
            ));
        }
        let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            "image/jpeg"
        } else {
            return Err(unsupported("V03/V04 只显示 PNG/JPEG 图片样例"));
        };
        Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
    }
}
#[cfg(windows)]
pub(crate) fn replace_file(target: &Path, temp: &Path, backup: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn ReplaceFileW(
            target: *const u16,
            temp: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *mut std::ffi::c_void,
            reserved: *mut std::ffi::c_void,
        ) -> i32;
    }
    let wide = |p: &Path| {
        p.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let (t, s, b) = (wide(target), wide(temp), wide(backup));
    // Unique same-volume paths, flushed temporary; backup is the ACTUAL replaced version.
    if unsafe {
        ReplaceFileW(
            t.as_ptr(),
            s.as_ptr(),
            b.as_ptr(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
pub(crate) fn replace_file(_target: &Path, _temp: &Path, _backup: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "V03 保存只在 Windows 验证",
    ))
}
