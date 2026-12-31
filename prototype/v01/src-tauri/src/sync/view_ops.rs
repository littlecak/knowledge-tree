use super::*;
use serde::Deserialize;
use serde_json::{json, Map};

const NODE_META: &str = ".kg-node.json";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TreeNodeViewPatch {
    #[serde(default)]
    pub collapsed: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MindmapNodeViewPatch {
    #[serde(default)]
    pub collapsed: Option<bool>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub position_mode: Option<PositionMode>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NodeViewUpdate {
    pub node_id: String,
    #[serde(default)]
    pub tree: Option<TreeNodeViewPatch>,
    #[serde(default)]
    pub mindmap: Option<MindmapNodeViewPatch>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NodeOrderItem {
    pub node_id: String,
    pub sort_order: f64,
}

struct PreparedNodeWrite {
    node_id: String,
    relative_path: String,
    meta_path: PathBuf,
    original: Vec<u8>,
    edited: Value,
    parsed: Node,
    changed: bool,
}

pub(super) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn validate_viewport(viewport: &Viewport, path: &Path) -> AppResult<()> {
    if !viewport.x.is_finite()
        || !viewport.y.is_finite()
        || !viewport.zoom.is_finite()
        || viewport.zoom <= 0.0
    {
        return Err(AppError::new(
            "VALIDATION_FAILED",
            "视口坐标必须为有限数值且缩放比例必须大于 0",
            Some(path),
        ));
    }
    Ok(())
}

fn viewport_to_value(viewport: &Viewport, existing_direction: Option<&Value>) -> AppResult<Value> {
    let mut map = Map::new();
    map.insert("x".into(), json!(viewport.x));
    map.insert("y".into(), json!(viewport.y));
    map.insert("zoom".into(), json!(viewport.zoom));
    if let Some(direction) = viewport.direction {
        map.insert(
            "direction".into(),
            serde_json::to_value(direction)
                .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), None))?,
        );
    } else if let Some(existing) = existing_direction.filter(|v| v.is_string()) {
        map.insert("direction".into(), existing.clone());
    }
    Ok(Value::Object(map))
}

impl SyncEngine {
    pub(super) fn authorize_view_write(&self, node_id: Option<&str>) -> AppResult<()> {
        self.authorize(node_id)?;
        if !self.fixture_mode && !self.operation_log()?.pending().is_empty() {
            return Err(AppError::new(
                "JOURNAL_UNCERTAIN",
                "有待核实操作，暂停视图与排序持久化写入",
                Some(&self.session.root),
            ));
        }
        if self.snapshot().phase != "Ready" {
            return Err(AppError::new(
                "PHASE_BLOCKED",
                "当前知识库处于受限或非就绪状态，禁止写入",
                Some(&self.session.root),
            ));
        }
        Ok(())
    }

    pub(crate) fn set_workspace_view(
        &mut self,
        default_layout: Option<LayoutMode>,
        view_state: Option<WorkspaceViewState>,
    ) -> AppResult<Snapshot> {
        self.authorize_view_write(None)?;
        let workspace_path = self.session.root.join("workspace.json");
        let has_view = view_state
            .as_ref()
            .is_some_and(|vs| vs.tree.is_some() || vs.mindmap.is_some());
        if default_layout.is_none() && !has_view {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "请提供要保存的默认布局或视口状态",
                Some(&workspace_path),
            ));
        }
        if let Some(vs) = &view_state {
            if let Some(tree) = &vs.tree {
                validate_viewport(tree, &workspace_path)?;
            }
            if let Some(mindmap) = &vs.mindmap {
                validate_viewport(mindmap, &workspace_path)?;
            }
        }
        if !self.fixture_mode && self.published.is_none() {
            self.publish_managed()?;
        }

        let (original, fp) = crate::document::read_version(&workspace_path)?;
        if !self.fixture_mode && self.hashes.get("workspace.json") != Some(&fp.sha256) {
            return Err(AppError::new(
                "MANAGED_EXTERNAL",
                "workspace.json 发生未授权变化；保留原件",
                Some(&workspace_path),
            ));
        }
        let mut edited: Value = serde_json::from_slice(&original)
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&workspace_path)))?;
        storage::validate(&edited, "Workspace", &workspace_path)?;

        if let Some(layout) = default_layout {
            edited["defaultLayout"] = serde_json::to_value(layout)
                .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), None))?;
        }
        if let Some(vs) = view_state {
            if edited.get("viewState").is_none() || edited["viewState"].is_null() {
                edited["viewState"] = json!({});
            }
            let view_obj = edited["viewState"].as_object_mut().ok_or_else(|| {
                AppError::new(
                    "FORMAT_INVALID",
                    "workspace.json 的 viewState 不是对象",
                    Some(&workspace_path),
                )
            })?;
            if let Some(tree) = &vs.tree {
                let existing_dir = view_obj
                    .get("tree")
                    .and_then(Value::as_object)
                    .and_then(|obj| obj.get("direction"));
                let value = viewport_to_value(tree, existing_dir)?;
                view_obj.insert("tree".into(), value);
            }
            if let Some(mindmap) = &vs.mindmap {
                let value = viewport_to_value(mindmap, None)?;
                view_obj.insert("mindmap".into(), value);
            }
        }

        storage::validate(&edited, "Workspace", &workspace_path)?;
        let parsed: Workspace = serde_json::from_value(edited.clone())
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&workspace_path)))?;
        let candidate_bytes = storage::encoded(&edited)?;
        if candidate_bytes == original {
            return Ok(self.snapshot());
        }

        node_ops::replace_json(&workspace_path, &original, &edited, Uuid::new_v4())?;
        let (_, new_fp) = crate::document::read_version(&workspace_path)?;
        self.hashes
            .insert("workspace.json".into(), new_fp.sha256.clone());
        self.snapshot.workspace = parsed;
        self.snapshot.epoch += 1;
        self.session.epoch = self.snapshot.epoch;
        if !self.fixture_mode {
            let (mut entries, paths) = self.managed_baseline();
            entries.insert("workspace.json".into(), new_fp.sha256);
            self.write_baseline(entries, paths, None)?;
        }
        Ok(self.snapshot())
    }

    pub(crate) fn set_node_view(&mut self, updates: Vec<NodeViewUpdate>) -> AppResult<Snapshot> {
        self.authorize_view_write(None)?;
        if updates.is_empty() {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "节点视图更新列表不能为空",
                Some(&self.session.root),
            ));
        }
        let mut seen = HashSet::new();
        for update in &updates {
            let key = update.node_id.to_lowercase();
            if !seen.insert(key) {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    "节点视图更新列表包含重复 NodeId",
                    Some(&self.session.root),
                ));
            }
            let has_tree = update
                .tree
                .as_ref()
                .is_some_and(|tree| tree.collapsed.is_some());
            let has_mindmap = update.mindmap.as_ref().is_some_and(|mm| {
                mm.collapsed.is_some()
                    || mm.x.is_some()
                    || mm.y.is_some()
                    || mm.position_mode.is_some()
            });
            if !has_tree && !has_mindmap {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    "每个节点视图更新至少需要一个有效字段",
                    Some(&self.session.root),
                ));
            }
        }
        if !self.fixture_mode && self.published.is_none() {
            self.publish_managed()?;
        }

        let stamp = now_iso();
        let mut prepared = Vec::with_capacity(updates.len());
        for update in updates {
            self.authorize_view_write(Some(&update.node_id))?;
            let dto = self.session.get_node(&update.node_id)?;
            let dir = self.session.node_path(&dto)?;
            let meta_path = dir.join(NODE_META);
            let (original, fp) = crate::document::read_version(&meta_path)?;
            let key = format!("{}/{NODE_META}", dto.node.node_id);
            if !self.fixture_mode && self.hashes.get(&key) != Some(&fp.sha256) {
                return Err(AppError::new(
                    "MANAGED_EXTERNAL",
                    "节点元数据发生未授权变化；保留原件",
                    Some(&meta_path),
                ));
            }
            let mut edited: Value = serde_json::from_slice(&original)
                .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?;
            storage::validate(&edited, "Node", &meta_path)?;
            let previous_view = edited["viewState"].clone();
            let view_obj = edited["viewState"].as_object_mut().ok_or_else(|| {
                AppError::new(
                    "FORMAT_INVALID",
                    "节点 viewState 格式无效",
                    Some(&meta_path),
                )
            })?;

            if let Some(tree) = update.tree {
                if let Some(collapsed) = tree.collapsed {
                    if !view_obj.contains_key("tree") || view_obj["tree"].is_null() {
                        view_obj.insert("tree".into(), json!({}));
                    }
                    let tree_obj = view_obj["tree"].as_object_mut().ok_or_else(|| {
                        AppError::new(
                            "FORMAT_INVALID",
                            "节点 viewState.tree 不是对象",
                            Some(&meta_path),
                        )
                    })?;
                    tree_obj.insert("collapsed".into(), json!(collapsed));
                }
            }

            if let Some(mindmap) = update.mindmap {
                if let Some(x) = mindmap.x {
                    if !x.is_finite() {
                        return Err(AppError::new(
                            "VALIDATION_FAILED",
                            "思维导图 x 坐标必须为有限数值",
                            Some(&meta_path),
                        ));
                    }
                }
                if let Some(y) = mindmap.y {
                    if !y.is_finite() {
                        return Err(AppError::new(
                            "VALIDATION_FAILED",
                            "思维导图 y 坐标必须为有限数值",
                            Some(&meta_path),
                        ));
                    }
                }
                if !view_obj.contains_key("mindmap") || view_obj["mindmap"].is_null() {
                    view_obj.insert("mindmap".into(), json!({}));
                }
                let mm_obj = view_obj["mindmap"].as_object_mut().ok_or_else(|| {
                    AppError::new(
                        "FORMAT_INVALID",
                        "节点 viewState.mindmap 不是对象",
                        Some(&meta_path),
                    )
                })?;
                if let Some(collapsed) = mindmap.collapsed {
                    mm_obj.insert("collapsed".into(), json!(collapsed));
                }
                match mindmap.position_mode {
                    Some(PositionMode::Auto) => {
                        mm_obj.insert("positionMode".into(), json!("auto"));
                        if let Some(x) = mindmap.x {
                            mm_obj.insert("x".into(), json!(x));
                        } else {
                            mm_obj.remove("x");
                        }
                        if let Some(y) = mindmap.y {
                            mm_obj.insert("y".into(), json!(y));
                        } else {
                            mm_obj.remove("y");
                        }
                    }
                    Some(PositionMode::Manual) => {
                        if let Some(x) = mindmap.x {
                            mm_obj.insert("x".into(), json!(x));
                        }
                        if let Some(y) = mindmap.y {
                            mm_obj.insert("y".into(), json!(y));
                        }
                        let valid_x = mm_obj
                            .get("x")
                            .and_then(Value::as_f64)
                            .is_some_and(f64::is_finite);
                        let valid_y = mm_obj
                            .get("y")
                            .and_then(Value::as_f64)
                            .is_some_and(f64::is_finite);
                        if !valid_x || !valid_y {
                            return Err(AppError::new(
                                "VALIDATION_FAILED",
                                "手动定位模式需要有效的 x、y 坐标",
                                Some(&meta_path),
                            ));
                        }
                        mm_obj.insert("positionMode".into(), json!("manual"));
                    }
                    None => {
                        if let Some(x) = mindmap.x {
                            mm_obj.insert("x".into(), json!(x));
                        }
                        if let Some(y) = mindmap.y {
                            mm_obj.insert("y".into(), json!(y));
                        }
                    }
                }
            }

            let changed = edited["viewState"] != previous_view;
            if changed {
                edited["updatedAt"] = json!(stamp);
            }
            storage::validate(&edited, "Node", &meta_path)?;
            let mut parsed: Node = serde_json::from_value(edited.clone())
                .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?;
            parsed.title = dto.node.title.clone();
            prepared.push(PreparedNodeWrite {
                node_id: dto.node.node_id,
                relative_path: dto.relative_path,
                meta_path,
                original,
                edited,
                parsed,
                changed,
            });
        }

        self.apply_prepared_node_writes(prepared)
    }

    pub(crate) fn set_node_order(
        &mut self,
        parent_id: Option<&str>,
        orders: Vec<NodeOrderItem>,
    ) -> AppResult<Snapshot> {
        self.authorize_view_write(None)?;
        if orders.is_empty() {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "同级排序列表不能为空",
                Some(&self.session.root),
            ));
        }
        let (expected_parent_id, expected_parent_dir) = if let Some(pid) = parent_id {
            self.authorize_view_write(Some(pid))?;
            let parent = self.session.get_node(pid)?;
            let dir = self.session.node_path(&parent)?;
            (Some(parent.node.node_id), dir)
        } else {
            (None, self.session.root.clone())
        };

        let mut seen = HashSet::new();
        for item in &orders {
            if !item.sort_order.is_finite() {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    "节点 sortOrder 必须为有限数值",
                    Some(&self.session.root),
                ));
            }
            if !seen.insert(item.node_id.to_lowercase()) {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    "同级排序列表包含重复 NodeId",
                    Some(&self.session.root),
                ));
            }
        }
        if !self.fixture_mode && self.published.is_none() {
            self.publish_managed()?;
        }

        let stamp = now_iso();
        let mut prepared = Vec::with_capacity(orders.len());
        for item in orders {
            self.authorize_view_write(Some(&item.node_id))?;
            let dto = self.session.get_node(&item.node_id)?;
            let dir = self.session.node_path(&dto)?;
            let same_logical_parent = match (&expected_parent_id, &dto.parent_id) {
                (None, None) => true,
                (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                _ => false,
            };
            let same_physical_parent = dir.parent() == Some(expected_parent_dir.as_path());
            if !same_logical_parent || !same_physical_parent {
                let mut error = AppError::new(
                    "VALIDATION_FAILED",
                    "只能调整同一父级下兄弟节点的排序，跨父移动请使用「移动到」",
                    Some(&dir),
                );
                error.details["reason"] = json!("CROSS_PARENT_FORBIDDEN");
                return Err(error);
            }

            let meta_path = dir.join(NODE_META);
            let (original, fp) = crate::document::read_version(&meta_path)?;
            let key = format!("{}/{NODE_META}", dto.node.node_id);
            if !self.fixture_mode && self.hashes.get(&key) != Some(&fp.sha256) {
                return Err(AppError::new(
                    "MANAGED_EXTERNAL",
                    "节点元数据发生未授权变化；保留原件",
                    Some(&meta_path),
                ));
            }
            let mut edited: Value = serde_json::from_slice(&original)
                .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?;
            storage::validate(&edited, "Node", &meta_path)?;
            let changed = edited["sortOrder"].as_f64() != Some(item.sort_order);
            if changed {
                edited["sortOrder"] = json!(item.sort_order);
                edited["updatedAt"] = json!(stamp);
            }
            storage::validate(&edited, "Node", &meta_path)?;
            let mut parsed: Node = serde_json::from_value(edited.clone())
                .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?;
            parsed.title = dto.node.title.clone();
            prepared.push(PreparedNodeWrite {
                node_id: dto.node.node_id,
                relative_path: dto.relative_path,
                meta_path,
                original,
                edited,
                parsed,
                changed,
            });
        }

        self.apply_prepared_node_writes(prepared)
    }

    fn apply_prepared_node_writes(&mut self, prepared: Vec<PreparedNodeWrite>) -> AppResult<Snapshot> {
        let mut applied = Vec::new();
        for item in prepared {
            if !item.changed {
                continue;
            }
            if let Err(error) =
                node_ops::replace_json(&item.meta_path, &item.original, &item.edited, Uuid::new_v4())
            {
                if !applied.is_empty() {
                    let _ = self.commit_node_metadata_updates(&applied);
                }
                return Err(error);
            }
            let (_, new_fp) = crate::document::read_version(&item.meta_path)?;
            applied.push((item.node_id, item.relative_path, item.parsed, new_fp.sha256));
        }
        if !applied.is_empty() {
            self.commit_node_metadata_updates(&applied)?;
        }
        Ok(self.snapshot())
    }

    pub(super) fn commit_node_metadata_updates(
        &mut self,
        applied: &[(String, String, Node, String)],
    ) -> AppResult<()> {
        for (node_id, relative_path, parsed, new_sha) in applied {
            self.hashes
                .insert(format!("{node_id}/{NODE_META}"), new_sha.clone());
            if let Some(dto) = self
                .snapshot
                .nodes
                .iter_mut()
                .find(|n| n.node.node_id.eq_ignore_ascii_case(node_id))
            {
                dto.node = parsed.clone();
                self.known.insert(relative_path.clone(), dto.clone());
            }
        }
        self.session.use_catalog(&self.snapshot.nodes);
        self.snapshot.epoch += 1;
        self.session.epoch = self.snapshot.epoch;
        if !self.fixture_mode {
            let (mut entries, paths) = self.managed_baseline();
            for (node_id, _, _, new_sha) in applied {
                entries.insert(format!("{node_id}/{NODE_META}"), new_sha.clone());
            }
            self.write_baseline(entries, paths, None)?;
        }
        let index_updates: Vec<(String, f64, String)> = applied
            .iter()
            .map(|(node_id, _, parsed, new_sha)| {
                (node_id.clone(), parsed.sort_order, new_sha.clone())
            })
            .collect();
        self.project_node_metadata_updates(&index_updates);
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> (Self, SyncEngine) {
            let root = std::env::temp_dir().join(format!("kg-d201-view-{}", Uuid::new_v4()));
            let session = WorkspaceSession::create(&root, "D2-01 测试库").unwrap();
            (Self { root }, SyncEngine::new(session).unwrap())
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn create_node(
        engine: &mut SyncEngine,
        parent: Option<&str>,
        name: &str,
        kind: NodeKind,
    ) -> String {
        let snapshot = engine
            .run_recorded(|session, prepare| {
                session.create_node_recorded(parent, name, kind, prepare)
            })
            .unwrap();
        let id = snapshot
            .nodes
            .iter()
            .find(|node| node.node.title == name)
            .unwrap()
            .node
            .node_id
            .clone();
        engine.full("test-create").unwrap();
        id
    }

    fn seed_rich_style_and_tags(root: &Path, relative: &str) {
        let path = root.join(relative).join(NODE_META);
        let mut raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        raw["tags"] = json!(["重要", "测试"]);
        raw["style"] = json!({
            "width": 260,
            "height": 115,
            "backgroundColor": "#DDEEFF",
            "textColor": "#163956",
            "borderColor": "#145A86",
            "fontSize": 16,
            "fontWeight": "bold",
            "shape": "rounded"
        });
        raw["styleInheritance"] = json!("none");
        raw["childStyleDefaults"] = json!({"backgroundColor": "#F0F8FF", "fontSize": 13});
        fs::write(&path, storage::encoded(&raw).unwrap()).unwrap();
    }

    #[test]
    fn workspace_set_view_persists_layouts_independently_and_reopens_cleanly() {
        let (fixture, mut writer) = Fixture::new();
        let initial_epoch = writer.snapshot().epoch;

        let after_tree = writer
            .set_workspace_view(
                Some(LayoutMode::Tree),
                Some(WorkspaceViewState {
                    tree: Some(Viewport {
                        x: 42.5,
                        y: -18.25,
                        zoom: 1.25,
                        direction: Some(LayoutDirection::LR),
                    }),
                    mindmap: None,
                }),
            )
            .unwrap();
        assert_eq!(after_tree.epoch, initial_epoch + 1);
        assert_eq!(after_tree.workspace.default_layout, "tree");
        let tree_vp = after_tree
            .workspace
            .view_state
            .as_ref()
            .unwrap()
            .tree
            .as_ref()
            .unwrap();
        assert_eq!(tree_vp.direction, Some(LayoutDirection::LR));
        assert_eq!(tree_vp.zoom, 1.25);

        // Updating mindmap must preserve existing tree viewport and direction.
        let after_mm = writer
            .set_workspace_view(
                Some(LayoutMode::Mindmap),
                Some(WorkspaceViewState {
                    tree: None,
                    mindmap: Some(Viewport {
                        x: -120.0,
                        y: 80.0,
                        zoom: 0.85,
                        direction: None,
                    }),
                }),
            )
            .unwrap();
        assert_eq!(after_mm.workspace.default_layout, "mindmap");
        let vs = after_mm.workspace.view_state.as_ref().unwrap();
        assert_eq!(vs.tree.as_ref().unwrap().direction, Some(LayoutDirection::LR));
        assert_eq!(vs.tree.as_ref().unwrap().x, 42.5);
        assert_eq!(vs.mindmap.as_ref().unwrap().x, -120.0);
        assert_eq!(vs.mindmap.as_ref().unwrap().zoom, 0.85);

        // Updating tree pan without direction keeps previous direction=LR.
        let after_pan = writer
            .set_workspace_view(
                None,
                Some(WorkspaceViewState {
                    tree: Some(Viewport {
                        x: 99.0,
                        y: 12.0,
                        zoom: 1.1,
                        direction: None,
                    }),
                    mindmap: None,
                }),
            )
            .unwrap();
        assert_eq!(
            after_pan
                .workspace
                .view_state
                .as_ref()
                .unwrap()
                .tree
                .as_ref()
                .unwrap()
                .direction,
            Some(LayoutDirection::LR)
        );

        // Invalid viewport zoom <= 0 or NaN rejected without changing disk.
        let disk_before = fs::read(fixture.root.join("workspace.json")).unwrap();
        assert_eq!(
            writer
                .set_workspace_view(
                    None,
                    Some(WorkspaceViewState {
                        tree: Some(Viewport {
                            x: 0.0,
                            y: 0.0,
                            zoom: 0.0,
                            direction: None,
                        }),
                        mindmap: None,
                    }),
                )
                .unwrap_err()
                .code,
            "VALIDATION_FAILED"
        );
        assert_eq!(
            writer
                .set_workspace_view(
                    None,
                    Some(WorkspaceViewState {
                        tree: None,
                        mindmap: Some(Viewport {
                            x: f64::NAN,
                            y: 0.0,
                            zoom: 1.0,
                            direction: None,
                        }),
                    }),
                )
                .unwrap_err()
                .code,
            "VALIDATION_FAILED"
        );
        assert_eq!(
            fs::read(fixture.root.join("workspace.json")).unwrap(),
            disk_before
        );

        // Close and reopen: A13 ledger accepts the updated workspace.json and restores all view fields.
        drop(writer);
        let reopened = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        let snap = reopened.snapshot();
        assert_eq!(snap.phase, "Ready");
        assert!(snap.issues.is_empty());
        assert_eq!(snap.workspace.default_layout, "mindmap");
        let restored = snap.workspace.view_state.unwrap();
        assert_eq!(restored.tree.as_ref().unwrap().direction, Some(LayoutDirection::LR));
        assert_eq!(restored.tree.as_ref().unwrap().x, 99.0);
        assert_eq!(restored.mindmap.as_ref().unwrap().x, -120.0);
    }

    #[test]
    fn node_set_view_and_order_preserve_style_tags_and_enforce_same_parent() {
        let (fixture, mut writer) = Fixture::new();
        let cat_a = create_node(&mut writer, None, "分类A", NodeKind::Category);
        let cat_b = create_node(&mut writer, None, "分类B", NodeKind::Category);
        let child_1 = create_node(&mut writer, Some(&cat_a), "子项一", NodeKind::Topic);
        let child_2 = create_node(&mut writer, Some(&cat_a), "子项二", NodeKind::Topic);
        let child_b = create_node(&mut writer, Some(&cat_b), "异父子项", NodeKind::Topic);
        drop(writer);

        // Seed rich style/inheritance/childStyleDefaults/tags before reopening (clean fresh ledger).
        fs::remove_file(fixture.root.join(managed::RELATIVE_PATH)).unwrap();
        seed_rich_style_and_tags(&fixture.root, "分类A");
        seed_rich_style_and_tags(&fixture.root, "分类A/子项一");
        let mut writer = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        assert_eq!(writer.snapshot().phase, "Ready");

        let before_meta: Value = serde_json::from_slice(
            &fs::read(fixture.root.join("分类A/子项一/.kg-node.json")).unwrap(),
        )
        .unwrap();

        // Batch node_set_view: collapse tree on cat_a + manual mindmap position on child_1.
        let updated = writer
            .set_node_view(vec![
                NodeViewUpdate {
                    node_id: cat_a.clone(),
                    tree: Some(TreeNodeViewPatch {
                        collapsed: Some(true),
                    }),
                    mindmap: None,
                },
                NodeViewUpdate {
                    node_id: child_1.clone(),
                    tree: None,
                    mindmap: Some(MindmapNodeViewPatch {
                        collapsed: None,
                        x: Some(340.5),
                        y: Some(-88.25),
                        position_mode: Some(PositionMode::Manual),
                    }),
                },
            ])
            .unwrap();
        let a_dto = updated.nodes.iter().find(|n| n.node.node_id == cat_a).unwrap();
        assert_eq!(a_dto.node.view_state.tree.as_ref().unwrap().collapsed, Some(true));
        assert_eq!(
            a_dto.node.view_state.mindmap.as_ref().unwrap().collapsed,
            Some(false)
        );
        let c1_dto = updated.nodes.iter().find(|n| n.node.node_id == child_1).unwrap();
        let c1_mm = c1_dto.node.view_state.mindmap.as_ref().unwrap();
        assert_eq!(c1_mm.x, Some(340.5));
        assert_eq!(c1_mm.y, Some(-88.25));
        assert_eq!(c1_mm.position_mode, Some(PositionMode::Manual));

        // Reset mindmap positionMode back to auto: clears x/y while keeping collapsed.
        let reset = writer
            .set_node_view(vec![NodeViewUpdate {
                node_id: child_1.clone(),
                tree: None,
                mindmap: Some(MindmapNodeViewPatch {
                    collapsed: None,
                    x: None,
                    y: None,
                    position_mode: Some(PositionMode::Auto),
                }),
            }])
            .unwrap();
        let c1_reset_mm = reset
            .nodes
            .iter()
            .find(|n| n.node.node_id == child_1)
            .unwrap()
            .node
            .view_state
            .mindmap
            .as_ref()
            .unwrap();
        assert_eq!(c1_reset_mm.position_mode, Some(PositionMode::Auto));
        assert_eq!(c1_reset_mm.x, None);
        assert_eq!(c1_reset_mm.y, None);
        assert_eq!(c1_reset_mm.collapsed, Some(false));

        // Manual mode without coordinates fails validation with zero changes.
        assert_eq!(
            writer
                .set_node_view(vec![NodeViewUpdate {
                    node_id: child_1.clone(),
                    tree: None,
                    mindmap: Some(MindmapNodeViewPatch {
                        collapsed: None,
                        x: None,
                        y: None,
                        position_mode: Some(PositionMode::Manual),
                    }),
                }])
                .unwrap_err()
                .code,
            "VALIDATION_FAILED"
        );

        // Cross-parent order rejected BEFORE modifying any file.
        let c1_bytes_before = fs::read(fixture.root.join("分类A/子项一/.kg-node.json")).unwrap();
        let err = writer
            .set_node_order(
                Some(&cat_a),
                vec![
                    NodeOrderItem {
                        node_id: child_1.clone(),
                        sort_order: 200.0,
                    },
                    NodeOrderItem {
                        node_id: child_b.clone(),
                        sort_order: 100.0,
                    },
                ],
            )
            .unwrap_err();
        assert_eq!(err.code, "VALIDATION_FAILED");
        assert_eq!(err.details["reason"], "CROSS_PARENT_FORBIDDEN");
        assert_eq!(
            fs::read(fixture.root.join("分类A/子项一/.kg-node.json")).unwrap(),
            c1_bytes_before
        );

        // Duplicate node ID in orders rejected.
        assert_eq!(
            writer
                .set_node_order(
                    Some(&cat_a),
                    vec![
                        NodeOrderItem {
                            node_id: child_1.clone(),
                            sort_order: 100.0,
                        },
                        NodeOrderItem {
                            node_id: child_1.clone(),
                            sort_order: 200.0,
                        },
                    ],
                )
                .unwrap_err()
                .code,
            "VALIDATION_FAILED"
        );

        // Valid same-parent reorder succeeds and preserves style/tags/inheritance/folder path.
        let reordered = writer
            .set_node_order(
                Some(&cat_a),
                vec![
                    NodeOrderItem {
                        node_id: child_2.clone(),
                        sort_order: 100.0,
                    },
                    NodeOrderItem {
                        node_id: child_1.clone(),
                        sort_order: 200.0,
                    },
                ],
            )
            .unwrap();
        assert_eq!(
            reordered
                .nodes
                .iter()
                .find(|n| n.node.node_id == child_2)
                .unwrap()
                .node
                .sort_order,
            100.0
        );
        assert_eq!(
            reordered
                .nodes
                .iter()
                .find(|n| n.node.node_id == child_1)
                .unwrap()
                .node
                .sort_order,
            200.0
        );

        let after_meta: Value = serde_json::from_slice(
            &fs::read(fixture.root.join("分类A/子项一/.kg-node.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(after_meta["nodeId"], before_meta["nodeId"]);
        assert_eq!(after_meta["nodeKind"], before_meta["nodeKind"]);
        assert_eq!(after_meta["tags"], before_meta["tags"]);
        assert_eq!(after_meta["style"], before_meta["style"]);
        assert_eq!(after_meta["styleInheritance"], before_meta["styleInheritance"]);
        assert_eq!(
            after_meta["childStyleDefaults"],
            before_meta["childStyleDefaults"]
        );
        assert_eq!(after_meta["sortOrder"], json!(200.0));
        assert!(fixture.root.join("分类A/子项一").is_dir());
        assert!(fixture.root.join("分类A/子项二").is_dir());

        // Root siblings reorder also works.
        let root_reordered = writer
            .set_node_order(
                None,
                vec![
                    NodeOrderItem {
                        node_id: cat_b.clone(),
                        sort_order: 100.0,
                    },
                    NodeOrderItem {
                        node_id: cat_a.clone(),
                        sort_order: 200.0,
                    },
                ],
            )
            .unwrap();
        assert_eq!(
            root_reordered
                .nodes
                .iter()
                .find(|n| n.node.node_id == cat_b)
                .unwrap()
                .node
                .sort_order,
            100.0
        );

        // Close and reopen cleanly verifies A13 fingerprints match updated files.
        drop(writer);
        let reopened = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        assert_eq!(reopened.snapshot().phase, "Ready");
        assert!(reopened.snapshot().issues.is_empty());
        assert_eq!(
            reopened
                .snapshot()
                .nodes
                .iter()
                .find(|n| n.node.node_id == child_1)
                .unwrap()
                .node
                .sort_order,
            200.0
        );
    }

    #[test]
    fn reader_and_managed_anomaly_reject_all_three_view_and_order_writes() {
        let (fixture, mut writer) = Fixture::new();
        let cat = create_node(&mut writer, None, "领域", NodeKind::Category);
        let topic = create_node(&mut writer, Some(&cat), "主题", NodeKind::Topic);

        let ws_before = fs::read(fixture.root.join("workspace.json")).unwrap();
        let node_before = fs::read(fixture.root.join("领域/主题/.kg-node.json")).unwrap();

        let mut reader = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        assert_eq!(
            reader
                .set_workspace_view(Some(LayoutMode::Mindmap), None)
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(
            reader
                .set_node_view(vec![NodeViewUpdate {
                    node_id: cat.clone(),
                    tree: Some(TreeNodeViewPatch {
                        collapsed: Some(true),
                    }),
                    mindmap: None,
                }])
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(
            reader
                .set_node_order(
                    Some(&cat),
                    vec![NodeOrderItem {
                        node_id: topic.clone(),
                        sort_order: 10.0,
                    }],
                )
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(fs::read(fixture.root.join("workspace.json")).unwrap(), ws_before);
        assert_eq!(
            fs::read(fixture.root.join("领域/主题/.kg-node.json")).unwrap(),
            node_before
        );
        drop(reader);

        // Tamper with a node's .kg-node.json externally: A13 blocks both node_set_view and node_set_order.
        let tampered_path = fixture.root.join("领域/主题/.kg-node.json");
        let mut raw: Value = serde_json::from_slice(&node_before).unwrap();
        raw["tags"] = json!(["未授权外改"]);
        let tampered_bytes = storage::encoded(&raw).unwrap();
        fs::write(&tampered_path, &tampered_bytes).unwrap();
        assert_eq!(
            writer
                .set_node_view(vec![NodeViewUpdate {
                    node_id: topic.clone(),
                    tree: Some(TreeNodeViewPatch {
                        collapsed: Some(true),
                    }),
                    mindmap: None,
                }])
                .unwrap_err()
                .code,
            "MANAGED_EXTERNAL"
        );
        assert_eq!(
            writer
                .set_node_order(
                    Some(&cat),
                    vec![NodeOrderItem {
                        node_id: topic.clone(),
                        sort_order: 50.0,
                    }],
                )
                .unwrap_err()
                .code,
            "MANAGED_EXTERNAL"
        );
        // Preserves tampered original bytes without overwriting!
        assert_eq!(fs::read(&tampered_path).unwrap(), tampered_bytes);

        // Restore node metadata, tamper workspace.json externally: blocks workspace_set_view too.
        fs::write(&tampered_path, &node_before).unwrap();
        let ws_path = fixture.root.join("workspace.json");
        let mut ws_raw: Value = serde_json::from_slice(&ws_before).unwrap();
        ws_raw["workspaceName"] = json!("未授权外部库名");
        let ws_tampered = storage::encoded(&ws_raw).unwrap();
        fs::write(&ws_path, &ws_tampered).unwrap();
        assert_eq!(
            writer
                .set_workspace_view(Some(LayoutMode::Mindmap), None)
                .unwrap_err()
                .code,
            "MANAGED_EXTERNAL"
        );
        assert_eq!(fs::read(&ws_path).unwrap(), ws_tampered);
    }

    #[test]
    fn pending_journal_blocks_view_writes_and_reader_cleanly_observes_committed_updates() {
        let (fixture, mut writer) = Fixture::new();
        let cat = create_node(&mut writer, None, "大类", NodeKind::Category);
        let t1 = create_node(&mut writer, Some(&cat), "条目一", NodeKind::Topic);
        let t2 = create_node(&mut writer, Some(&cat), "条目二", NodeKind::Topic);
        let mut reader = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();

        // Writer commits workspace view, node view, and sibling sortOrder.
        writer
            .set_workspace_view(
                Some(LayoutMode::Mindmap),
                Some(WorkspaceViewState {
                    tree: Some(Viewport {
                        x: 15.0,
                        y: 25.0,
                        zoom: 1.2,
                        direction: Some(LayoutDirection::LR),
                    }),
                    mindmap: Some(Viewport {
                        x: -60.0,
                        y: 40.0,
                        zoom: 0.9,
                        direction: None,
                    }),
                }),
            )
            .unwrap();
        writer
            .set_node_view(vec![
                NodeViewUpdate {
                    node_id: cat.clone(),
                    tree: Some(TreeNodeViewPatch {
                        collapsed: Some(true),
                    }),
                    mindmap: Some(MindmapNodeViewPatch {
                        collapsed: Some(false),
                        x: Some(280.0),
                        y: Some(-90.0),
                        position_mode: Some(PositionMode::Manual),
                    }),
                },
            ])
            .unwrap();
        writer
            .set_node_order(
                Some(&cat),
                vec![
                    NodeOrderItem {
                        node_id: t2.clone(),
                        sort_order: 100.0,
                    },
                    NodeOrderItem {
                        node_id: t1.clone(),
                        sort_order: 200.0,
                    },
                ],
            )
            .unwrap();

        // Reader observes all committed changes cleanly with zero alarms and zero writes.
        reader.full("observe-d2-01").unwrap();
        let reader_snap = reader.snapshot();
        assert_eq!(reader_snap.phase, "Ready");
        assert!(reader_snap.issues.is_empty(), "{:?}", reader_snap.issues);
        assert_eq!(reader_snap.workspace.default_layout, "mindmap");
        assert_eq!(
            reader_snap
                .workspace
                .view_state
                .as_ref()
                .unwrap()
                .tree
                .as_ref()
                .unwrap()
                .direction,
            Some(LayoutDirection::LR)
        );
        let observed_cat = reader_snap
            .nodes
            .iter()
            .find(|n| n.node.node_id == cat)
            .unwrap();
        assert_eq!(
            observed_cat.node.view_state.tree.as_ref().unwrap().collapsed,
            Some(true)
        );
        assert_eq!(
            observed_cat
                .node
                .view_state
                .mindmap
                .as_ref()
                .unwrap()
                .position_mode,
            Some(PositionMode::Manual)
        );
        assert_eq!(
            reader_snap
                .nodes
                .iter()
                .find(|n| n.node.node_id == t2)
                .unwrap()
                .node
                .sort_order,
            100.0
        );
        assert_eq!(
            serde_json::to_value(crate::index::status(&writer.session).unwrap()).unwrap()
                ["nodeCount"],
            json!(3)
        );
        drop(reader);

        // Simulate a pending operation in operation-journal.json: all 3 view/order writes must be blocked.
        let pending_op = Operation::new(
            writer.session.workspace_id,
            journal::Kind::NodeCreate,
            Uuid::new_v4(),
            "未完成节点".into(),
            vec![Check::absent("未完成节点".into())],
            vec![Check::directory("未完成节点".into())],
        );
        writer
            .journal
            .as_mut()
            .unwrap()
            .begin(&fixture.root, pending_op)
            .unwrap();
        assert_eq!(
            writer
                .set_workspace_view(Some(LayoutMode::Tree), None)
                .unwrap_err()
                .code,
            "JOURNAL_UNCERTAIN"
        );
        assert_eq!(
            writer
                .set_node_view(vec![NodeViewUpdate {
                    node_id: cat.clone(),
                    tree: Some(TreeNodeViewPatch {
                        collapsed: Some(false),
                    }),
                    mindmap: None,
                }])
                .unwrap_err()
                .code,
            "JOURNAL_UNCERTAIN"
        );
        assert_eq!(
            writer
                .set_node_order(
                    Some(&cat),
                    vec![NodeOrderItem {
                        node_id: t1,
                        sort_order: 50.0,
                    }],
                )
                .unwrap_err()
                .code,
            "JOURNAL_UNCERTAIN"
        );
    }

    #[test]
    fn incremental_index_metadata_patch_updates_rows_and_falls_back_when_missing() {
        let (fixture, mut writer) = Fixture::new();
        let cat = create_node(&mut writer, None, "增量目录", NodeKind::Category);
        let t1 = create_node(&mut writer, Some(&cat), "主题甲", NodeKind::Topic);
        let t2 = create_node(&mut writer, Some(&cat), "主题乙", NodeKind::Topic);
        writer.refresh_index(true).unwrap();

        let status_before =
            serde_json::to_value(crate::index::status(&writer.session).unwrap()).unwrap();
        assert_eq!(status_before["nodeCount"], json!(3));

        // Update order and view state via incremental SQLite patch path.
        writer
            .set_node_order(
                Some(&cat),
                vec![
                    NodeOrderItem {
                        node_id: t2.clone(),
                        sort_order: 10.0,
                    },
                    NodeOrderItem {
                        node_id: t1.clone(),
                        sort_order: 20.0,
                    },
                ],
            )
            .unwrap();
        writer
            .set_node_view(vec![NodeViewUpdate {
                node_id: cat.clone(),
                tree: Some(TreeNodeViewPatch {
                    collapsed: Some(true),
                }),
                mindmap: None,
            }])
            .unwrap();
        assert!(writer.snapshot().issues.is_empty());
        let status_after =
            serde_json::to_value(crate::index::status(&writer.session).unwrap()).unwrap();
        assert_eq!(status_after["nodeCount"], json!(3));

        // If index.sqlite is removed, incremental path safely falls back to full rebuild.
        fs::remove_file(fixture.root.join(crate::index::PATH)).unwrap();
        writer
            .set_node_view(vec![NodeViewUpdate {
                node_id: cat,
                tree: Some(TreeNodeViewPatch {
                    collapsed: Some(false),
                }),
                mindmap: None,
            }])
            .unwrap();
        assert!(writer.snapshot().issues.is_empty());
        assert_eq!(
            serde_json::to_value(crate::index::status(&writer.session).unwrap()).unwrap()
                ["nodeCount"],
            json!(3)
        );
    }
}
