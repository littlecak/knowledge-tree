import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Background, Controls, ReactFlow, ReactFlowProvider, ViewportPortal,
  useNodesInitialized, useNodesState, useReactFlow,
  type Edge, type OnNodesChange, type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { AppError, NodeDto, NodeKind, Snapshot, WorkspaceViewState } from "../types.ts";
import { mapEdges, mapNodes, type KnowledgeFlowNode } from "./nodeMapper.ts";
import { KnowledgeNode } from "./KnowledgeNode.tsx";
import { LayoutSwitcher } from "./LayoutSwitcher.tsx";
import {
  ancestorsOf,
  computeVisibleSubgraph,
  estimateNodeSize,
  evaluateTreeSiblingDrag,
  extractCollapsed,
  extractManualPositions,
  resolvePreorderStyles,
  subtreeCollapsibleIds,
  type CollapsedMap,
  type Direction,
  type LayoutBox,
  type LayoutMode,
  type ManualPositions,
  type Sizes,
  type VisualStyle,
} from "./layoutModel.ts";
import type { LayoutRequest, LayoutReply } from "./layout.worker.ts";
import "./tree.css";

const nodeTypes = { knowledge: KnowledgeNode };

export type CanvasNodeAction =
  | { kind: "create"; parentId: string; name: string; nodeKind: NodeKind }
  | { kind: "rename"; nodeId: string; name: string }
  | { kind: "move"; nodeId: string; parentId: string | null }
  | { kind: "changeKind"; nodeId: string; nodeKind: NodeKind }
  | { kind: "trash"; nodeId: string };

type ActionDialogState =
  | { kind: "create"; parentId: string; parentPath: string; nodeKind: NodeKind; name: string }
  | { kind: "rename"; nodeId: string; currentTitle: string; name: string }
  | { kind: "move"; nodeId: string; nodePath: string; nodeKind: NodeKind; targetParentId: string }
  | { kind: "delete"; nodeId: string; nodePath: string };

type Props = {
  snapshot: Snapshot;
  selectedId: string;
  selectedIds: string[];
  writable: boolean;
  enabled: boolean;
  onSelect: (id: string, additive?: boolean) => void;
  onClearMultiSelect: () => void;
  onOpenStyleEditor: (nodeId: string) => void;
  onSnapshot: (snapshot: Snapshot) => void;
  onError: (error: AppError) => void;
  onNodeAction: (action: CanvasNodeAction) => Promise<boolean>;
  onRegisterFlush?: (flush: (() => Promise<void>) | null) => void;
};

const VIRTUALIZE_THRESHOLD = 200;

function sameCollapsed(a: Readonly<CollapsedMap>, b: Readonly<CollapsedMap>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) if (Boolean(a[k]) !== Boolean(b[k])) return false;
  return true;
}

function sameManualPositions(a: Readonly<ManualPositions>, b: Readonly<ManualPositions>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const pa = a[k], pb = b[k];
    if (!pb || pa.x !== pb.x || pa.y !== pb.y) return false;
  }
  return true;
}

function nodeSizeSignature(node: KnowledgeFlowNode): string {
  const { dto, visual, collapsed, hiddenDescendantCount, positionMode } = node.data;
  return `${dto.title}|${visual.width}|${visual.height}|${visual.shape}|${visual.fontSize}|${visual.fontWeight}|${visual.borderWidth}|${collapsed ? 1 : 0}|${hiddenDescendantCount}|${positionMode}`;
}

function initialViewportFrom(vp?: { x: number; y: number; zoom: number }): Viewport | null {
  if (!vp) return null;
  if (!Number.isFinite(vp.x) || !Number.isFinite(vp.y) || !Number.isFinite(vp.zoom) || vp.zoom <= 0) return null;
  return { x: vp.x, y: vp.y, zoom: vp.zoom };
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeError(err: unknown): AppError {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    return err as AppError;
  }
  return { code: "UNKNOWN", message: String(err) };
}

export function KnowledgeTree(props: Props) {
  return (
    <ReactFlowProvider>
      <TreeCanvas {...props} />
    </ReactFlowProvider>
  );
}

function TreeCanvas({
  snapshot,
  selectedId,
  selectedIds,
  writable,
  enabled,
  onSelect,
  onClearMultiSelect,
  onOpenStyleEditor,
  onSnapshot,
  onError,
  onNodeAction,
  onRegisterFlush,
}: Props) {
  const [mode, setMode] = useState<LayoutMode>(() =>
    snapshot.workspace.defaultLayout === "mindmap" ? "mindmap" : "tree"
  );
  const [direction, setDirection] = useState<Direction>(() =>
    snapshot.workspace.viewState?.tree?.direction === "LR" ? "LR" : "TB"
  );
  const [collapsedByMode, setCollapsedByMode] = useState<Record<LayoutMode, CollapsedMap>>(() => ({
    tree: extractCollapsed(snapshot.nodes, "tree"),
    mindmap: extractCollapsed(snapshot.nodes, "mindmap"),
  }));
  const [readerOverrides, setReaderOverrides] = useState<Record<LayoutMode, Record<string, boolean>>>({
    tree: {},
    mindmap: {},
  });
  const [manualPositions, setManualPositions] = useState<ManualPositions>(() =>
    extractManualPositions(snapshot.nodes)
  );
  const [nodes, setNodes] = useNodesState<KnowledgeFlowNode>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [measurement, setMeasurement] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [accepted, setAccepted] = useState<{ mode: LayoutMode; direction: Direction; algorithm: string; durationMs: number; overlapCount: number } | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 });
  const [contextMenu, setContextMenu] = useState<{ nodeId: string; x: number; y: number } | null>(null);
  const [relayoutConfirmOpen, setRelayoutConfirmOpen] = useState(false);
  const [actionDialog, setActionDialog] = useState<ActionDialogState | null>(null);
  const [submittingDialog, setSubmittingDialog] = useState(false);

  const initialized = useNodesInitialized();
  const flow = useReactFlow<KnowledgeFlowNode>();
  const worker = useRef<Worker | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const graphStateRef = useRef<HTMLOutputElement | null>(null);
  const measuredSizesRef = useRef<Map<string, { width: number; height: number }>>(new Map());
  const revision = useRef(0);
  const lastBoxesRef = useRef<LayoutBox[]>([]);
  const lastPostedKeyRef = useRef("");
  const restoredModeRef = useRef<Record<LayoutMode, boolean>>({ tree: false, mindmap: false });
  const viewportsRef = useRef<Record<LayoutMode, Viewport | null>>({
    tree: initialViewportFrom(snapshot.workspace.viewState?.tree),
    mindmap: initialViewportFrom(snapshot.workspace.viewState?.mindmap),
  });
  const pendingFitRef = useRef(false);
  const persistAfterFitRef = useRef(false);
  const pendingLocateRef = useRef<string | null>(null);
  const dragStartRef = useRef<{ id: string; x: number; y: number } | null>(null);
  const pendingWorkspaceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingWorkspacePayloadRef = useRef<{ defaultLayout?: LayoutMode; viewState?: WorkspaceViewState } | null>(null);
  const workspaceDrainScheduledRef = useRef(false);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightNodeWritesRef = useRef(0);

  const canWrite = writable && enabled;

  const currentCollapsed = useMemo<CollapsedMap>(() => {
    if (snapshot.role === "Reader") {
      const base = extractCollapsed(snapshot.nodes, mode);
      const merged: CollapsedMap = { ...base };
      for (const [id, value] of Object.entries(readerOverrides[mode])) {
        if (value) merged[id] = true;
        else delete merged[id];
      }
      return merged;
    }
    return collapsedByMode[mode];
  }, [snapshot.role, snapshot.nodes, mode, collapsedByMode, readerOverrides]);

  const subgraph = useMemo(
    () => computeVisibleSubgraph(snapshot.nodes, currentCollapsed),
    [snapshot.nodes, currentCollapsed],
  );
  const visibleNodes = subgraph.visible;
  const virtualize = visibleNodes.length >= VIRTUALIZE_THRESHOLD;
  const visibleStyles = useMemo<Map<string, VisualStyle>>(
    () => resolvePreorderStyles(visibleNodes),
    [visibleNodes],
  );
  const manualCount = useMemo(() => {
    let count = 0;
    for (const id of Object.keys(manualPositions)) {
      if (subgraph.forest.byId.has(id)) count++;
    }
    return count;
  }, [manualPositions, subgraph.forest.byId]);

  const multiSelectedSet = useMemo(
    () => (selectedIds.length > 1 ? new Set(selectedIds) : new Set<string>()),
    [selectedIds],
  );

  const current = useRef({
    snapshot,
    mode,
    direction,
    selectedId,
    selectedIds,
    writable,
    canWrite,
    visibleNodes,
    visibleStyles,
    virtualize,
    currentCollapsed,
    manualPositions,
  });
  current.current = {
    snapshot,
    mode,
    direction,
    selectedId,
    selectedIds,
    writable,
    canWrite,
    visibleNodes,
    visibleStyles,
    virtualize,
    currentCollapsed,
    manualPositions,
  };

  // Sync persisted node view states from backend snapshots when no optimistic write is in flight.
  // Keep prior object identities when unchanged so viewport-only saves do not invalidate layout/subgraph memos.
  useEffect(() => {
    if (snapshot.role === "Writer" && inFlightNodeWritesRef.current === 0) {
      const nextTree = extractCollapsed(snapshot.nodes, "tree");
      const nextMindmap = extractCollapsed(snapshot.nodes, "mindmap");
      setCollapsedByMode(prev =>
        sameCollapsed(prev.tree, nextTree) && sameCollapsed(prev.mindmap, nextMindmap)
          ? prev
          : { tree: nextTree, mindmap: nextMindmap },
      );
      const nextManual = extractManualPositions(snapshot.nodes);
      setManualPositions(prev => (sameManualPositions(prev, nextManual) ? prev : nextManual));
    } else if (snapshot.role === "Reader") {
      const nextManual = extractManualPositions(snapshot.nodes);
      setManualPositions(prev => (sameManualPositions(prev, nextManual) ? prev : nextManual));
    }
  }, [snapshot.nodes, snapshot.role]);

  const mergeWorkspacePayload = useCallback(
    (payload: { defaultLayout?: LayoutMode; viewState?: WorkspaceViewState }) => {
      const prev = pendingWorkspacePayloadRef.current;
      const mergedViewState: WorkspaceViewState | undefined =
        prev?.viewState || payload.viewState
          ? {
              ...(prev?.viewState ?? {}),
              ...(payload.viewState ?? {}),
            }
          : undefined;
      pendingWorkspacePayloadRef.current = {
        ...(prev?.defaultLayout ? { defaultLayout: prev.defaultLayout } : {}),
        ...(payload.defaultLayout ? { defaultLayout: payload.defaultLayout } : {}),
        ...(mergedViewState ? { viewState: mergedViewState } : {}),
      };
    },
    [],
  );

  const queueWorkspacePersist = useCallback(
    (payload: { defaultLayout?: LayoutMode; viewState?: WorkspaceViewState }) => {
      if (!current.current.writable) return Promise.resolve();
      mergeWorkspacePayload(payload);
      if (workspaceDrainScheduledRef.current) {
        return writeChainRef.current;
      }
      workspaceDrainScheduledRef.current = true;
      const sid = current.current.snapshot.sessionId;
      const run = async () => {
        workspaceDrainScheduledRef.current = false;
        const merged = pendingWorkspacePayloadRef.current;
        pendingWorkspacePayloadRef.current = null;
        if (!merged || !current.current.writable || current.current.snapshot.sessionId !== sid) return;
        try {
          const updated = await invoke<Snapshot>("workspace_set_view", {
            sessionId: sid,
            defaultLayout: merged.defaultLayout ?? null,
            viewState: merged.viewState ?? null,
          });
          onSnapshot(updated);
        } catch (err) {
          onError(normalizeError(err));
        }
      };
      const next = writeChainRef.current.then(run, run);
      writeChainRef.current = next;
      return next;
    },
    [mergeWorkspacePayload, onSnapshot, onError],
  );

  const flushPendingWorkspaceSave = useCallback(async () => {
    if (pendingWorkspaceTimerRef.current) {
      clearTimeout(pendingWorkspaceTimerRef.current);
      pendingWorkspaceTimerRef.current = null;
    }
    if (pendingWorkspacePayloadRef.current) {
      await queueWorkspacePersist({});
    }
    await writeChainRef.current;
  }, [queueWorkspacePersist]);

  useEffect(() => {
    onRegisterFlush?.(flushPendingWorkspaceSave);
    return () => {
      if (pendingWorkspaceTimerRef.current) {
        clearTimeout(pendingWorkspaceTimerRef.current);
        pendingWorkspaceTimerRef.current = null;
      }
      onRegisterFlush?.(null);
    };
  }, [onRegisterFlush, flushPendingWorkspaceSave]);

  const scheduleViewportPersist = useCallback(
    (targetMode: LayoutMode, vp: Viewport, targetDirection: Direction) => {
      if (!current.current.writable) return;
      if (!Number.isFinite(vp.x) || !Number.isFinite(vp.y) || !Number.isFinite(vp.zoom) || vp.zoom <= 0) return;
      const cleanVp = {
        x: roundCoord(vp.x),
        y: roundCoord(vp.y),
        zoom: Math.round(vp.zoom * 10000) / 10000,
      };
      mergeWorkspacePayload({
        viewState:
          targetMode === "tree"
            ? { tree: { ...cleanVp, direction: targetDirection } }
            : { mindmap: cleanVp },
      });
      if (pendingWorkspaceTimerRef.current) clearTimeout(pendingWorkspaceTimerRef.current);
      pendingWorkspaceTimerRef.current = setTimeout(() => {
        pendingWorkspaceTimerRef.current = null;
        if (pendingWorkspacePayloadRef.current) void queueWorkspacePersist({});
      }, 350);
    },
    [mergeWorkspacePayload, queueWorkspacePersist],
  );

  const persistNodeViews = useCallback(
    async (
      updates: Array<{
        nodeId: string;
        tree?: { collapsed?: boolean };
        mindmap?: { collapsed?: boolean; x?: number; y?: number; positionMode?: "auto" | "manual" };
      }>,
    ) => {
      if (!current.current.writable || !updates.length) return;
      const sid = current.current.snapshot.sessionId;
      inFlightNodeWritesRef.current++;
      const run = async () => {
        try {
          if (!current.current.writable || current.current.snapshot.sessionId !== sid) return;
          const updated = await invoke<Snapshot>("node_set_view", { sessionId: sid, updates });
          onSnapshot(updated);
        } catch (err) {
          onError(normalizeError(err));
          // Re-sync local state from snapshot on failure.
          setCollapsedByMode({
            tree: extractCollapsed(current.current.snapshot.nodes, "tree"),
            mindmap: extractCollapsed(current.current.snapshot.nodes, "mindmap"),
          });
          setManualPositions(extractManualPositions(current.current.snapshot.nodes));
        } finally {
          inFlightNodeWritesRef.current = Math.max(0, inFlightNodeWritesRef.current - 1);
        }
      };
      const next = writeChainRef.current.then(run, run);
      writeChainRef.current = next;
      await next;
    },
    [onSnapshot, onError],
  );

  const syncViewportDom = useCallback((vp: Viewport) => {
    const el = graphStateRef.current;
    if (!el) return;
    el.dataset.viewportX = String(vp.x);
    el.dataset.viewportY = String(vp.y);
    el.dataset.zoom = String(vp.zoom);
  }, []);

  const applyProgrammaticViewport = useCallback(
    async (action: () => Promise<unknown> | void, persistAfter = false) => {
      await action();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const vp = flow.getViewport();
      syncViewportDom(vp);
      setViewport(vp);
      viewportsRef.current[current.current.mode] = vp;
      if (persistAfter && current.current.writable) {
        scheduleViewportPersist(current.current.mode, vp, current.current.direction);
      }
    },
    [flow, scheduleViewportPersist, syncViewportDom],
  );

  const centerOnBox = useCallback(
    (nodeId: string, boxes?: readonly LayoutBox[], persistAfter = true) => {
      const box = boxes?.find(item => item.id === nodeId) ?? lastBoxesRef.current.find(item => item.id === nodeId);
      const rfNode = flow.getNode(nodeId);
      const x = box ? box.x + box.width / 2 : rfNode ? rfNode.position.x + (rfNode.measured?.width ?? 220) / 2 : null;
      const y = box ? box.y + box.height / 2 : rfNode ? rfNode.position.y + (rfNode.measured?.height ?? 80) / 2 : null;
      if (x === null || y === null) return false;
      void applyProgrammaticViewport(() => flow.setCenter(x, y, { zoom: 1, duration: 0 }), persistAfter);
      return true;
    },
    [flow, applyProgrammaticViewport],
  );

  const setCollapsedForNodes = useCallback(
    (targetMode: LayoutMode, ids: string[], collapsedValue: boolean) => {
      if (!ids.length) return;
      if (current.current.snapshot.role === "Reader") {
        setReaderOverrides(prev => {
          const nextMode = { ...prev[targetMode] };
          for (const id of ids) nextMode[id] = collapsedValue;
          return { ...prev, [targetMode]: nextMode };
        });
        return;
      }
      setCollapsedByMode(prev => {
        const nextMode = { ...prev[targetMode] };
        for (const id of ids) {
          if (collapsedValue) nextMode[id] = true;
          else delete nextMode[id];
        }
        return { ...prev, [targetMode]: nextMode };
      });
      if (current.current.writable) {
        const updates = ids.map(nodeId =>
          targetMode === "tree"
            ? { nodeId, tree: { collapsed: collapsedValue } }
            : { nodeId, mindmap: { collapsed: collapsedValue } }
        );
        void persistNodeViews(updates);
      }
    },
    [persistNodeViews],
  );

  const handleToggleCollapse = useCallback(
    (nodeId: string) => {
      const state = current.current;
      const nextValue = !state.currentCollapsed[nodeId];
      setNotice("");
      setCollapsedForNodes(state.mode, [nodeId], nextValue);
    },
    [setCollapsedForNodes],
  );

  const locateNode = useCallback(
    (targetId: string) => {
      const state = current.current;
      if (!targetId) return;
      const ancestors = ancestorsOf(state.snapshot.nodes, targetId);
      const collapsedAncestors = ancestors.filter(id => Boolean(state.currentCollapsed[id]));
      if (collapsedAncestors.length > 0) {
        pendingLocateRef.current = targetId;
        setCollapsedForNodes(state.mode, collapsedAncestors, false);
        return;
      }
      centerOnBox(targetId, undefined, true);
    },
    [setCollapsedForNodes, centerOnBox],
  );

  const fitAll = useCallback(() => {
    setNotice("");
    void applyProgrammaticViewport(() => flow.fitView({ padding: 0.22, duration: 0 }), true);
  }, [flow, applyProgrammaticViewport]);

  // Ctrl+0 shortcut to fit entire visible graph.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === "0" || event.code === "Digit0" || event.code === "Numpad0")) {
        event.preventDefault();
        fitAll();
      } else if (event.key === "Escape") {
        setContextMenu(null);
        setRelayoutConfirmOpen(false);
        setActionDialog(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fitAll]);

  // Close context menu when clicking anywhere outside.
  useEffect(() => {
    if (!contextMenu) return;
    const dismiss = () => setContextMenu(null);
    window.addEventListener("click", dismiss);
    return () => window.removeEventListener("click", dismiss);
  }, [contextMenu]);

  // Layout worker setup.
  useEffect(() => {
    const instance = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
    worker.current = instance;
    instance.onmessage = (event: MessageEvent<LayoutReply>) => {
      const reply = event.data, state = current.current;
      if (
        reply.revision !== revision.current ||
        reply.sessionId !== state.snapshot.sessionId ||
        reply.mode !== state.mode ||
        reply.direction !== state.direction
      ) {
        return;
      }
      if (reply.error || !reply.result) {
        setError(reply.error ?? "布局失败");
        setReady(false);
        return;
      }
      const result = reply.result;
      if (result.algorithm !== (state.mode === "tree" ? "dagre" : "d3-hierarchy")) return;
      lastBoxesRef.current = result.boxes;
      const positions = new Map(result.boxes.map(box => [box.id, box]));
      setNodes(previous =>
        previous.map(node => {
          const box = positions.get(node.id);
          const nextSelected = node.id === state.selectedId;
          if (!box) {
            return node.selected === nextSelected ? node : { ...node, selected: nextSelected };
          }
          if (node.position.x === box.x && node.position.y === box.y && node.selected === nextSelected) {
            return node;
          }
          return { ...node, position: { x: box.x, y: box.y }, selected: nextSelected };
        }),
      );
      setEdges(mapEdges(state.visibleNodes, result, state.mode, state.direction, state.visibleStyles));
      setAccepted({
        mode: state.mode,
        direction: state.direction,
        algorithm: result.algorithm,
        durationMs: result.durationMs,
        overlapCount: result.overlapCount ?? 0,
      });
      setError("");
      setReady(true);

      requestAnimationFrame(() => {
        if (pendingLocateRef.current) {
          const targetId = pendingLocateRef.current;
          pendingLocateRef.current = null;
          restoredModeRef.current[state.mode] = true;
          centerOnBox(targetId, result.boxes, true);
          return;
        }
        if (pendingFitRef.current) {
          const shouldPersist = persistAfterFitRef.current;
          pendingFitRef.current = false;
          persistAfterFitRef.current = false;
          restoredModeRef.current[state.mode] = true;
          void applyProgrammaticViewport(() => flow.fitView({ padding: 0.22, duration: 0 }), shouldPersist);
          return;
        }
        if (!restoredModeRef.current[state.mode]) {
          restoredModeRef.current[state.mode] = true;
          const saved = viewportsRef.current[state.mode];
          if (saved) {
            void applyProgrammaticViewport(() => flow.setViewport(saved, { duration: 0 }), false);
          } else {
            void applyProgrammaticViewport(() => flow.fitView({ padding: 0.22, duration: 0 }), false);
          }
        }
      });
    };
    instance.onerror = event => {
      setError(event.message);
      setReady(false);
    };
    return () => {
      instance.terminate();
      worker.current = null;
    };
  }, [flow, setNodes, applyProgrammaticViewport, centerOnBox]);

  const layoutSignature = useMemo(() => {
    const parts: string[] = [mode, mode === "tree" ? direction : "-", writable ? "1" : "0", String(visibleNodes.length)];
    for (const n of visibleNodes) {
      const v = visibleStyles.get(n.nodeId);
      const mm = mode === "mindmap" ? manualPositions[n.nodeId] : undefined;
      parts.push(
        `${n.nodeId}|${n.parentId ?? ""}|${n.title}|${n.nodeKind}|${n.sortOrder}|` +
          `${v ? `${v.width},${v.height},${v.backgroundColor},${v.textColor},${v.borderColor},${v.borderWidth},${v.fontSize},${v.fontWeight},${v.shape},${v.edgeColor},${v.edgeStyle}` : ""}|` +
          `${currentCollapsed[n.nodeId] ? 1 : 0}|${subgraph.hiddenDescendantCounts.get(n.nodeId) ?? 0}|${subgraph.childCounts.get(n.nodeId) ?? 0}|` +
          `${mm ? `${mm.x},${mm.y}` : ""}`,
      );
    }
    return parts.join("\n");
  }, [mode, direction, writable, visibleNodes, visibleStyles, currentCollapsed, subgraph, manualPositions]);

  const mapped = useMemo(() => {
    const existingPositions = new Map(lastBoxesRef.current.map(box => [box.id, { x: box.x, y: box.y }]));
    return mapNodes(snapshot.nodes, {
      collapsed: currentCollapsed,
      draggable: current.current.canWrite,
      mode,
      subgraph,
      styles: visibleStyles,
      existingPositions,
      multiSelectedIds: multiSelectedSet,
      onToggleCollapse: handleToggleCollapse,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSignature, handleToggleCollapse]);

  useEffect(() => {
    revision.current++;
    lastPostedKeyRef.current = "";
    const isVirtualized = current.current.virtualize;
    setNodes(previous => {
      const prevById = new Map(previous.map(n => [n.id, n]));
      const multiSet = current.current.selectedIds.length > 1 ? new Set(current.current.selectedIds) : new Set<string>();
      return mapped.map(node => {
        const prev = prevById.get(node.id);
        const fixedHeight =
          node.data.visual.shape === "circle"
            ? node.data.visual.width
            : typeof node.data.visual.height === "number"
              ? node.data.visual.height
              : undefined;
        let measured: { width: number; height: number } | undefined;
        if (fixedHeight !== undefined) {
          measured = { width: node.data.visual.width, height: fixedHeight };
        } else if (prev && nodeSizeSignature(prev) === nodeSizeSignature(node) && prev.measured?.width && prev.measured?.height) {
          measured = { width: prev.measured.width, height: prev.measured.height };
        } else if (isVirtualized) {
          // Under viewport virtualization, off-screen nodes are not mounted in DOM; pre-seed
          // deterministic size estimates so Worker layout never stalls waiting for off-screen ResizeObserver.
          measured = estimateNodeSize(node.data.dto, node.data.visual);
        }
        if (measured) {
          measuredSizesRef.current.set(node.id, measured);
        } else {
          measuredSizesRef.current.delete(node.id);
        }
        return {
          ...node,
          ...(measured ? { measured } : {}),
          draggable: current.current.canWrite,
          selected: node.id === current.current.selectedId,
          data: { ...node.data, multiSelected: multiSet.has(node.id) },
        };
      });
    });
    if (!mapped.length) {
      setEdges([]);
      lastBoxesRef.current = [];
      setAccepted(null);
      setError("");
      setReady(true);
    } else {
      setError("");
      setReady(false);
    }
  }, [mapped, setNodes]);

  // Fallback DOM measurement after React commit for auto-height nodes whose style changed
  // so layout never hangs if ResizeObserver does not fire on an identical height.
  useEffect(() => {
    if (virtualize) return;
    if (!nodes.some(node => !node.measured?.width || !node.measured?.height)) return;
    const raf = requestAnimationFrame(() => {
      const surface = surfaceRef.current;
      if (!surface) return;
      const updates = new Map<string, { width: number; height: number }>();
      for (const node of nodes) {
        if (node.measured?.width && node.measured?.height) continue;
        const el = surface.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(node.id)}"]`);
        if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
          updates.set(node.id, { width: el.offsetWidth, height: el.offsetHeight });
        }
      }
      if (updates.size > 0) {
        setNodes(previous => previous.map(node => (updates.has(node.id) ? { ...node, measured: updates.get(node.id)! } : node)));
        setMeasurement(value => value + 1);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [nodes, setNodes, virtualize]);

  const onNodesChange: OnNodesChange<KnowledgeFlowNode> = useCallback(
    changes => {
      let meaningfulResize = false;
      const isVirtualized = current.current.virtualize;
      for (const ch of changes) {
        if (ch.type === "dimensions" && ch.dimensions) {
          const prev = measuredSizesRef.current.get(ch.id);
          if (
            !isVirtualized ||
            !prev ||
            Math.abs(ch.dimensions.width - prev.width) > 2 ||
            Math.abs(ch.dimensions.height - prev.height) > 2
          ) {
            meaningfulResize = true;
          }
          measuredSizesRef.current.set(ch.id, { width: ch.dimensions.width, height: ch.dimensions.height });
        }
      }
      setNodes(previous => changes.applyTo(previous));
      if (meaningfulResize) setMeasurement(value => value + 1);
    },
    [setNodes],
  );

  useEffect(() => {
    if (!mapped.length) {
      setReady(true);
      return;
    }
    if ((!virtualize && !initialized) || !worker.current) return;
    if (nodes.length !== mapped.length) return;
    const sizeParts: string[] = [];
    const sizes: Sizes = {};
    for (let i = 0; i < mapped.length; i++) {
      const n = nodes[i];
      if (n?.id !== mapped[i].id) return;
      const w = n.measured?.width;
      const h = n.measured?.height;
      if (!w || !h) return;
      sizes[n.id] = { width: w, height: h };
      sizeParts.push(`${n.id}:${Math.round(w)}x${Math.round(h)}`);
    }
    const postKey = layoutSignature + "|" + sizeParts.join(",");
    if (lastPostedKeyRef.current === postKey) return;
    lastPostedKeyRef.current = postKey;
    setReady(false);
    const request: LayoutRequest = {
      revision: ++revision.current,
      sessionId: snapshot.sessionId,
      epoch: snapshot.epoch,
      mode,
      direction,
      input: visibleNodes,
      sizes,
      manualPositions: mode === "mindmap" ? manualPositions : undefined,
    };
    worker.current.postMessage(request);
  }, [mapped, nodes, initialized, virtualize, measurement, layoutSignature, mode, direction, snapshot.sessionId, snapshot.epoch, visibleNodes, manualPositions]);

  useEffect(() => {
    setNodes(previous => {
      let changed = false;
      const next = previous.map(node => {
        const nextSelected = node.id === selectedId;
        const nextMulti = multiSelectedSet.has(node.id);
        if (node.selected === nextSelected && node.draggable === canWrite && node.data.multiSelected === nextMulti) {
          return node;
        }
        changed = true;
        return {
          ...node,
          selected: nextSelected,
          draggable: canWrite,
          data: node.data.multiSelected === nextMulti ? node.data : { ...node.data, multiSelected: nextMulti },
        };
      });
      return changed ? next : previous;
    });
  }, [selectedId, multiSelectedSet, canWrite, setNodes]);

  const handleModeChange = useCallback(
    (nextMode: LayoutMode) => {
      if (nextMode === mode) return;
      setContextMenu(null);
      setNotice("");
      const oldMode = mode;
      const oldVp = flow.getViewport();
      viewportsRef.current[oldMode] = oldVp;
      restoredModeRef.current[nextMode] = false;
      setMode(nextMode);
      if (writable) {
        if (pendingWorkspaceTimerRef.current) {
          clearTimeout(pendingWorkspaceTimerRef.current);
          pendingWorkspaceTimerRef.current = null;
        }
        const cleanOld = {
          x: roundCoord(oldVp.x),
          y: roundCoord(oldVp.y),
          zoom: Math.round(oldVp.zoom * 10000) / 10000,
        };
        const viewState: WorkspaceViewState =
          oldMode === "tree"
            ? { tree: { ...cleanOld, direction } }
            : { mindmap: cleanOld };
        void queueWorkspacePersist({ defaultLayout: nextMode, viewState });
      }
    },
    [mode, direction, flow, writable, queueWorkspacePersist],
  );

  const handleDirectionChange = useCallback(
    (nextDirection: Direction) => {
      if (nextDirection === direction) return;
      setContextMenu(null);
      setNotice("");
      pendingFitRef.current = true;
      persistAfterFitRef.current = writable;
      setDirection(nextDirection);
      if (writable) {
        if (pendingWorkspaceTimerRef.current) {
          clearTimeout(pendingWorkspaceTimerRef.current);
          pendingWorkspaceTimerRef.current = null;
        }
        const vp = flow.getViewport();
        const cleanVp = {
          x: roundCoord(vp.x),
          y: roundCoord(vp.y),
          zoom: Math.round(vp.zoom * 10000) / 10000,
          direction: nextDirection,
        };
        void queueWorkspacePersist({ defaultLayout: "tree", viewState: { tree: cleanVp } });
      }
    },
    [direction, flow, writable, queueWorkspacePersist],
  );

  const handleViewportChange = useCallback(
    (nextViewport: Viewport) => {
      // Update DOM dataset and ref directly during pan/zoom to avoid 60fps React re-renders.
      syncViewportDom(nextViewport);
      viewportsRef.current[current.current.mode] = nextViewport;
    },
    [syncViewportDom],
  );

  const handleMoveEnd = useCallback(
    (event: MouseEvent | TouchEvent | null, nextViewport: Viewport) => {
      syncViewportDom(nextViewport);
      setViewport(nextViewport);
      viewportsRef.current[current.current.mode] = nextViewport;
      if (event && current.current.writable) {
        scheduleViewportPersist(current.current.mode, nextViewport, current.current.direction);
      }
    },
    [scheduleViewportPersist, syncViewportDom],
  );

  const snapNodesToBoxes = useCallback(() => {
    const positions = new Map(lastBoxesRef.current.map(box => [box.id, box]));
    setNodes(previous =>
      previous.map(node => {
        const box = positions.get(node.id);
        return box ? { ...node, position: { x: box.x, y: box.y } } : node;
      }),
    );
  }, [setNodes]);

  const handleNodeDragStart = useCallback((_: unknown, dragged: KnowledgeFlowNode) => {
    setContextMenu(null);
    dragStartRef.current = { id: dragged.id, x: dragged.position.x, y: dragged.position.y };
  }, []);

  const handleNodeDragStop = useCallback(
    (_: unknown, dragged: KnowledgeFlowNode) => {
      const start = dragStartRef.current;
      dragStartRef.current = null;
      const state = current.current;
      if (!state.canWrite) {
        snapNodesToBoxes();
        return;
      }

      if (state.mode === "tree") {
        const decision = evaluateTreeSiblingDrag(
          state.visibleNodes,
          lastBoxesRef.current,
          dragged.id,
          dragged.position,
          state.direction,
        );
        if (decision.kind === "noop") {
          snapNodesToBoxes();
          return;
        }
        if (decision.kind === "cross-parent") {
          snapNodesToBoxes();
          setNotice(decision.reason);
          return;
        }
        setNotice("");
        const sid = state.snapshot.sessionId;
        const runOrder = async () => {
          if (!current.current.writable || current.current.snapshot.sessionId !== sid) return;
          try {
            const updated = await invoke<Snapshot>("node_set_order", {
              sessionId: sid,
              parentId: decision.parentId,
              orders: decision.orders,
            });
            onSnapshot(updated);
          } catch (err) {
            snapNodesToBoxes();
            onError(normalizeError(err));
          }
        };
        writeChainRef.current = writeChainRef.current.then(runOrder, runOrder);
        return;
      }

      // Mindmap mode: free drag updates only viewState.mindmap (x, y, positionMode: "manual"), never folder hierarchy.
      if (start && Math.hypot(dragged.position.x - start.x, dragged.position.y - start.y) < 1) {
        return;
      }
      setNotice("");
      const x = roundCoord(dragged.position.x);
      const y = roundCoord(dragged.position.y);
      const updatedBoxes = lastBoxesRef.current.map(box =>
        box.id === dragged.id
          ? { ...box, x, y, side: (x + box.width / 2 < 0 ? "left" : "right") as "left" | "right" }
          : box
      );
      lastBoxesRef.current = updatedBoxes;
      setEdges(
        mapEdges(
          state.visibleNodes,
          { boxes: updatedBoxes, algorithm: "d3-hierarchy", durationMs: 0 },
          "mindmap",
          state.direction,
          state.visibleStyles,
        ),
      );
      setManualPositions(prev => ({ ...prev, [dragged.id]: { x, y } }));
      void persistNodeViews([{ nodeId: dragged.id, mindmap: { x, y, positionMode: "manual" } }]);
    },
    [snapNodesToBoxes, onSnapshot, onError, persistNodeViews],
  );

  const confirmAutoRelayout = useCallback(() => {
    setRelayoutConfirmOpen(false);
    setNotice("");
    const state = current.current;
    if (!state.canWrite) return;
    const manualIds = state.snapshot.nodes
      .filter(n => n.viewState?.mindmap?.positionMode === "manual" || Boolean(state.manualPositions[n.nodeId]))
      .map(n => n.nodeId);
    setManualPositions({});
    pendingFitRef.current = true;
    persistAfterFitRef.current = true;
    if (manualIds.length > 0) {
      void persistNodeViews(manualIds.map(nodeId => ({ nodeId, mindmap: { positionMode: "auto" } })));
    } else {
      void applyProgrammaticViewport(() => flow.fitView({ padding: 0.22, duration: 0 }), true);
    }
  }, [persistNodeViews, applyProgrammaticViewport, flow]);

  const handleNodeContextMenu = useCallback(
    (event: React.MouseEvent, rfNode: KnowledgeFlowNode) => {
      event.preventDefault();
      onSelect(rfNode.id);
      const rect = surfaceRef.current?.getBoundingClientRect();
      const rawX = rect ? event.clientX - rect.left : event.clientX;
      const rawY = rect ? event.clientY - rect.top : event.clientY;
      const maxX = rect ? Math.max(8, rect.width - 210) : rawX;
      const maxY = rect ? Math.max(8, rect.height - 320) : rawY;
      setContextMenu({
        nodeId: rfNode.id,
        x: Math.min(Math.max(8, rawX), maxX),
        y: Math.min(Math.max(8, rawY), maxY),
      });
    },
    [onSelect],
  );

  const menuDto: NodeDto | undefined = contextMenu
    ? subgraph.forest.byId.get(contextMenu.nodeId)
    : undefined;
  const menuDescendantCount = menuDto ? subgraph.descendantCounts.get(menuDto.nodeId) ?? 0 : 0;

  async function submitActionDialog(event: React.FormEvent) {
    event.preventDefault();
    if (!actionDialog || submittingDialog) return;
    setSubmittingDialog(true);
    try {
      let ok = false;
      if (actionDialog.kind === "create") {
        ok = await onNodeAction({
          kind: "create",
          parentId: actionDialog.parentId,
          name: actionDialog.name,
          nodeKind: actionDialog.nodeKind,
        });
      } else if (actionDialog.kind === "rename") {
        ok = await onNodeAction({
          kind: "rename",
          nodeId: actionDialog.nodeId,
          name: actionDialog.name,
        });
      } else if (actionDialog.kind === "move") {
        ok = await onNodeAction({
          kind: "move",
          nodeId: actionDialog.nodeId,
          parentId: actionDialog.targetParentId || null,
        });
      } else if (actionDialog.kind === "delete") {
        ok = await onNodeAction({
          kind: "trash",
          nodeId: actionDialog.nodeId,
        });
      }
      if (ok) setActionDialog(null);
    } finally {
      setSubmittingDialog(false);
    }
  }

  return (
    <div className="knowledge-tree" data-testid="knowledge-tree">
      <div className="canvas-toolbar">
        <LayoutSwitcher
          mode={mode}
          direction={direction}
          writable={canWrite}
          manualCount={manualCount}
          onMode={handleModeChange}
          onDirection={handleDirectionChange}
          onAutoRelayout={() => setRelayoutConfirmOpen(true)}
        />
        <div className="canvas-actions">
          {selectedIds.length > 1 && (
            <span className="multi-select-pill" data-testid="multi-select-indicator">
              已多选 {selectedIds.length} 节点
              <button type="button" data-testid="clear-multi-select" onClick={onClearMultiSelect} aria-label="清空多选">
                ×
              </button>
            </span>
          )}
          <button type="button" data-testid="fit-all" title="适配全部 (Ctrl+0)" onClick={fitAll}>
            适配全部
          </button>
          <button
            type="button"
            data-testid="locate-selected"
            disabled={!selectedId || !ready}
            onClick={() => locateNode(selectedId)}
          >
            定位选中
          </button>
          <button
            type="button"
            data-testid="zoom-in"
            aria-label="放大画布"
            onClick={() => void applyProgrammaticViewport(() => flow.zoomIn({ duration: 0 }), true)}
          >
            ＋
          </button>
          <button
            type="button"
            data-testid="zoom-out"
            aria-label="缩小画布"
            onClick={() => void applyProgrammaticViewport(() => flow.zoomOut({ duration: 0 }), true)}
          >
            －
          </button>
        </div>
      </div>

      {notice && (
        <div className="canvas-notice" data-testid="canvas-notice" role="status">
          <span>{notice}</span>
          <button type="button" className="notice-close" onClick={() => setNotice("")} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}

      <div className="flow-surface" data-testid="flow-surface" ref={surfaceRef}>
        <ReactFlow<KnowledgeFlowNode>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onlyRenderVisibleElements={virtualize}
          nodesDraggable={canWrite}
          nodesConnectable={false}
          edgesReconnectable={false}
          deleteKeyCode={null}
          minZoom={0.08}
          maxZoom={2}
          onNodeClick={(event, node) => {
            setContextMenu(null);
            onSelect(node.id, event.ctrlKey || event.metaKey || event.shiftKey);
          }}
          onNodeContextMenu={handleNodeContextMenu}
          onNodeDragStart={handleNodeDragStart}
          onNodeDragStop={handleNodeDragStop}
          onPaneClick={() => {
            setContextMenu(null);
            onSelect("");
          }}
          onViewportChange={handleViewportChange}
          onMoveEnd={handleMoveEnd}
          zoomOnScroll
          panOnDrag
        >
          <Background gap={24} size={1} />
          <Controls
            showInteractive={false}
            onZoomIn={() => void applyProgrammaticViewport(() => {}, true)}
            onZoomOut={() => void applyProgrammaticViewport(() => {}, true)}
            onFitView={() => void applyProgrammaticViewport(() => {}, true)}
          />
          {mode === "mindmap" && (
            <ViewportPortal>
              <div className="workspace-origin">
                Workspace<span>{snapshot.workspace.workspaceName}</span>
              </div>
            </ViewportPortal>
          )}
        </ReactFlow>

        {!snapshot.nodes.length && (
          <div className="canvas-empty">使用左侧操作创建 Category 或 Topic</div>
        )}

        {contextMenu && menuDto && (
          <div
            className="canvas-context-menu"
            data-testid="node-context-menu"
            role="menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onClick={e => e.stopPropagation()}
          >
            <div className="context-menu-title">{menuDto.title}</div>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-locate"
              onClick={() => {
                setContextMenu(null);
                locateNode(menuDto.nodeId);
              }}
            >
              定位节点
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-expand-all"
              disabled={menuDescendantCount === 0}
              onClick={() => {
                setContextMenu(null);
                const ids = subtreeCollapsibleIds(snapshot.nodes, menuDto.nodeId);
                setCollapsedForNodes(mode, ids, false);
              }}
            >
              展开全部
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-collapse-all"
              disabled={menuDescendantCount === 0}
              onClick={() => {
                setContextMenu(null);
                const ids = subtreeCollapsibleIds(snapshot.nodes, menuDto.nodeId);
                setCollapsedForNodes(mode, ids, true);
              }}
            >
              折叠全部
            </button>
            <hr />
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-edit-style"
              disabled={!canWrite}
              onClick={() => {
                setContextMenu(null);
                onOpenStyleEditor(menuDto.nodeId);
              }}
            >
              修改样式
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-add-category"
              disabled={!canWrite || menuDto.nodeKind === "topic"}
              onClick={() => {
                setContextMenu(null);
                setActionDialog({
                  kind: "create",
                  parentId: menuDto.nodeId,
                  parentPath: menuDto.relativePath,
                  nodeKind: "category",
                  name: "",
                });
              }}
            >
              新增子分类 (Category)
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-add-topic"
              disabled={!canWrite}
              onClick={() => {
                setContextMenu(null);
                setActionDialog({
                  kind: "create",
                  parentId: menuDto.nodeId,
                  parentPath: menuDto.relativePath,
                  nodeKind: "topic",
                  name: "",
                });
              }}
            >
              新增子主题 (Topic)
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-rename"
              disabled={!canWrite}
              onClick={() => {
                setContextMenu(null);
                setActionDialog({
                  kind: "rename",
                  nodeId: menuDto.nodeId,
                  currentTitle: menuDto.title,
                  name: menuDto.title,
                });
              }}
            >
              重命名
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-move"
              disabled={!canWrite}
              onClick={() => {
                setContextMenu(null);
                setActionDialog({
                  kind: "move",
                  nodeId: menuDto.nodeId,
                  nodePath: menuDto.relativePath,
                  nodeKind: menuDto.nodeKind,
                  targetParentId: menuDto.parentId ?? "",
                });
              }}
            >
              移动到…
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="ctx-change-kind"
              disabled={!canWrite}
              onClick={() => {
                setContextMenu(null);
                void onNodeAction({
                  kind: "changeKind",
                  nodeId: menuDto.nodeId,
                  nodeKind: menuDto.nodeKind === "category" ? "topic" : "category",
                });
              }}
            >
              {menuDto.nodeKind === "category" ? "修改类型为 Topic" : "修改类型为 Category"}
            </button>
            <button
              type="button"
              role="menuitem"
              className="danger"
              data-testid="ctx-delete"
              disabled={!canWrite}
              onClick={() => {
                setContextMenu(null);
                setActionDialog({
                  kind: "delete",
                  nodeId: menuDto.nodeId,
                  nodePath: menuDto.relativePath,
                });
              }}
            >
              删除（移入回收）
            </button>
          </div>
        )}

        {relayoutConfirmOpen && (
          <div className="canvas-modal-backdrop" role="presentation">
            <div className="canvas-modal" role="dialog" aria-modal="true" data-testid="relayout-confirm-dialog">
              <h3>确认重新自动排布</h3>
              <p>
                此操作会影响当前思维导图视图的手动位置，将把所有手动定位节点（当前 {manualCount} 个）重置为自动布局位置并重新排布。
                不会修改实际目录结构、节点样式或树形布局状态。
              </p>
              <div className="canvas-modal-actions">
                <button type="button" data-testid="relayout-confirm" onClick={confirmAutoRelayout}>
                  确认重新排布
                </button>
                <button type="button" className="secondary" data-testid="relayout-cancel" onClick={() => setRelayoutConfirmOpen(false)}>
                  取消
                </button>
              </div>
            </div>
          </div>
        )}

        {actionDialog && (
          <div className="canvas-modal-backdrop" role="presentation">
            <form className="canvas-modal" role="dialog" aria-modal="true" data-testid="canvas-action-dialog" onSubmit={submitActionDialog}>
              {actionDialog.kind === "create" && (
                <>
                  <h3>新增{actionDialog.nodeKind === "category" ? "子分类 (Category)" : "子主题 (Topic)"}</h3>
                  <p>父级目录：{actionDialog.parentPath}</p>
                  <label>
                    节点名称
                    <input
                      autoFocus
                      data-testid="canvas-dialog-input"
                      value={actionDialog.name}
                      onChange={e => setActionDialog({ ...actionDialog, name: e.target.value })}
                    />
                  </label>
                </>
              )}
              {actionDialog.kind === "rename" && (
                <>
                  <h3>重命名节点</h3>
                  <p>当前名称：{actionDialog.currentTitle}</p>
                  <label>
                    新名称
                    <input
                      autoFocus
                      data-testid="canvas-dialog-input"
                      value={actionDialog.name}
                      onChange={e => setActionDialog({ ...actionDialog, name: e.target.value })}
                    />
                  </label>
                </>
              )}
              {actionDialog.kind === "move" && (
                <>
                  <h3>移动节点</h3>
                  <p>当前路径：{actionDialog.nodePath}（跨父移动统一由此执行）</p>
                  <label>
                    目标父级
                    <select
                      data-testid="canvas-dialog-select"
                      value={actionDialog.targetParentId}
                      onChange={e => setActionDialog({ ...actionDialog, targetParentId: e.target.value })}
                    >
                      <option value="">Workspace 根目录</option>
                      {(() => {
                        const valid = snapshot.nodes.filter(
                          candidate =>
                            candidate.availability === "available" &&
                            candidate.nodeId !== actionDialog.nodeId &&
                            !candidate.relativePath.startsWith(actionDialog.nodePath + "/") &&
                            (actionDialog.nodeKind === "topic" || candidate.nodeKind === "category"),
                        );
                        if (valid.length <= 300) {
                          return valid.map(candidate => (
                            <option key={candidate.nodeId} value={candidate.nodeId}>
                              {candidate.relativePath}
                            </option>
                          ));
                        }
                        const shown: NodeDto[] = [];
                        const seen = new Set<string>();
                        for (const c of valid) {
                          if (c.parentId === null || c.nodeId === actionDialog.targetParentId) {
                            if (!seen.has(c.nodeId)) { seen.add(c.nodeId); shown.push(c); }
                          }
                        }
                        for (const c of valid) {
                          if (shown.length >= 200) break;
                          if (!seen.has(c.nodeId)) { seen.add(c.nodeId); shown.push(c); }
                        }
                        return (
                          <>
                            {shown.map(candidate => (
                              <option key={candidate.nodeId} value={candidate.nodeId}>
                                {candidate.relativePath}
                              </option>
                            ))}
                            <option value="" disabled>已展示 {shown.length} / 共 {valid.length} 个候选目录</option>
                          </>
                        );
                      })()}
                    </select>
                  </label>
                </>
              )}
              {actionDialog.kind === "delete" && (
                <>
                  <h3>确认删除节点</h3>
                  <p>将「{actionDialog.nodePath}」及其全部子节点移入回收站？</p>
                </>
              )}
              <div className="canvas-modal-actions">
                <button type="submit" data-testid="canvas-dialog-confirm" disabled={submittingDialog}>
                  确认
                </button>
                <button
                  type="button"
                  className="secondary"
                  data-testid="canvas-dialog-cancel"
                  disabled={submittingDialog}
                  onClick={() => setActionDialog(null)}
                >
                  取消
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      <output
        ref={graphStateRef}
        className="graph-status"
        data-testid="graph-state"
        data-ready={ready ? "true" : "false"}
        data-mode={accepted?.mode ?? mode}
        data-direction={accepted?.direction ?? direction}
        data-algorithm={accepted?.algorithm ?? ""}
        data-node-count={nodes.length}
        data-total-node-count={snapshot.nodes.length}
        data-edge-count={edges.length}
        data-manual-count={manualCount}
        data-overlap-count={accepted?.overlapCount ?? 0}
        data-virtualized={virtualize ? "true" : "false"}
        data-viewport-x={viewport.x}
        data-viewport-y={viewport.y}
        data-zoom={viewport.zoom}
      >
        {error ? (
          <span role="alert">{error}</span>
        ) : (
          `${nodes.length}/${snapshot.nodes.length} 可见节点 · ${edges.length} 连接 · ${ready ? (accepted?.algorithm ?? "空知识库") : "测量与布局中…"}`
        )}
        {accepted && <span> · {accepted.durationMs.toFixed(1)} ms</span>}
      </output>
    </div>
  );
}
