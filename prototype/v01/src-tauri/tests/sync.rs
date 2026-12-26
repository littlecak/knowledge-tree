use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
use v01_core::{
    models::NodeKind,
    storage::WorkspaceSession,
    sync::SyncEngine,
    watcher::{EventStream, Monitor},
};
struct F {
    root: PathBuf,
}
impl F {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("kg-v05-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        WorkspaceSession::create(&root.join("库"), "V05").unwrap();
        Self { root }
    }
    fn session(&self) -> WorkspaceSession {
        WorkspaceSession::open(&self.root.join("库")).unwrap()
    }
    fn node(&self, name: &str, kind: NodeKind) -> String {
        self.session()
            .create_node(None, name, kind)
            .unwrap()
            .nodes
            .into_iter()
            .find(|n| n.node.title == name)
            .unwrap()
            .node
            .node_id
    }
    fn p(&self, name: &str) -> PathBuf {
        self.root.join("库").join(name)
    }
}
impl Drop for F {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
#[test]
fn full_registers_only_new_and_keeps_existing_material() {
    let f = F::new();
    fs::create_dir(f.p("新")).unwrap();
    fs::write(f.p("新/index.md"), "附件").unwrap();
    fs::create_dir(f.p("旧")).unwrap();
    fs::write(f.p("旧/content.json"), "protected").unwrap();
    let e = SyncEngine::new(f.session()).unwrap();
    assert_eq!(e.snapshot.nodes.len(), 1);
    assert_eq!(e.snapshot.nodes[0].node.node_kind, NodeKind::Topic);
    assert!(!f.p("旧/.kg-node.json").exists());
    assert_eq!(fs::read_to_string(f.p("新/index.md")).unwrap(), "附件");
}
#[test]
fn known_missing_or_changed_identity_is_not_recreated() {
    let f = F::new();
    let id = f.node("节点", NodeKind::Topic);
    let mut e = SyncEngine::new(f.session()).unwrap();
    let p = f.p("节点/.kg-node.json");
    let old = fs::read(&p).unwrap();
    fs::remove_file(&p).unwrap();
    e.full("manual").unwrap();
    assert!(!p.exists());
    assert_eq!(e.snapshot.nodes[0].node.node_id, id);
    assert!(e.authorize(Some(&id)).is_err());
    let mut v: Value = serde_json::from_slice(&old).unwrap();
    v["nodeId"] = json!(Uuid::new_v4().to_string());
    fs::write(&p, serde_json::to_vec(&v).unwrap()).unwrap();
    e.full("manual").unwrap();
    assert_eq!(e.snapshot.nodes[0].node.node_id, id);
    assert!(e
        .snapshot
        .issues
        .iter()
        .any(|i| i.code == "MANAGED_EXTERNAL"));
    fs::write(&p, old).unwrap();
    e.full("manual").unwrap();
    assert!(e.authorize(Some(&id)).is_ok());
}
#[test]
fn rename_move_and_illegal_hierarchy_keep_id() {
    let f = F::new();
    let id = f.node("分类", NodeKind::Category);
    let topic = f.node("主题", NodeKind::Topic);
    let mut e = SyncEngine::new(f.session()).unwrap();
    let body = fs::read(f.p("分类/content.json")).unwrap();
    fs::rename(f.p("分类"), f.p("更名")).unwrap();
    e.reconcile(&[f.p("分类"), f.p("更名")], 2).unwrap();
    assert_eq!(
        e.snapshot
            .nodes
            .iter()
            .find(|n| n.node.node_id == id)
            .unwrap()
            .relative_path,
        "更名"
    );
    fs::rename(f.p("更名"), f.p("主题/更名")).unwrap();
    e.reconcile(&[f.p("更名"), f.p("主题/更名")], 2).unwrap();
    let n = e
        .snapshot
        .nodes
        .iter()
        .find(|n| n.node.node_id == id)
        .unwrap();
    assert_eq!(n.parent_id.as_deref(), Some(topic.as_str()));
    assert!(e
        .snapshot
        .issues
        .iter()
        .any(|i| i.code == "INVALID_HIERARCHY"));
    assert_eq!(fs::read(f.p("主题/更名/content.json")).unwrap(), body);
}
#[test]
fn confirmed_delete_never_recreates_old_identity() {
    let f = F::new();
    let id = f.node("主题", NodeKind::Topic);
    let mut e = SyncEngine::new(f.session()).unwrap();
    fs::remove_dir_all(f.p("主题")).unwrap();
    e.reconcile(&[f.p("主题")], 1).unwrap();
    assert!(e.snapshot.nodes.is_empty());
    assert!(e.authorize(Some(&id)).is_err());
    fs::create_dir(f.p("主题")).unwrap();
    e.reconcile(&[f.p("主题")], 1).unwrap();
    assert!(!f.p("主题/.kg-node.json").exists());
}
#[test]
fn light_is_current_node_one_level_not_round_robin() {
    let f = F::new();
    let id = f.node("当前", NodeKind::Topic);
    f.node("其他", NodeKind::Category);
    fs::create_dir_all(f.p("其他/深层/更深")).unwrap();
    let mut e = SyncEngine::new(f.session()).unwrap();
    e.selected = Some(id);
    let full = e.diagnostics.full_scans;
    e.light().unwrap();
    assert_eq!(e.diagnostics.interval_ms, 1800000);
    assert_eq!(e.diagnostics.full_scans, full);
    let a = e.diagnostics.audits.last().unwrap();
    assert!(!a.recursive);
    assert_eq!(a.enumerated, vec!["当前"]);
    assert!(!a.read.iter().any(|p| p.contains("深层")));
}
#[test]
fn manifest_external_change_isolates_only_affected_node() {
    let f = F::new();
    let a = f.node("甲", NodeKind::Topic);
    let b = f.node("乙", NodeKind::Topic);
    let mut e = SyncEngine::new(f.session()).unwrap();
    let p = f.p("甲/.kg-resources.json");
    let old = fs::read(&p).unwrap();
    fs::write(&p, b"{bad").unwrap();
    e.reconcile(&[p.clone()], 1).unwrap();
    assert!(e.authorize(Some(&a)).is_err());
    assert!(e.authorize(Some(&b)).is_ok());
    assert_eq!(fs::read(&p).unwrap(), b"{bad");
    fs::write(&p, old).unwrap();
    e.full("restored").unwrap();
    assert!(e.authorize(Some(&a)).is_ok());
}
#[test]
fn native_windows_events_register_debounce_and_stop() {
    let f = F::new();
    let session = f.session();
    let stream = EventStream::open(&session.root).unwrap();
    let e = SyncEngine::new(session).unwrap();
    let sid = e.session.session_id.clone();
    let state = Arc::new(Mutex::new(Some(e)));
    let events = Arc::new(Mutex::new(vec![]));
    let out = events.clone();
    let m = Monitor::start(stream, state.clone(), sid, move |u| {
        out.lock().unwrap().push(u)
    });
    fs::create_dir(f.p("实时")).unwrap();
    let until = Instant::now() + Duration::from_secs(8);
    loop {
        if state
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .snapshot
            .nodes
            .iter()
            .any(|n| n.node.title == "实时")
        {
            break;
        }
        assert!(Instant::now() < until, "native event missing");
        thread::sleep(Duration::from_millis(30));
    }
    let id = state.lock().unwrap().as_ref().unwrap().snapshot.nodes[0]
        .node
        .node_id
        .clone();
    fs::write(f.p("实时/普通.txt"), b"one").unwrap();
    thread::sleep(Duration::from_millis(700));
    assert_eq!(
        state.lock().unwrap().as_ref().unwrap().snapshot.nodes[0]
            .node
            .node_id,
        id
    );
    assert!(!events.lock().unwrap().is_empty());
    drop(m);
    let n = events.lock().unwrap().len();
    fs::create_dir(f.p("停止后")).unwrap();
    thread::sleep(Duration::from_millis(350));
    assert_eq!(events.lock().unwrap().len(), n);
}
#[test]
fn reserved_conflict_is_not_a_node() {
    let f = F::new();
    f.node("正常", NodeKind::Topic);
    fs::remove_file(f.p("正常/content.json")).unwrap();
    fs::create_dir(f.p("正常/content.json")).unwrap();
    let e = SyncEngine::new(f.session()).unwrap();
    assert!(e.snapshot.issues.iter().any(|i| i.code == "NAME_RESERVED"));
    assert!(!f.p("正常/content.json/.kg-node.json").exists());
}
#[test]
fn nested_workspace_root_is_not_initialized_as_a_node() {
    let f = F::new();
    let nested = f.p("嵌套库");
    // Move an independently created workspace here to model an external nested root.
    let independent = f.root.join("独立库");
    WorkspaceSession::create(&independent, "独立库").unwrap();
    fs::rename(independent, &nested).unwrap();
    let before = fs::read(nested.join("workspace.json")).unwrap();
    let e = SyncEngine::new(f.session()).unwrap();
    assert!(e
        .snapshot
        .issues
        .iter()
        .any(|i| i.code == "NESTED_WORKSPACE"));
    assert!(!nested.join(".kg-node.json").exists());
    assert_eq!(fs::read(nested.join("workspace.json")).unwrap(), before);
}
