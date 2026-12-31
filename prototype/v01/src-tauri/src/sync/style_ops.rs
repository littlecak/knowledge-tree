use super::*;
use serde_json::{json, Map};

const NODE_META: &str = ".kg-node.json";
const DIMENSION_KEYS: &[&str] = &["width", "height"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StyleApplyItemResult {
    pub node_id: String,
    pub ok: bool,
    pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<AppError>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StyleApplyResult {
    pub snapshot: Snapshot,
    pub results: Vec<StyleApplyItemResult>,
    pub succeeded: usize,
    pub failed: usize,
}

fn is_valid_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}

fn validate_style_object<'a>(
    value: &'a Value,
    path: &Path,
    allow_null: bool,
) -> AppResult<&'a Map<String, Value>> {
    let map = value.as_object().ok_or_else(|| {
        AppError::new("VALIDATION_FAILED", "样式配置必须是 JSON 对象", Some(path))
    })?;
    for (key, val) in map {
        if val.is_null() {
            if allow_null {
                continue;
            }
            return Err(AppError::new(
                "VALIDATION_FAILED",
                format!("样式字段 {key} 不能为空"),
                Some(path),
            ));
        }
        let valid = match key.as_str() {
            "width" | "height" => {
                val.as_str() == Some("auto")
                    || val.as_f64().is_some_and(|n| n.is_finite() && n > 0.0)
            }
            "backgroundColor" | "textColor" | "borderColor" | "edgeColor" => {
                val.as_str().is_some_and(is_valid_hex_color)
            }
            "borderWidth" => val.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0),
            "fontSize" => val.as_f64().is_some_and(|n| n.is_finite() && n > 0.0),
            "fontWeight" => matches!(val.as_str(), Some("normal" | "bold")),
            "shape" => matches!(val.as_str(), Some("rectangle" | "rounded" | "circle")),
            "edgeStyle" => matches!(val.as_str(), Some("straight" | "curve" | "step")),
            _ => {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    format!("不支持的样式字段：{key}"),
                    Some(path),
                ));
            }
        };
        if !valid {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                format!("样式字段 {key} 取值不合法"),
                Some(path),
            ));
        }
    }
    Ok(map)
}

fn parse_style_inheritance(value: &Value, path: &Path) -> AppResult<StyleInheritance> {
    match value.as_str() {
        Some("parent") => Ok(StyleInheritance::Parent),
        Some("none") => Ok(StyleInheritance::None),
        _ => Err(AppError::new(
            "VALIDATION_FAILED",
            "styleInheritance 必须为 \"parent\" 或 \"none\"",
            Some(path),
        )),
    }
}

fn apply_style_map(target: &mut Map<String, Value>, patch: &Map<String, Value>) {
    for (key, value) in patch {
        if value.is_null() {
            target.remove(key);
        } else {
            target.insert(key.clone(), value.clone());
        }
    }
}

impl SyncEngine {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn set_node_style(
        &mut self,
        node_id: &str,
        style: Option<Value>,
        reset_style: Option<bool>,
        style_inheritance: Option<Value>,
        child_style_defaults: Option<Value>,
        clear_child_style_defaults: Option<bool>,
    ) -> AppResult<Snapshot> {
        self.authorize_view_write(None)?;
        let root = &self.session.root;
        let reset = reset_style.unwrap_or(false);
        let clear_child = clear_child_style_defaults.unwrap_or(false);

        let style_patch = match &style {
            Some(val) => Some(validate_style_object(val, root, true)?),
            None => None,
        };
        let parsed_inheritance = match &style_inheritance {
            Some(val) => Some(parse_style_inheritance(val, root)?),
            None => None,
        };
        let child_patch = match &child_style_defaults {
            Some(val) => Some(validate_style_object(val, root, true)?),
            None => None,
        };

        let has_work = reset
            || clear_child
            || parsed_inheritance.is_some()
            || style_patch.is_some_and(|m| !m.is_empty())
            || child_patch.is_some_and(|m| !m.is_empty());
        if !has_work {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "请提供至少一项样式、继承或父节点默认样式更新",
                Some(root),
            ));
        }

        if !self.fixture_mode && self.published.is_none() {
            self.publish_managed()?;
        }

        self.authorize_view_write(Some(node_id))?;
        let dto = self.session.get_node(node_id)?;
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

        let prev_style = edited.get("style").cloned();
        let prev_inheritance = edited.get("styleInheritance").cloned();
        let prev_child_defaults = edited.get("childStyleDefaults").cloned();

        let edited_obj = edited.as_object_mut().ok_or_else(|| {
            AppError::new("FORMAT_INVALID", "节点元数据不是对象", Some(&meta_path))
        })?;

        if reset {
            edited_obj.insert("style".into(), json!({}));
        }
        if let Some(patch) = style_patch {
            if !edited_obj.contains_key("style") || edited_obj["style"].is_null() {
                edited_obj.insert("style".into(), json!({}));
            }
            let style_obj = edited_obj["style"].as_object_mut().ok_or_else(|| {
                AppError::new("FORMAT_INVALID", "节点 style 不是对象", Some(&meta_path))
            })?;
            apply_style_map(style_obj, patch);
        }

        if let Some(inheritance) = parsed_inheritance {
            edited_obj.insert(
                "styleInheritance".into(),
                serde_json::to_value(inheritance)
                    .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?,
            );
        }

        if clear_child {
            edited_obj.remove("childStyleDefaults");
        }
        if let Some(patch) = child_patch {
            if !edited_obj.contains_key("childStyleDefaults")
                || edited_obj["childStyleDefaults"].is_null()
            {
                edited_obj.insert("childStyleDefaults".into(), json!({}));
            }
            let child_obj = edited_obj["childStyleDefaults"]
                .as_object_mut()
                .ok_or_else(|| {
                    AppError::new(
                        "FORMAT_INVALID",
                        "节点 childStyleDefaults 不是对象",
                        Some(&meta_path),
                    )
                })?;
            apply_style_map(child_obj, patch);
            if child_obj.is_empty() {
                edited_obj.remove("childStyleDefaults");
            }
        }

        let changed = edited_obj.get("style") != prev_style.as_ref()
            || edited_obj.get("styleInheritance") != prev_inheritance.as_ref()
            || edited_obj.get("childStyleDefaults") != prev_child_defaults.as_ref();

        if changed {
            edited_obj.insert("updatedAt".into(), json!(view_ops::now_iso()));
        }

        storage::validate(&edited, "Node", &meta_path)?;
        let mut parsed: Node = serde_json::from_value(edited.clone())
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?;
        parsed.title = dto.node.title.clone();

        if changed {
            node_ops::replace_json(&meta_path, &original, &edited, Uuid::new_v4())?;
            let (_, new_fp) = crate::document::read_version(&meta_path)?;
            self.commit_node_metadata_updates(&[(
                dto.node.node_id,
                dto.relative_path,
                parsed,
                new_fp.sha256,
            )])?;
        }

        Ok(self.snapshot())
    }

    pub(crate) fn apply_node_styles(
        &mut self,
        node_ids: Vec<String>,
        style: Value,
        include_dimensions: Option<bool>,
        replace_existing: Option<bool>,
    ) -> AppResult<StyleApplyResult> {
        self.authorize_view_write(None)?;
        let root = &self.session.root;
        if node_ids.is_empty() {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "批量应用样式必须明确选择至少一个目标节点",
                Some(root),
            ));
        }

        let mut seen = HashSet::new();
        for id in &node_ids {
            let trimmed = id.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_lowercase()) {
                return Err(AppError::new(
                    "VALIDATION_FAILED",
                    "批量应用样式目标列表包含空值或重复 NodeId",
                    Some(root),
                ));
            }
        }

        let raw_patch = validate_style_object(&style, root, true)?;
        let include_dims = include_dimensions.unwrap_or(false);
        let replace = replace_existing.unwrap_or(false);
        let mut effective_patch = Map::new();
        for (key, value) in raw_patch {
            if !include_dims && DIMENSION_KEYS.contains(&key.as_str()) {
                continue;
            }
            effective_patch.insert(key.clone(), value.clone());
        }
        if effective_patch.is_empty() && !replace {
            return Err(AppError::new(
                "VALIDATION_FAILED",
                "请提供至少一项要批量应用的有效样式属性",
                Some(root),
            ));
        }

        if !self.fixture_mode && self.published.is_none() {
            self.publish_managed()?;
        }

        let stamp = view_ops::now_iso();
        let mut results = Vec::with_capacity(node_ids.len());
        let mut applied = Vec::new();
        let mut succeeded = 0usize;
        let mut failed = 0usize;

        for node_id in node_ids {
            match self.apply_style_to_single_node(
                &node_id,
                &effective_patch,
                include_dims,
                replace,
                &stamp,
            ) {
                Ok(Some(update)) => {
                    applied.push(update);
                    succeeded += 1;
                    results.push(StyleApplyItemResult {
                        node_id,
                        ok: true,
                        changed: true,
                        error: None,
                    });
                }
                Ok(None) => {
                    succeeded += 1;
                    results.push(StyleApplyItemResult {
                        node_id,
                        ok: true,
                        changed: false,
                        error: None,
                    });
                }
                Err(error) => {
                    failed += 1;
                    results.push(StyleApplyItemResult {
                        node_id,
                        ok: false,
                        changed: false,
                        error: Some(error),
                    });
                }
            }
        }

        if !applied.is_empty() {
            self.commit_node_metadata_updates(&applied)?;
        }

        Ok(StyleApplyResult {
            snapshot: self.snapshot(),
            results,
            succeeded,
            failed,
        })
    }

    fn apply_style_to_single_node(
        &self,
        node_id: &str,
        effective_patch: &Map<String, Value>,
        include_dims: bool,
        replace: bool,
        stamp: &str,
    ) -> AppResult<Option<(String, String, Node, String)>> {
        self.authorize_view_write(Some(node_id))?;
        let dto = self.session.get_node(node_id)?;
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

        let prev_style = edited["style"].clone();
        let edited_obj = edited.as_object_mut().ok_or_else(|| {
            AppError::new("FORMAT_INVALID", "节点元数据不是对象", Some(&meta_path))
        })?;
        let style_obj = edited_obj["style"].as_object_mut().ok_or_else(|| {
            AppError::new("FORMAT_INVALID", "节点 style 不是对象", Some(&meta_path))
        })?;

        if replace {
            let preserved_width = (!include_dims)
                .then(|| style_obj.get("width").cloned())
                .flatten();
            let preserved_height = (!include_dims)
                .then(|| style_obj.get("height").cloned())
                .flatten();
            style_obj.clear();
            if let Some(w) = preserved_width {
                style_obj.insert("width".into(), w);
            }
            if let Some(h) = preserved_height {
                style_obj.insert("height".into(), h);
            }
        }
        apply_style_map(style_obj, effective_patch);

        let changed = edited_obj["style"] != prev_style;
        if !changed {
            return Ok(None);
        }

        edited_obj.insert("updatedAt".into(), json!(stamp));
        storage::validate(&edited, "Node", &meta_path)?;
        let mut parsed: Node = serde_json::from_value(edited.clone())
            .map_err(|e| AppError::new("FORMAT_INVALID", e.to_string(), Some(&meta_path)))?;
        parsed.title = dto.node.title.clone();

        node_ops::replace_json(&meta_path, &original, &edited, Uuid::new_v4())?;
        let (_, new_fp) = crate::document::read_version(&meta_path)?;
        Ok(Some((
            dto.node.node_id,
            dto.relative_path,
            parsed,
            new_fp.sha256,
        )))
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
            let root = std::env::temp_dir().join(format!("kg-d202-style-{}", Uuid::new_v4()));
            let session = WorkspaceSession::create(&root, "D2-02 样式测试库").unwrap();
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

    #[test]
    fn node_set_style_persists_all_11_fields_inheritance_child_defaults_and_reset() {
        let (fixture, mut writer) = Fixture::new();
        let parent = create_node(&mut writer, None, "父领域", NodeKind::Category);
        let child = create_node(&mut writer, Some(&parent), "子主题", NodeKind::Topic);

        // Seed viewState + sortOrder on child to prove style writes never clobber them.
        writer
            .set_node_view(vec![view_ops::NodeViewUpdate {
                node_id: child.clone(),
                tree: Some(view_ops::TreeNodeViewPatch {
                    collapsed: Some(true),
                }),
                mindmap: Some(view_ops::MindmapNodeViewPatch {
                    collapsed: Some(false),
                    x: Some(412.5),
                    y: Some(-96.25),
                    position_mode: Some(PositionMode::Manual),
                }),
            }])
            .unwrap();
        writer
            .set_node_order(
                Some(&parent),
                vec![view_ops::NodeOrderItem {
                    node_id: child.clone(),
                    sort_order: 250.0,
                }],
            )
            .unwrap();

        let full_style = json!({
            "width": 280,
            "height": 130,
            "backgroundColor": "#DDEEFF",
            "textColor": "#163956",
            "borderColor": "#145A86",
            "borderWidth": 3,
            "fontSize": 18,
            "fontWeight": "bold",
            "shape": "circle",
            "edgeColor": "#2E7D32",
            "edgeStyle": "curve"
        });
        let child_defaults = json!({
            "backgroundColor": "#FFF4DC",
            "textColor": "#5C3D00",
            "fontSize": 15,
            "edgeStyle": "straight"
        });

        let after_parent = writer
            .set_node_style(
                &parent,
                Some(full_style.clone()),
                None,
                Some(json!("parent")),
                Some(child_defaults.clone()),
                None,
            )
            .unwrap();
        let parent_dto = after_parent
            .nodes
            .iter()
            .find(|n| n.node.node_id == parent)
            .unwrap();
        assert_eq!(parent_dto.node.style.width, Some(StyleDimension::Px(280.0)));
        assert_eq!(parent_dto.node.style.height, Some(StyleDimension::Px(130.0)));
        assert_eq!(parent_dto.node.style.shape, Some(NodeShape::Circle));
        assert_eq!(parent_dto.node.style.edge_style, Some(EdgeStyle::Curve));
        assert_eq!(parent_dto.node.style.font_weight, Some(FontWeight::Bold));
        assert_eq!(parent_dto.node.style.border_width, Some(3.0));
        assert_eq!(parent_dto.node.style.font_size, Some(18.0));
        assert_eq!(
            parent_dto.node.style_inheritance,
            Some(StyleInheritance::Parent)
        );
        assert_eq!(
            parent_dto
                .node
                .child_style_defaults
                .as_ref()
                .unwrap()
                .background_color
                .as_deref(),
            Some("#FFF4DC")
        );

        // Set child styleInheritance = "none" and custom color, verify viewState/sortOrder preserved.
        let after_child = writer
            .set_node_style(
                &child,
                Some(json!({"backgroundColor": "#E8F5E9", "width": "auto", "height": "auto"})),
                None,
                Some(json!("none")),
                None,
                None,
            )
            .unwrap();
        let child_dto = after_child
            .nodes
            .iter()
            .find(|n| n.node.node_id == child)
            .unwrap();
        assert_eq!(child_dto.node.style.width, Some(StyleDimension::Auto));
        assert_eq!(child_dto.node.style_inheritance, Some(StyleInheritance::None));
        assert_eq!(child_dto.node.sort_order, 250.0);
        assert_eq!(
            child_dto.node.view_state.tree.as_ref().unwrap().collapsed,
            Some(true)
        );
        assert_eq!(
            child_dto.node.view_state.mindmap.as_ref().unwrap().x,
            Some(412.5)
        );
        assert_eq!(
            child_dto
                .node
                .view_state
                .mindmap
                .as_ref()
                .unwrap()
                .position_mode,
            Some(PositionMode::Manual)
        );

        // Reset parent style to default {} and clear childStyleDefaults.
        let after_reset = writer
            .set_node_style(&parent, None, Some(true), None, None, Some(true))
            .unwrap();
        let reset_parent = after_reset
            .nodes
            .iter()
            .find(|n| n.node.node_id == parent)
            .unwrap();
        assert_eq!(reset_parent.node.style, NodeStyle::default());
        assert_eq!(reset_parent.node.child_style_defaults, None);

        // Reopen cleanly verifies A13 ledger matches all updated files.
        drop(writer);
        let reopened = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        assert_eq!(reopened.snapshot().phase, "Ready");
        assert!(reopened.snapshot().issues.is_empty());
        let reopened_child = reopened
            .snapshot()
            .nodes
            .iter()
            .find(|n| n.node.node_id == child)
            .unwrap()
            .clone();
        assert_eq!(
            reopened_child.node.style.background_color.as_deref(),
            Some("#E8F5E9")
        );
        assert_eq!(
            reopened_child.node.style_inheritance,
            Some(StyleInheritance::None)
        );
        assert_eq!(reopened_child.node.sort_order, 250.0);
    }

    #[test]
    fn node_apply_styles_applies_explicit_targets_decouples_dimensions_and_reports_per_item_errors()
    {
        let (fixture, mut writer) = Fixture::new();
        let n1 = create_node(&mut writer, None, "节点一", NodeKind::Category);
        let n2 = create_node(&mut writer, None, "节点二", NodeKind::Category);
        let _n3 = create_node(&mut writer, None, "未选节点", NodeKind::Category);

        // Pre-seed custom dimensions and viewState on n1 & n2.
        writer
            .set_node_style(
                &n1,
                Some(json!({"width": 310, "height": 140, "backgroundColor": "#111111"})),
                None,
                None,
                None,
                None,
            )
            .unwrap();
        writer
            .set_node_view(vec![view_ops::NodeViewUpdate {
                node_id: n1.clone(),
                tree: None,
                mindmap: Some(view_ops::MindmapNodeViewPatch {
                    collapsed: Some(false),
                    x: Some(220.0),
                    y: Some(60.0),
                    position_mode: Some(PositionMode::Manual),
                }),
            }])
            .unwrap();

        let n3_before = fs::read(fixture.root.join("未选节点/.kg-node.json")).unwrap();

        // Reject empty list, duplicate IDs, and illegal values BEFORE touching disk.
        assert_eq!(
            writer
                .apply_node_styles(vec![], json!({"backgroundColor": "#AABBCC"}), None, None)
                .unwrap_err()
                .code,
            "VALIDATION_FAILED"
        );
        assert_eq!(
            writer
                .apply_node_styles(
                    vec![n1.clone(), n1.clone()],
                    json!({"backgroundColor": "#AABBCC"}),
                    None,
                    None
                )
                .unwrap_err()
                .code,
            "VALIDATION_FAILED"
        );
        for bad in [
            json!({"backgroundColor": "red"}),
            json!({"backgroundColor": "#123"}),
            json!({"width": -10}),
            json!({"height": 0}),
            json!({"borderWidth": -1}),
            json!({"fontSize": 0}),
            json!({"shape": "triangle"}),
            json!({"edgeStyle": "dashed"}),
            json!({"unknownField": 123}),
        ] {
            assert_eq!(
                writer
                    .apply_node_styles(vec![n1.clone()], bad, Some(true), None)
                    .unwrap_err()
                    .code,
                "VALIDATION_FAILED"
            );
        }

        // Appearance-only batch apply (include_dimensions = false) must preserve n1's 310x140 size & viewState, and leave n3 untouched.
        let batch = writer
            .apply_node_styles(
                vec![n1.clone(), n2.clone()],
                json!({
                    "width": 180,
                    "height": 90,
                    "backgroundColor": "#E3F2FD",
                    "textColor": "#0D47A1",
                    "borderColor": "#1565C0",
                    "fontWeight": "bold",
                    "edgeStyle": "step"
                }),
                Some(false),
                None,
            )
            .unwrap();
        assert_eq!(batch.succeeded, 2);
        assert_eq!(batch.failed, 0);
        assert!(batch.results.iter().all(|r| r.ok && r.changed));
        let n1_after = batch
            .snapshot
            .nodes
            .iter()
            .find(|n| n.node.node_id == n1)
            .unwrap();
        assert_eq!(n1_after.node.style.width, Some(StyleDimension::Px(310.0)));
        assert_eq!(n1_after.node.style.height, Some(StyleDimension::Px(140.0)));
        assert_eq!(
            n1_after.node.style.background_color.as_deref(),
            Some("#E3F2FD")
        );
        assert_eq!(
            n1_after.node.view_state.mindmap.as_ref().unwrap().x,
            Some(220.0)
        );
        assert_eq!(
            fs::read(fixture.root.join("未选节点/.kg-node.json")).unwrap(),
            n3_before
        );

        // Now include_dimensions = true updates width/height on explicit selection.
        let with_dims = writer
            .apply_node_styles(
                vec![n2.clone()],
                json!({"width": 350, "height": 150, "shape": "rectangle"}),
                Some(true),
                None,
            )
            .unwrap();
        let n2_after = with_dims
            .snapshot
            .nodes
            .iter()
            .find(|n| n.node.node_id == n2)
            .unwrap();
        assert_eq!(n2_after.node.style.width, Some(StyleDimension::Px(350.0)));
        assert_eq!(n2_after.node.style.height, Some(StyleDimension::Px(150.0)));
        assert_eq!(n2_after.node.style.shape, Some(NodeShape::Rectangle));

        // Tamper n2 externally and run batch [n1, n2, missing]: n1 succeeds, n2 fails with MANAGED_EXTERNAL preserving tampered bytes, missing fails with NOT_FOUND_CONFIRMED.
        let n2_path = fixture.root.join("节点二/.kg-node.json");
        let mut tampered: Value = serde_json::from_slice(&fs::read(&n2_path).unwrap()).unwrap();
        tampered["tags"] = json!(["外部篡改"]);
        let tampered_bytes = storage::encoded(&tampered).unwrap();
        fs::write(&n2_path, &tampered_bytes).unwrap();

        let partial = writer
            .apply_node_styles(
                vec![n1.clone(), n2.clone(), Uuid::new_v4().to_string()],
                json!({"backgroundColor": "#FCE4EC"}),
                Some(false),
                None,
            )
            .unwrap();
        assert_eq!(partial.succeeded, 1);
        assert_eq!(partial.failed, 2);
        assert!(partial.results[0].ok && partial.results[0].changed);
        assert!(!partial.results[1].ok);
        assert_eq!(
            partial.results[1].error.as_ref().unwrap().code,
            "MANAGED_EXTERNAL"
        );
        assert!(!partial.results[2].ok);
        assert_eq!(
            partial.results[2].error.as_ref().unwrap().code,
            "NOT_FOUND_CONFIRMED"
        );
        assert_eq!(fs::read(&n2_path).unwrap(), tampered_bytes);
        assert_eq!(
            partial
                .snapshot
                .nodes
                .iter()
                .find(|n| n.node.node_id == n1)
                .unwrap()
                .node
                .style
                .background_color
                .as_deref(),
            Some("#FCE4EC")
        );
    }

    #[test]
    fn reader_and_pending_journal_reject_style_writes_with_zero_changes() {
        let (fixture, mut writer) = Fixture::new();
        let node_id = create_node(&mut writer, None, "受保护节点", NodeKind::Topic);
        let meta_path = fixture.root.join("受保护节点/.kg-node.json");
        let before = fs::read(&meta_path).unwrap();

        let mut reader = SyncEngine::new(WorkspaceSession::open(&fixture.root).unwrap()).unwrap();
        assert_eq!(
            reader
                .set_node_style(
                    &node_id,
                    Some(json!({"backgroundColor": "#DDEEFF"})),
                    None,
                    None,
                    None,
                    None
                )
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(
            reader
                .apply_node_styles(
                    vec![node_id.clone()],
                    json!({"backgroundColor": "#DDEEFF"}),
                    None,
                    None
                )
                .unwrap_err()
                .code,
            "READ_ONLY"
        );
        assert_eq!(fs::read(&meta_path).unwrap(), before);
        drop(reader);

        let pending_op = Operation::new(
            writer.session.workspace_id,
            journal::Kind::NodeCreate,
            Uuid::new_v4(),
            "未完成".into(),
            vec![Check::absent("未完成".into())],
            vec![Check::directory("未完成".into())],
        );
        writer
            .journal
            .as_mut()
            .unwrap()
            .begin(&fixture.root, pending_op)
            .unwrap();
        assert_eq!(
            writer
                .set_node_style(
                    &node_id,
                    Some(json!({"backgroundColor": "#DDEEFF"})),
                    None,
                    None,
                    None,
                    None
                )
                .unwrap_err()
                .code,
            "JOURNAL_UNCERTAIN"
        );
        assert_eq!(
            writer
                .apply_node_styles(
                    vec![node_id],
                    json!({"backgroundColor": "#DDEEFF"}),
                    None,
                    None
                )
                .unwrap_err()
                .code,
            "JOURNAL_UNCERTAIN"
        );
        assert_eq!(fs::read(&meta_path).unwrap(), before);
    }
}
