use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Category,
    Topic,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LayoutMode {
    Tree,
    Mindmap,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum LayoutDirection {
    TB,
    LR,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PositionMode {
    Auto,
    Manual,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StyleDimension {
    Auto,
    Px(f64),
}

impl Serialize for StyleDimension {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Auto => serializer.serialize_str("auto"),
            Self::Px(value) => serializer.serialize_f64(*value),
        }
    }
}

impl<'de> Deserialize<'de> for StyleDimension {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        match value {
            Value::String(ref text) if text == "auto" => Ok(Self::Auto),
            Value::Number(num) => {
                let Some(px) = num.as_f64() else {
                    return Err(serde::de::Error::custom("dimension must be a finite number"));
                };
                if !px.is_finite() || px <= 0.0 {
                    return Err(serde::de::Error::custom("dimension must be greater than 0"));
                }
                Ok(Self::Px(px))
            }
            _ => Err(serde::de::Error::custom(
                "dimension must be \"auto\" or a positive number",
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FontWeight {
    Normal,
    Bold,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NodeShape {
    Rectangle,
    Rounded,
    Circle,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EdgeStyle {
    Straight,
    Curve,
    Step,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StyleInheritance {
    Parent,
    None,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeStyle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<StyleDimension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<StyleDimension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<FontWeight>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape: Option<NodeShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_style: Option<EdgeStyle>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Viewport {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<LayoutDirection>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceViewState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<Viewport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mindmap: Option<Viewport>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeNodeViewState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MindmapNodeViewState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_mode: Option<PositionMode>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeViewState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<TreeNodeViewState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mindmap: Option<MindmapNodeViewState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub auto_save_delay_ms: u64,
    pub consistency_check_interval_ms: u64,
    pub show_attachments: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentItem {
    pub node_id: String,
    pub accessed_at: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceState {
    pub recent_items: Vec<RecentItem>,
    pub search_history: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub schema_version: u32,
    pub workspace_id: String,
    pub workspace_name: String,
    pub created_at: String,
    pub default_layout: String,
    pub theme: String,
    pub settings: Settings,
    pub state: WorkspaceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_state: Option<WorkspaceViewState>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub schema_version: u32,
    pub node_id: String,
    pub node_kind: NodeKind,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub sort_order: f64,
    pub tags: Vec<String>,
    pub style: NodeStyle,
    pub view_state: NodeViewState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style_inheritance: Option<StyleInheritance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_style_defaults: Option<NodeStyle>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeDto {
    #[serde(flatten)]
    pub node: Node,
    pub parent_id: Option<String>,
    pub relative_path: String,
    pub availability: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Issue {
    pub code: String,
    pub path: String,
    pub message: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub session_id: String,
    pub epoch: u64,
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<crate::permission::WorkspaceRole>,
    pub workspace: Workspace,
    pub root_path: String,
    pub nodes: Vec<NodeDto>,
    pub issues: Vec<Issue>,
}
