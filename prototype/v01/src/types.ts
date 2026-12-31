export type NodeKind = "category" | "topic";
export type LayoutMode = "tree" | "mindmap";
export type LayoutDirection = "TB" | "LR";
export type PositionMode = "auto" | "manual";

export type StyleDimension = "auto" | number;
export type FontWeight = "normal" | "bold";
export type NodeShape = "rectangle" | "rounded" | "circle";
export type EdgeStyle = "straight" | "curve" | "step";
export type StyleInheritance = "parent" | "none";

export interface NodeStyle {
  width?: StyleDimension;
  height?: StyleDimension;
  backgroundColor?: string;
  textColor?: string;
  borderColor?: string;
  borderWidth?: number;
  fontSize?: number;
  fontWeight?: FontWeight;
  shape?: NodeShape;
  edgeColor?: string;
  edgeStyle?: EdgeStyle;
}

export interface StyleApplyItemResult {
  nodeId: string;
  ok: boolean;
  changed: boolean;
  error?: AppError;
}

export interface StyleApplyResult {
  snapshot: Snapshot;
  results: StyleApplyItemResult[];
  succeeded: number;
  failed: number;
}

export interface WorkspaceViewport {
  x: number;
  y: number;
  zoom: number;
  direction?: LayoutDirection;
}

export interface WorkspaceViewState {
  tree?: WorkspaceViewport;
  mindmap?: WorkspaceViewport;
}

export interface TreeNodeViewState {
  collapsed?: boolean;
}

export interface MindmapNodeViewState {
  x?: number;
  y?: number;
  collapsed?: boolean;
  positionMode?: PositionMode;
}

export interface NodeViewState {
  tree?: TreeNodeViewState;
  mindmap?: MindmapNodeViewState;
}

export interface Workspace {
  schemaVersion: number;
  workspaceId: string;
  workspaceName: string;
  createdAt: string;
  defaultLayout: LayoutMode;
  theme: "light" | "dark";
  settings: {
    autoSaveDelayMs: number;
    consistencyCheckIntervalMs: number;
    showAttachments: boolean;
  };
  state: {
    recentItems: { nodeId: string; accessedAt: string }[];
    searchHistory: string[];
  };
  viewState?: WorkspaceViewState;
}

export interface NodeDto {
  schemaVersion: number;
  nodeId: string;
  nodeKind: NodeKind;
  title: string;
  createdAt: string;
  updatedAt: string;
  sortOrder: number;
  tags: string[];
  style: NodeStyle;
  viewState: NodeViewState;
  styleInheritance?: StyleInheritance;
  childStyleDefaults?: NodeStyle;
  parentId: string | null;
  relativePath: string;
  availability: string;
}

export interface Snapshot {
  sessionId: string;
  epoch: number;
  phase: string;
  role: "Writer" | "Reader";
  workspace: Workspace;
  rootPath: string;
  nodes: NodeDto[];
  issues: { code: string; path: string; message: string }[];
}

export interface AppError {
  code: string;
  message: string;
  path?: string;
  details?: unknown;
}
