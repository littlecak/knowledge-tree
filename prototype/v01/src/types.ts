export type NodeKind = "category" | "topic";
export interface Workspace {
  schemaVersion: number; workspaceId: string; workspaceName: string; createdAt: string;
  defaultLayout: "tree" | "mindmap"; theme: "light" | "dark";
  settings: { autoSaveDelayMs: number; consistencyCheckIntervalMs: number; showAttachments: boolean };
  state: { recentItems: {nodeId:string;accessedAt:string}[]; searchHistory: string[] };
}
export interface NodeDto {
  schemaVersion: number; nodeId: string; nodeKind: NodeKind; title: string;
  createdAt: string; updatedAt: string; sortOrder: number; tags: string[];
  style: Record<string, unknown>; viewState: Record<string, unknown>;
  parentId: string | null; relativePath: string; availability: string;
}
export interface Snapshot {
  sessionId:string; epoch:number; phase:string; role:"Writer"|"Reader"; workspace:Workspace;rootPath:string;
  nodes:NodeDto[]; issues:{code:string;path:string;message:string}[];
}
export interface AppError {code:string;message:string;path?:string;details?:unknown}
