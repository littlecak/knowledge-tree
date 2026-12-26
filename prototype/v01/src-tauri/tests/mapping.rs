use std::{fs, path::PathBuf};
use uuid::Uuid;
use v01_core::{
    models::NodeKind::{Category, Topic},
    storage::WorkspaceSession,
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("knowledge-tree-v01-{}", Uuid::new_v4()));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
    fn root(&self) -> PathBuf {
        self.0.join("测试知识库")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn id(s: &WorkspaceSession, path: &str) -> String {
    s.scan()
        .unwrap()
        .nodes
        .iter()
        .find(|n| n.relative_path == path)
        .unwrap()
        .node
        .node_id
        .clone()
}
#[test]
fn workspace_create_reopen_and_unique_identity() {
    let f = Fixture::new();
    let root = f.root();
    let s = WorkspaceSession::create(&root, "测试").unwrap();
    let before = s.scan().unwrap();
    assert!(Uuid::parse_str(&before.workspace.workspace_id).is_ok());
    assert!(before.nodes.is_empty());
    assert_eq!(before.workspace.settings.auto_save_delay_ms, 30000);
    drop(s);
    let s = WorkspaceSession::open(&root).unwrap();
    assert_eq!(
        before.workspace.workspace_id,
        s.scan().unwrap().workspace.workspace_id
    );
    let other = WorkspaceSession::create(&f.0.join("另一个库"), "另一个").unwrap();
    assert_ne!(
        before.workspace.workspace_id,
        other.scan().unwrap().workspace.workspace_id
    );
    let value: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("workspace.json")).unwrap()).unwrap();
    assert!(!value.to_string().contains(&f.0.display().to_string()));
}
#[test]
fn categories_topics_and_hierarchy() {
    let f = Fixture::new();
    let s = WorkspaceSession::create(&f.root(), "测试").unwrap();
    s.create_node(None, "汽车工程", Category).unwrap();
    let car = id(&s, "汽车工程");
    s.create_node(Some(&car), "智能底盘", Category).unwrap();
    s.create_node(Some(&car), "电机控制", Topic).unwrap();
    let motor = id(&s, "汽车工程/电机控制");
    s.create_node(Some(&motor), "控制方法", Topic).unwrap();
    s.create_node(None, "计算机科学", Category).unwrap();
    let snapshot = s.scan().unwrap();
    assert_eq!(snapshot.nodes.len(), 5);
    assert_eq!(
        snapshot
            .nodes
            .iter()
            .map(|n| &n.node.node_id)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        5
    );
    assert_eq!(
        snapshot
            .nodes
            .iter()
            .find(|n| n.relative_path == "汽车工程/智能底盘")
            .unwrap()
            .parent_id,
        Some(car)
    );
    assert_eq!(
        snapshot
            .nodes
            .iter()
            .find(|n| n.relative_path == "汽车工程/电机控制/控制方法")
            .unwrap()
            .parent_id,
        Some(motor)
    );
    for node in snapshot.nodes {
        let p = s.root.join(node.relative_path);
        assert!(p.join(".kg-node.json").is_file());
        assert!(p.join("content.json").is_file());
        assert!(p.join(".kg-resources.json").is_file());
    }
}
#[test]
fn repeat_scan_uses_folders_and_preserves_ids() {
    let f = Fixture::new();
    let s = WorkspaceSession::create(&f.root(), "测试").unwrap();
    s.create_node(None, "汽车工程", Category).unwrap();
    let car = id(&s, "汽车工程");
    s.create_node(Some(&car), "智能底盘", Category).unwrap();
    let chassis = id(&s, "汽车工程/智能底盘");
    fs::write(s.root.join("根普通资料.txt"), "root ignored").unwrap();
    let a = s.scan().unwrap();
    let b = s.scan().unwrap();
    assert_eq!(
        serde_json::to_value(a.nodes).unwrap(),
        serde_json::to_value(b.nodes).unwrap()
    );
    fs::rename(
        s.root.join("汽车工程/智能底盘"),
        s.root.join("汽车工程/外部改名"),
    )
    .unwrap();
    assert_eq!(id(&s, "汽车工程/外部改名"), chassis);
    assert_eq!(s.get_node(&chassis).unwrap().parent_id, Some(car));
}
#[test]
fn rename_branch_preserves_identity_type_children_and_bytes() {
    let f = Fixture::new();
    let root = f.root();
    let s = WorkspaceSession::create(&root, "测试").unwrap();
    s.create_node(None, "汽车工程", Category).unwrap();
    let car = id(&s, "汽车工程");
    s.create_node(Some(&car), "智能底盘", Category).unwrap();
    let chassis = id(&s, "汽车工程/智能底盘");
    s.create_node(Some(&chassis), "线控转向", Topic).unwrap();
    let child = id(&s, "汽车工程/智能底盘/线控转向");
    let content = fs::read(s.root.join("汽车工程/智能底盘/content.json")).unwrap();
    s.rename_node(&chassis, "智能底盘技术").unwrap();
    assert_eq!(id(&s, "汽车工程/智能底盘技术"), chassis);
    assert_eq!(s.get_node(&chassis).unwrap().node.node_kind, Category);
    assert_eq!(s.get_node(&chassis).unwrap().parent_id, Some(car));
    assert_eq!(s.get_node(&child).unwrap().parent_id, Some(chassis.clone()));
    assert_eq!(
        content,
        fs::read(s.root.join("汽车工程/智能底盘技术/content.json")).unwrap()
    );
    drop(s);
    let reopened = WorkspaceSession::open(&root).unwrap();
    assert_eq!(id(&reopened, "汽车工程/智能底盘技术"), chassis);
    assert_eq!(id(&reopened, "汽车工程/智能底盘技术/线控转向"), child);
    let meta: serde_json::Value = serde_json::from_slice(
        &fs::read(reopened.root.join("汽车工程/智能底盘技术/.kg-node.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(meta["title"], "智能底盘技术");
}
#[test]
fn invalid_operations_do_not_overwrite_or_create_illegal_hierarchy() {
    let f = Fixture::new();
    let s = WorkspaceSession::create(&f.root(), "测试").unwrap();
    s.create_node(None, "主题", Topic).unwrap();
    let topic = id(&s, "主题");
    let original = fs::read(s.root.join("主题/.kg-node.json")).unwrap();
    assert_eq!(
        s.create_node(None, "主题", Category).unwrap_err().code,
        "NAME_EXISTS"
    );
    for name in ["非法?名", "CON.txt", "尾部.", "末尾 ", "", "../越界", ".kg"] {
        assert!(s.create_node(None, name, Topic).is_err(), "{name}");
    }
    assert_eq!(
        s.create_node(Some(&topic), "非法分类", Category)
            .unwrap_err()
            .code,
        "INVALID_HIERARCHY"
    );
    assert!(!s.root.join("主题/非法分类").exists());
    s.create_node(None, "占用名称", Topic).unwrap();
    assert_eq!(
        s.rename_node(&topic, "占用名称").unwrap_err().code,
        "NAME_EXISTS"
    );
    assert_eq!(
        original,
        fs::read(s.root.join("主题/.kg-node.json")).unwrap()
    );
}
#[test]
fn missing_malformed_and_duplicate_data_are_reported_without_repair() {
    let f = Fixture::new();
    assert!(WorkspaceSession::open(&f.0.join("不存在")).is_err());
    assert!(WorkspaceSession::open(&f.0).is_err());
    let broken = f.0.join("坏库");
    fs::create_dir(&broken).unwrap();
    fs::write(broken.join("workspace.json"), b"{broken").unwrap();
    assert_eq!(
        WorkspaceSession::open(&broken).unwrap_err().code,
        "FORMAT_INVALID"
    );
    assert_eq!(fs::read(broken.join("workspace.json")).unwrap(), b"{broken");
    let s = WorkspaceSession::create(&f.root(), "测试").unwrap();
    s.create_node(None, "节点", Topic).unwrap();
    let node = id(&s, "节点");
    let source = fs::read(s.root.join("节点/.kg-node.json")).unwrap();
    fs::create_dir(s.root.join("缺元数据")).unwrap();
    let snap = s.scan().unwrap();
    assert!(snap.issues.iter().any(|i| i.path.contains("缺元数据")));
    assert!(!s.root.join("缺元数据/.kg-node.json").exists());
    fs::remove_file(s.root.join("节点/content.json")).unwrap();
    assert!(s
        .scan()
        .unwrap()
        .issues
        .iter()
        .any(|i| i.path.ends_with("content.json")));
    assert!(!s.root.join("节点/content.json").exists());
    s.create_node(None, "副本", Topic).unwrap();
    fs::write(s.root.join("副本/.kg-node.json"), &source).unwrap();
    assert!(
        s.scan()
            .unwrap()
            .issues
            .iter()
            .filter(|i| i.code == "ID_DUPLICATE")
            .count()
            == 2
    );
    assert!(s.get_node(&node).is_err());
    assert_eq!(source, fs::read(s.root.join("节点/.kg-node.json")).unwrap());
}

#[test]
fn workspace_creation_rejects_managed_ancestors_before_writing() {
    let f = Fixture::new();
    let root = f.root();
    let s = WorkspaceSession::create(&root, "父知识库").unwrap();
    s.create_node(None, "分类", Category).unwrap();
    let category = id(&s, "分类");
    s.create_node(Some(&category), "主题", Topic).unwrap();
    let identity = fs::read(root.join("workspace.json")).unwrap();
    let journal = fs::read(root.join(".kg/operation-journal.json")).unwrap();
    let document = fs::read(root.join("分类/主题/content.json")).unwrap();

    for destination in [
        root.join("子知识库"),
        root.join(".kg/drafts/子知识库"),
        root.join("分类/子知识库"),
        root.join("分类/主题/子知识库"),
        root.join("分类/主题/../子知识库"),
        s.root.join(".kg/drafts/规范路径子知识库"),
    ] {
        assert_eq!(
            WorkspaceSession::create(&destination, "子知识库")
                .unwrap_err()
                .code,
            "WORKSPACE_NESTED",
            "{}",
            destination.display()
        );
        assert!(!destination.exists(), "{}", destination.display());
    }
    assert_eq!(fs::read(root.join("workspace.json")).unwrap(), identity);
    assert_eq!(
        fs::read(root.join(".kg/operation-journal.json")).unwrap(),
        journal
    );
    assert_eq!(
        fs::read(root.join("分类/主题/content.json")).unwrap(),
        document
    );

    let independent = f.0.join("测试知识库-独立");
    fs::create_dir(&independent).unwrap();
    let created = WorkspaceSession::create(&independent.join("子目录"), "独立库").unwrap();
    assert_ne!(
        created.scan().unwrap().workspace.workspace_id,
        s.scan().unwrap().workspace.workspace_id
    );
}

#[test]
fn workspace_creation_rejects_incomplete_ownership_and_invalid_parents() {
    let f = Fixture::new();
    let root = f.root();
    let s = WorkspaceSession::create(&root, "待修复知识库").unwrap();
    drop(s);
    fs::write(root.join("workspace.json"), b"{damaged").unwrap();
    let child = root.join("子目录");
    assert_eq!(
        WorkspaceSession::create(&child, "子库").unwrap_err().code,
        "WORKSPACE_NESTED"
    );
    assert_eq!(fs::read(root.join("workspace.json")).unwrap(), b"{damaged");
    fs::remove_file(root.join("workspace.json")).unwrap();
    assert_eq!(
        WorkspaceSession::create(&child, "子库").unwrap_err().code,
        "WORKSPACE_NESTED"
    );
    assert!(!child.exists());

    let missing = f.0.join("缺失父路径");
    assert_eq!(
        WorkspaceSession::create(&missing.join("子库"), "子库")
            .unwrap_err()
            .code,
        "NOT_FOUND_CONFIRMED"
    );
    assert!(!missing.exists());
    let file = f.0.join("资料.txt");
    fs::write(&file, b"untouched").unwrap();
    assert_eq!(
        WorkspaceSession::create(&file.join("子库"), "子库")
            .unwrap_err()
            .code,
        "VALIDATION_FAILED"
    );
    assert_eq!(fs::read(file).unwrap(), b"untouched");
}
