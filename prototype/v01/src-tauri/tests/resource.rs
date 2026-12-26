use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;
use v01_core::{
    models::NodeKind,
    resource::{Resource, ResourceManifest},
    storage::WorkspaceSession,
};

struct Fixture {
    root: PathBuf,
    session: WorkspaceSession,
    a: String,
    b: String,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("kg-v04-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let session = WorkspaceSession::create(&root.join("库"), "资源测试").unwrap();
        session
            .create_node(None, "节点甲", NodeKind::Topic)
            .unwrap();
        let snapshot = session
            .create_node(None, "节点乙", NodeKind::Topic)
            .unwrap();
        let id = |title: &str| {
            snapshot
                .nodes
                .iter()
                .find(|n| n.node.title == title)
                .unwrap()
                .node
                .node_id
                .clone()
        };
        Self {
            root,
            session,
            a: id("节点甲"),
            b: id("节点乙"),
        }
    }
    fn node(&self, name: &str) -> PathBuf {
        self.session.root.join(name)
    }
    fn source(&self, filename: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.join(filename);
        fs::write(&path, bytes).unwrap();
        path
    }
    fn manifest_path(&self, name: &str) -> PathBuf {
        self.node(name).join(".kg-resources.json")
    }
    fn set_manifest(&self, name: &str, value: &Value) {
        fs::write(
            self.manifest_path(name),
            serde_json::to_vec_pretty(value).unwrap(),
        )
        .unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn record(id: &str, path: &str) -> Value {
    json!({"resourceId":id,"resourceType":"image","displayName":"测试图片","relativePath":path})
}
fn manifest(records: Vec<Value>) -> Value {
    json!({"schemaVersion":1,"resources":records})
}
fn file_count(path: &Path) -> usize {
    fs::read_dir(path).unwrap().count()
}

#[test]
fn manifest_empty_schema_and_duplicate_uuid_are_checked_without_writes() {
    let f = Fixture::new();
    assert!(f
        .session
        .list_resources(&f.a)
        .unwrap()
        .manifest
        .resources
        .is_empty());
    let id = "33333333-3333-4333-8333-333333333333";
    let mut value = manifest(vec![record(id, "a.png"), record(id, "b.png")]);
    f.set_manifest("节点甲", &value);
    let old = fs::read(f.manifest_path("节点甲")).unwrap();
    assert_eq!(
        f.session.list_resources(&f.a).unwrap_err().code,
        "RESOURCE_ID_DUPLICATE"
    );
    assert_eq!(fs::read(f.manifest_path("节点甲")).unwrap(), old);
    assert!(f.session.list_resources(&f.b).is_ok());
    value["resources"][1]["resourceId"] = json!(Uuid::new_v4().to_string());
    value["resources"][0]["unexpected"] = json!(true);
    f.set_manifest("节点甲", &value);
    assert_eq!(
        f.session.list_resources(&f.a).unwrap_err().code,
        "FORMAT_INVALID"
    );
}
#[test]
fn uuid_case_alias_is_duplicate_within_node_but_cross_node_ids_are_legal() {
    let f = Fixture::new();
    let id = "abcdabcd-abcd-4abc-8abc-abcdabcdabcd";
    f.set_manifest(
        "节点甲",
        &manifest(vec![
            record(id, "a.png"),
            record(&id.to_uppercase(), "b.png"),
        ]),
    );
    assert_eq!(
        f.session.list_resources(&f.a).unwrap_err().code,
        "RESOURCE_ID_DUPLICATE"
    );
    let png_a = b"\x89PNG\r\n\x1a\npictureA";
    let png_b = b"\x89PNG\r\n\x1a\npictureB";
    fs::write(f.node("节点甲").join("a.png"), png_a).unwrap();
    fs::write(f.node("节点乙").join("b.png"), png_b).unwrap();
    f.set_manifest("节点甲", &manifest(vec![record(id, "a.png")]));
    f.set_manifest("节点乙", &manifest(vec![record(id, "b.png")]));
    let a = f
        .session
        .resolve_resource(&f.a, &id.to_uppercase())
        .unwrap();
    let b = f.session.resolve_resource(&f.b, id).unwrap();
    assert_eq!(a.sha256.as_deref(), Some(sha(png_a).as_str()));
    assert_eq!(b.sha256.as_deref(), Some(sha(png_b).as_str()));
    assert_ne!(a.sha256, b.sha256);
    assert!(f
        .session
        .read_document_image(&f.a, id)
        .unwrap()
        .contains("base64"));
    assert_ne!(
        f.session.read_document_image(&f.a, id).unwrap(),
        f.session.read_document_image(&f.b, id).unwrap()
    );
    assert_eq!(a.node_id, f.a);
    assert_eq!(b.node_id, f.b);
}

#[test]
fn png_jpeg_and_same_filename_imports_copy_without_overwrite() {
    let f = Fixture::new();
    let source = f.source("中文 图片 #1.png", b"\x89PNG\r\n\x1a\nfirst image");
    let original = fs::read(&source).unwrap();
    let content_before = fs::read(f.node("节点甲").join("content.json")).unwrap();
    let other_before = fs::read(f.manifest_path("节点乙")).unwrap();
    let a = f.session.import_resource(&f.a, &source, "image").unwrap();
    let first = f.session.resolve_resource(&f.a, &a.resource_id).unwrap();
    assert_eq!(a.display_name, "中文 图片 #1.png");
    assert_eq!(a.resource_type, "image");
    assert!(a
        .relative_path
        .as_ref()
        .unwrap()
        .starts_with("__kg_resources/images/"));
    assert_eq!(first.sha256.as_deref(), Some(sha(&original).as_str()));
    assert_eq!(fs::read(&source).unwrap(), original);
    let source2_dir = f.root.join("另一个目录");
    fs::create_dir(&source2_dir).unwrap();
    let source2 = source2_dir.join("中文 图片 #1.png");
    let second_bytes = b"\x89PNG\r\n\x1a\nsecond image";
    fs::write(&source2, second_bytes).unwrap();
    let b = f.session.import_resource(&f.a, &source2, "image").unwrap();
    assert_ne!(a.resource_id, b.resource_id);
    assert_ne!(a.relative_path, b.relative_path);
    assert_eq!(a.display_name, b.display_name);
    assert_eq!(fs::read(first.path.unwrap()).unwrap(), original);
    assert_eq!(fs::read(&source2).unwrap(), second_bytes);
    let jpg = f.source("空 格 照片.jpg", b"\xff\xd8\xff\xe0jpeg fixture");
    let jpeg = f.session.import_resource(&f.a, &jpg, "image").unwrap();
    assert!(f
        .session
        .read_document_image(&f.a, &jpeg.resource_id)
        .unwrap()
        .starts_with("data:image/jpeg;base64,"));
    assert_eq!(
        f.session
            .list_resources(&f.a)
            .unwrap()
            .manifest
            .resources
            .len(),
        3
    );
    assert_eq!(
        fs::read(f.node("节点甲").join("content.json")).unwrap(),
        content_before
    );
    assert_eq!(fs::read(f.manifest_path("节点乙")).unwrap(), other_before);
    assert!(fs::read_dir(f.session.root.join(".kg/drafts"))
        .unwrap()
        .next()
        .is_none());
}

#[test]
fn pdf_docx_txt_attachment_imports_are_byte_identical_and_scoped() {
    let f = Fixture::new();
    let cases: [(&str, &[u8]); 3] = [
        ("参考资料.pdf", b"%PDF-1.7\nfixture\n%%EOF"),
        ("说明 文档.docx", b"PK\x03\x04docx byte fixture"),
        ("说明.txt", "中文文本和 UTF-8\n".as_bytes()),
    ];
    for (name, bytes) in cases {
        let source = f.source(name, bytes);
        let resource = f
            .session
            .import_resource(&f.a, &source, "attachment")
            .unwrap();
        let resolved = f
            .session
            .resolve_resource(&f.a, &resource.resource_id)
            .unwrap();
        assert_eq!(resource.resource_type, "attachment");
        assert_eq!(resource.display_name, name);
        assert_eq!(resolved.sha256.unwrap(), sha(bytes));
        assert_eq!(resolved.size, Some(bytes.len() as u64));
        assert_eq!(fs::read(resolved.path.unwrap()).unwrap(), bytes);
        assert_eq!(fs::read(source).unwrap(), bytes);
        assert_eq!(
            f.session
                .resolve_resource(&f.b, &resource.resource_id)
                .unwrap_err()
                .code,
            "RESOURCE_MISSING"
        );
    }
}

#[test]
fn corrupt_missing_or_readonly_manifest_refuses_import_without_new_files() {
    let f = Fixture::new();
    let source = f.source("资源.txt", b"source must remain");
    let path = f.manifest_path("节点甲");
    let attachments = f.node("节点甲").join("__kg_resources/attachments");
    fs::write(&path, b"{invalid").unwrap();
    assert_eq!(
        f.session
            .import_resource(&f.a, &source, "attachment")
            .unwrap_err()
            .code,
        "FORMAT_INVALID"
    );
    assert_eq!(fs::read(&path).unwrap(), b"{invalid");
    assert_eq!(file_count(&attachments), 0);
    fs::remove_file(&path).unwrap();
    assert_eq!(
        f.session
            .import_resource(&f.a, &source, "attachment")
            .unwrap_err()
            .code,
        "NOT_FOUND_CONFIRMED"
    );
    assert!(!path.exists());
    f.set_manifest("节点甲", &manifest(vec![]));
    let mut permissions = fs::metadata(&path).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&path, permissions.clone()).unwrap();
    let old = fs::read(&path).unwrap();
    assert_eq!(
        f.session
            .import_resource(&f.a, &source, "attachment")
            .unwrap_err()
            .code,
        "TEMP_UNAVAILABLE"
    );
    assert_eq!(fs::read(&path).unwrap(), old);
    assert_eq!(file_count(&attachments), 0);
    permissions.set_readonly(false);
    fs::set_permissions(&path, permissions).unwrap();
    assert_eq!(fs::read(source).unwrap(), b"source must remain");
}

#[test]
fn invalid_source_type_missing_file_or_non_directory_target_preserves_manifest() {
    let f = Fixture::new();
    let old = fs::read(f.manifest_path("节点甲")).unwrap();
    assert!(f
        .session
        .import_resource(&f.a, &f.root.join("不存在.png"), "image")
        .is_err());
    assert!(f
        .session
        .import_resource(&f.a, &f.root, "attachment")
        .is_err());
    assert!(f
        .session
        .import_resource(&f.a, Path::new("../relative.txt"), "attachment")
        .is_err());
    let source = f.source("普通文件.txt", b"not an image");
    assert_eq!(
        f.session
            .import_resource(&f.a, &source, "image")
            .unwrap_err()
            .code,
        "FORMAT_UNSUPPORTED"
    );
    assert!(f.session.import_resource(&f.a, &source, "webpage").is_err());
    let target = f.node("节点甲").join("__kg_resources/attachments");
    fs::remove_dir(&target).unwrap();
    fs::write(&target, b"not a directory").unwrap();
    assert!(f
        .session
        .import_resource(&f.a, &source, "attachment")
        .is_err());
    assert_eq!(fs::read(target).unwrap(), b"not a directory");
    assert_eq!(fs::read(f.manifest_path("节点甲")).unwrap(), old);
    assert_eq!(fs::read(source).unwrap(), b"not an image");
}

#[test]
fn escape_internal_file_subnode_and_missing_file_paths_do_not_fallback() {
    let f = Fixture::new();
    let id = Uuid::new_v4().to_string();
    let outside = f.source("outside.png", b"\x89PNG\r\n\x1a\noutside");
    let outside_before = fs::read(&outside).unwrap();
    for path in [
        "../outside.png",
        "__kg_resources/../../outside.png",
        "C:/outside.png",
        "/outside.png",
        "__kg_resources//images/x.png",
        "subnode/x.png",
        ".kg-node.json",
        "content.json",
        "__kg_resources/images/../x.png",
        "__kg_resources\\images\\x.png",
    ] {
        let value = manifest(vec![record(&id, path)]);
        f.set_manifest("节点甲", &value);
        let old = fs::read(f.manifest_path("节点甲")).unwrap();
        assert!(
            f.session.resolve_resource(&f.a, &id).is_err(),
            "should reject {path}"
        );
        assert_eq!(fs::read(f.manifest_path("节点甲")).unwrap(), old);
    }
    f.set_manifest("节点甲", &manifest(vec![record(&id, "missing.png")]));
    assert_eq!(
        f.session.resolve_resource(&f.a, &id).unwrap_err().code,
        "NOT_FOUND_CONFIRMED"
    );
    assert_eq!(fs::read(outside).unwrap(), outside_before);
}

#[test]
fn rename_and_whole_workspace_copy_keep_resource_identity_and_relative_paths() {
    let f = Fixture::new();
    let source = f.source("迁移 图片.png", b"\x89PNG\r\n\x1a\nportable");
    let record = f.session.import_resource(&f.a, &source, "image").unwrap();
    let old_workspace = f.session.scan().unwrap().workspace.workspace_id;
    let old_body = fs::read(f.node("节点甲").join("content.json")).unwrap();
    f.session.rename_node(&f.a, "节点甲已改名").unwrap();
    let resolved = f
        .session
        .resolve_resource(&f.a, &record.resource_id)
        .unwrap();
    assert_eq!(resolved.resource.relative_path, record.relative_path);
    assert_eq!(
        resolved.sha256.as_deref(),
        Some(sha(&fs::read(&source).unwrap()).as_str())
    );
    assert_eq!(
        fs::read(f.node("节点甲已改名").join("content.json")).unwrap(),
        old_body
    );
    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), target).unwrap();
            }
        }
    }
    let target = f.root.join("复制后知识库");
    copy_tree(&f.session.root, &target);
    let migrated = WorkspaceSession::open(&target).unwrap();
    assert_eq!(
        migrated.scan().unwrap().workspace.workspace_id,
        old_workspace
    );
    let after = migrated
        .resolve_resource(&f.a, &record.resource_id)
        .unwrap();
    assert_eq!(after.resource.resource_id, record.resource_id);
    assert_eq!(after.resource.relative_path, record.relative_path);
    assert_eq!(after.sha256, resolved.sha256);
    assert_eq!(
        migrated
            .read_document_image(&f.a, &record.resource_id)
            .unwrap(),
        f.session
            .read_document_image(&f.a, &record.resource_id)
            .unwrap()
    );
}

#[cfg(windows)]
#[test]
fn junction_target_is_rejected_without_writing_outside_node() {
    use std::process::Command;
    let f = Fixture::new();
    let outside = f.root.join("外部目录");
    fs::create_dir(&outside).unwrap();
    let target = f.node("节点甲").join("__kg_resources/images");
    fs::remove_dir(&target).unwrap();
    // A Junction does not require the optional symlink privilege.
    let script = format!(
        "New-Item -ItemType Junction -Path '{}' -Target '{}' | Out-Null",
        target.display(),
        outside.display()
    );
    let status = Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .status()
        .unwrap();
    assert!(
        status.success(),
        "Junction fixture must be created for this NTFS test"
    );
    let source = f.source("测试.png", b"\x89PNG\r\n\x1a\nno escape");
    let old = fs::read(f.manifest_path("节点甲")).unwrap();
    assert_eq!(
        f.session
            .import_resource(&f.a, &source, "image")
            .unwrap_err()
            .code,
        "VALIDATION_FAILED"
    );
    assert_eq!(file_count(&outside), 0);
    let id = Uuid::new_v4().to_string();
    fs::write(outside.join("x.png"), b"\x89PNG\r\n\x1a\nprotected").unwrap();
    f.set_manifest(
        "节点甲",
        &manifest(vec![record(&id, "__kg_resources/images/x.png")]),
    );
    assert!(f.session.resolve_resource(&f.a, &id).is_err());
    assert_eq!(
        fs::read(outside.join("x.png")).unwrap(),
        b"\x89PNG\r\n\x1a\nprotected"
    );
    // Remove only the junction itself before fixture cleanup.
    fs::remove_dir(&target).unwrap();
    assert!(outside.join("x.png").exists());
    // Original bytes were saved before intentionally replacing the synthetic fixture manifest.
    assert!(String::from_utf8(old).unwrap().contains("resources"));
}

#[test]
fn webpage_and_video_records_read_without_unneeded_file_identity() {
    let f = Fixture::new();
    let id = Uuid::new_v4().to_string();
    f.set_manifest("节点甲", &manifest(vec![json!({"resourceId":id,"resourceType":"webpage","displayName":"网页","url":"https://example.com","description":"只读夹具"})]));
    let result = f.session.resolve_resource(&f.a, &id).unwrap();
    assert!(result.path.is_none());
    assert!(result.sha256.is_none());
    let raw = serde_json::to_value(result.resource).unwrap();
    assert!(raw.get("nodeId").is_none());
    assert!(raw.get("sha256").is_none());
    let _: Resource = serde_json::from_value(raw).unwrap();
    let _: ResourceManifest = serde_json::from_value(manifest(vec![])).unwrap();
}

#[cfg(windows)]
#[test]
fn blocked_manifest_replacement_cleans_only_the_new_unregistered_copy() {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    let f = Fixture::new();
    let source = f.source("写入被阻止.txt", b"original source");
    let path = f.manifest_path("节点甲");
    let old = fs::read(&path).unwrap();
    let target = f.node("节点甲").join("__kg_resources/attachments");
    // Permit manifest reads but deny deletion/replacement while this handle lives.
    let locked = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .unwrap();
    let error = f
        .session
        .import_resource(&f.a, &source, "attachment")
        .unwrap_err();
    assert_eq!(error.code, "IO_ERROR");
    assert_eq!(fs::read(&path).unwrap(), old);
    assert_eq!(file_count(&target), 0);
    assert_eq!(fs::read(&source).unwrap(), b"original source");
    assert_eq!(error.details["newFileRemoved"], true);
    drop(locked);
}
