import {memo, useEffect, useMemo, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import type {AppError, NodeDto, Snapshot} from "./types";

const MAX_DESTINATION_OPTIONS = 300;

interface TrashEntry {
  trashId: string;
  originalRelativePath: string;
  deletedAt: string;
}
interface DuplicateCandidate {
  handle: string;
  nodeId: string;
  relativePath: string;
  paths: string[];
}
interface Props {
  snapshot: Snapshot;
  node?: NodeDto;
  enabled: boolean;
  writable: boolean;
  onAction: (command: string, args: Record<string, unknown>) => void;
}

export const NodeManagement = memo(function NodeManagement({snapshot,node,enabled,writable,onAction}: Props) {
  const [target, setTarget] = useState("");
  const [trash, setTrash] = useState<TrashEntry[]>([]);
  const [duplicates, setDuplicates] = useState<DuplicateCandidate[]>([]);
  const [candidate, setCandidate] = useState<DuplicateCandidate|null>(null);
  const [error, setError] = useState("");
  const movable = node?.availability === "available";
  const canWrite = enabled && writable;
  const hasDuplicates = snapshot.issues.some(issue => issue.code === "ID_DUPLICATE");

  const destinationOptions = useMemo(() => {
    if (!movable || !node) return { items: [] as NodeDto[], total: 0 };
    const valid: NodeDto[] = [];
    const prefix = node.relativePath + "/";
    for (const parent of snapshot.nodes) {
      if (
        parent.availability === "available" &&
        parent.nodeId !== node.nodeId &&
        !parent.relativePath.startsWith(prefix) &&
        (node.nodeKind === "topic" || parent.nodeKind === "category")
      ) {
        valid.push(parent);
      }
    }
    if (valid.length <= MAX_DESTINATION_OPTIONS) return { items: valid, total: valid.length };
    const shown: NodeDto[] = [];
    const seen = new Set<string>();
    for (const item of valid) {
      if (item.parentId === null || item.nodeId === target) {
        if (!seen.has(item.nodeId)) { seen.add(item.nodeId); shown.push(item); }
      }
    }
    for (const item of valid) {
      if (shown.length >= 200) break;
      if (!seen.has(item.nodeId)) { seen.add(item.nodeId); shown.push(item); }
    }
    return { items: shown, total: valid.length };
  }, [snapshot.nodes, movable, node, target]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    function failure(reason: unknown) {
      if (active) setError((reason as AppError)?.message || String(reason));
    }
    setError("");
    invoke<TrashEntry[]>("node_trash_list", {sessionId: snapshot.sessionId})
      .then(entries => {if (active) setTrash(entries);}, failure);
    if (hasDuplicates) {
      invoke<DuplicateCandidate[]>("node_duplicate_candidates", {sessionId: snapshot.sessionId})
        .then(entries => {
          if (!active) return;
          setDuplicates(entries);
          setCandidate(previous => entries.find(entry => entry.handle === previous?.handle) ?? null);
        }, failure);
    } else {
      setDuplicates([]);
      setCandidate(null);
    }
    return () => {active = false;};
  }, [snapshot.sessionId, snapshot.epoch, enabled, hasDuplicates]);

  useEffect(() => {setTarget("");}, [node?.nodeId, node?.parentId]);

  return <>
    {movable && node && <div className="node-management">
      <label>移动到
        <select data-testid="node-destination" value={target} onChange={event => setTarget(event.target.value)}>
          <option value="">知识库根目录</option>
          {destinationOptions.items.map(parent => <option key={parent.nodeId} value={parent.nodeId}>{parent.relativePath}</option>)}
          {destinationOptions.total > destinationOptions.items.length && (
            <option value="" disabled>已展示 {destinationOptions.items.length} / 共 {destinationOptions.total} 个候选目录</option>
          )}
        </select>
      </label>
      <div className="actions">
        <button data-testid="move-node" disabled={!canWrite || (target || null) === node.parentId}
          onClick={() => onAction("node_move", {nodeId:node.nodeId,parentId:target||null})}>移动选中节点</button>
        <button data-testid="change-node-kind" disabled={!canWrite}
          onClick={() => onAction("node_change_kind", {nodeId:node.nodeId,nodeKind:node.nodeKind==="category"?"topic":"category"})}>
          {node.nodeKind==="category"?"改为 Topic":"改为 Category"}
        </button>
        <button data-testid="trash-node" disabled={!canWrite}
          onClick={() => {if (window.confirm("将「"+node.relativePath+"」及其子节点移入回收？")) onAction("node_trash",{nodeId:node.nodeId});}}>移入回收</button>
      </div>
    </div>}
    {trash.length>0 && <details data-testid="node-trash"><summary>回收中的节点</summary>
      {trash.map(entry => <div key={entry.trashId}>
        <span>{entry.originalRelativePath}</span>
        <button disabled={!canWrite} data-testid={"restore-"+entry.trashId}
          onClick={() => onAction("node_restore", {trashId:entry.trashId})}>恢复原位置</button>
      </div>)}
    </details>}
    {hasDuplicates && <details open data-testid="duplicate-nodes"><summary>重复节点身份</summary>
      {duplicates.map(entry => <div key={entry.handle}>
        <span>{entry.relativePath}</span>
        <button disabled={!canWrite} onClick={() => setCandidate(entry)}>查看重生成范围</button>
      </div>)}
      {candidate && <div data-testid="regeneration-scope">
        <p>将为以下路径内的节点分配新 NodeId</p>
        <ul>{candidate.paths.map(path => <li key={path}>{path}</li>)}</ul>
        <button disabled={!canWrite} data-testid="confirm-regeneration"
          onClick={() => {onAction("node_regenerate_ids",{handle:candidate.handle,confirmedPaths:candidate.paths});setCandidate(null);}}>确认重生成</button>
        <button onClick={() => setCandidate(null)}>取消</button>
      </div>}
    </details>}
    {error&&<p role="status">{error}</p>}
  </>;
});
