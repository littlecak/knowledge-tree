use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Category,
    Topic,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_state: Option<Value>,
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
    pub style: Value,
    pub view_state: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style_inheritance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_style_defaults: Option<Value>,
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
