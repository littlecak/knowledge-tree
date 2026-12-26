use serde_json::{json, Value};
use std::{fs, path::PathBuf};
use uuid::Uuid;
use v01_core::{document::validate_document, models::NodeKind, storage::WorkspaceSession};
struct Fixture {
    root: PathBuf,
    s: WorkspaceSession,
    id: String,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("kg-v03-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let s = WorkspaceSession::create(&root.join("库"), "正文测试").unwrap();
        let snap = s.create_node(None, "主题", NodeKind::Topic).unwrap();
        let id = snap.nodes[0].node.node_id.clone();
        Self { root, s, id }
    }
    fn content(&self) -> PathBuf {
        self.s.root.join("主题/content.json")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn doc() -> Value {
    json!({"schemaVersion":1,"updatedAt":"2026-11-19T00:00:00Z","document":{"type":"doc","content":[{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"持久化"}]},{"type":"paragraph","content":[{"type":"text","text":"正文"}]}]}})
}
#[test]
fn document_save_and_reopen_preserve_node_identity() {
    let f = Fixture::new();
    let before = f.s.load_document(&f.id).unwrap();
    let saved =
        f.s.save_document(&f.id, &before.fingerprint, 4, doc())
            .unwrap();
    assert_eq!(saved.saved_revision, Some(4));
    let reopened = WorkspaceSession::open(&f.s.root)
        .unwrap()
        .load_document(&f.id)
        .unwrap();
    assert_eq!(saved.content, reopened.content);
    assert_eq!(saved.fingerprint.sha256, reopened.fingerprint.sha256);
    assert_eq!(reopened.node_id, f.id);
    assert!(fs::read_dir(f.s.root.join(".kg/drafts"))
        .unwrap()
        .next()
        .is_none());
}
#[test]
fn invalid_and_missing_content_are_not_replaced() {
    let f = Fixture::new();
    let old = f.s.load_document(&f.id).unwrap();
    fs::write(f.content(), b"{broken").unwrap();
    assert_eq!(f.s.load_document(&f.id).unwrap_err().code, "FORMAT_INVALID");
    assert!(f
        .s
        .save_document(&f.id, &old.fingerprint, 1, doc())
        .is_err());
    assert_eq!(fs::read(f.content()).unwrap(), b"{broken");
    fs::remove_file(f.content()).unwrap();
    assert!(f.s.load_document(&f.id).is_err());
    assert!(!f.content().exists());
}
#[test]
fn external_write_refuses_overwrite_even_valid_candidate() {
    let f = Fixture::new();
    let old = f.s.load_document(&f.id).unwrap();
    let mut external = doc();
    external["document"]["content"][0]["content"][0]["text"] = json!("外部");
    let bytes = serde_json::to_vec(&external).unwrap();
    fs::write(f.content(), &bytes).unwrap();
    assert_eq!(
        f.s.save_document(&f.id, &old.fingerprint, 2, doc())
            .unwrap_err()
            .code,
        "CONFLICT_EXTERNAL"
    );
    assert_eq!(fs::read(f.content()).unwrap(), bytes);
}
#[test]
fn readonly_target_reports_failure_and_keeps_file() {
    let f = Fixture::new();
    let loaded = f.s.load_document(&f.id).unwrap();
    let bytes = fs::read(f.content()).unwrap();
    let mut p = fs::metadata(f.content()).unwrap().permissions();
    p.set_readonly(true);
    fs::set_permissions(f.content(), p.clone()).unwrap();
    assert_eq!(
        f.s.save_document(&f.id, &loaded.fingerprint, 1, doc())
            .unwrap_err()
            .code,
        "TEMP_UNAVAILABLE"
    );
    assert_eq!(bytes, fs::read(f.content()).unwrap());
    p.set_readonly(false);
    fs::set_permissions(f.content(), p).unwrap();
}
#[test]
fn schema_and_unknown_attributes_are_rejected_without_loss() {
    let f = Fixture::new();
    for mut v in [doc(), doc(), doc()] {
        if v["document"]["content"][0]["type"] == "heading" {
            v["document"]["content"][0]["attrs"]["mystery"] = json!("keep");
        }
        assert!(validate_document(&v, &f.content()).is_err());
    }
    let mut unknown = doc();
    unknown["document"]["content"][0]["type"] = json!("customWidget");
    assert!(validate_document(&unknown, &f.content()).is_err());
    assert!(f.s.load_document("../../../arbitrary").is_err());
}
#[test]
fn image_lookup_is_scoped_to_owning_node_and_rejects_escape() {
    let f = Fixture::new();
    let id = Uuid::new_v4().to_string();
    let image = f.s.root.join("主题/__kg_resources/images/x.png");
    fs::write(&image, b"\x89PNG\r\n\x1a\nsample").unwrap();
    let manifest = f.s.root.join("主题/.kg-resources.json");
    let value = json!({"schemaVersion":1,"resources":[{"resourceId":id,"resourceType":"image","displayName":"图","relativePath":"__kg_resources/images/x.png"}]});
    fs::write(&manifest, serde_json::to_vec(&value).unwrap()).unwrap();
    assert!(f
        .s
        .read_document_image(&f.id, &id)
        .unwrap()
        .starts_with("data:image/png;base64,"));
    let snap =
        f.s.create_node(None, "另一个节点", NodeKind::Topic)
            .unwrap();
    let other = snap
        .nodes
        .iter()
        .find(|n| n.node.title == "另一个节点")
        .unwrap();
    assert!(f.s.read_document_image(&other.node.node_id, &id).is_err());
    let mut escaped = value;
    escaped["resources"][0]["relativePath"] = json!("../outside.png");
    fs::write(&manifest, serde_json::to_vec(&escaped).unwrap()).unwrap();
    assert!(f.s.read_document_image(&f.id, &id).is_err());
}
