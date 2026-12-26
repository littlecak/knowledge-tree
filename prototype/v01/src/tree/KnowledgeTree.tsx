import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background, Controls, ReactFlow, ReactFlowProvider, ViewportPortal,
  useNodesInitialized, useNodesState, useReactFlow,
  type Edge, type OnNodesChange, type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { Snapshot } from "../types.ts";
import { mapEdges, mapNodes, type KnowledgeFlowNode } from "./nodeMapper.ts";
import { KnowledgeNode } from "./KnowledgeNode.tsx";
import { LayoutSwitcher } from "./LayoutSwitcher.tsx";
import type { Direction, LayoutMode, Sizes } from "./layoutModel.ts";
import type { LayoutRequest, LayoutReply } from "./layout.worker.ts";
import "./tree.css";

const nodeTypes = { knowledge: KnowledgeNode };
type Props = { snapshot: Snapshot; selectedId: string; onSelect: (id: string) => void };
export function KnowledgeTree(props: Props) {
  return <ReactFlowProvider><TreeCanvas {...props}/></ReactFlowProvider>;
}
function TreeCanvas({ snapshot, selectedId, onSelect }: Props) {
  const mapped = useMemo(() => mapNodes(snapshot.nodes), [snapshot.nodes]);
  const [nodes, setNodes] = useNodesState<KnowledgeFlowNode>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [mode, setMode] = useState<LayoutMode>("tree");
  const [direction, setDirection] = useState<Direction>("TB");
  const [measurement, setMeasurement] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [accepted, setAccepted] = useState<{ mode: LayoutMode; direction: Direction; algorithm: string; durationMs: number } | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 });
  const initialized = useNodesInitialized();
  const flow = useReactFlow<KnowledgeFlowNode>();
  const worker = useRef<Worker | null>(null);
  const revision = useRef(0);
  const current = useRef({ snapshot, mode, direction, selectedId });
  current.current = { snapshot, mode, direction, selectedId };

  useEffect(() => {
    const instance = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
    worker.current = instance;
    instance.onmessage = (event: MessageEvent<LayoutReply>) => {
      const reply = event.data, state = current.current;
      if (reply.revision !== revision.current || reply.sessionId !== state.snapshot.sessionId || reply.epoch !== state.snapshot.epoch || reply.mode !== state.mode || reply.direction !== state.direction) return;
      if (reply.error || !reply.result) { setError(reply.error ?? "布局失败"); setReady(false); return; }
      const result = reply.result;
      if (result.algorithm !== (state.mode === "tree" ? "dagre" : "d3-hierarchy")) return;
      const positions = new Map(result.boxes.map(box => [box.id, box]));
      setNodes(previous => previous.map(node => {
        const box = positions.get(node.id)!;
        return { ...node, position: { x: box.x, y: box.y }, selected: node.id === state.selectedId };
      }));
      setEdges(mapEdges(state.snapshot.nodes, result, state.mode, state.direction));
      setAccepted({ mode: state.mode, direction: state.direction, algorithm: result.algorithm, durationMs: result.durationMs });
      setError(""); setReady(true);
      requestAnimationFrame(() => void flow.fitView({ padding: 0.22, duration: 0 }));
    };
    instance.onerror = event => { setError(event.message); setReady(false); };
    return () => { instance.terminate(); worker.current = null; };
  }, [flow, setNodes]);

  useEffect(() => {
    revision.current++;
    setNodes(mapped); setEdges([]); setAccepted(null); setError("");
    setReady(mapped.length === 0);
  }, [mapped, setNodes]);

  const onNodesChange: OnNodesChange<KnowledgeFlowNode> = useCallback(changes => {
    setNodes(previous => changes.applyTo(previous));
    if (changes.getByType("dimensions").length) setMeasurement(value => value + 1);
  }, [setNodes]);

  useEffect(() => {
    if (!mapped.length) { setReady(true); return; }
    if (!initialized || !worker.current) return;
    const measured = flow.getNodes();
    if (measured.length !== mapped.length || measured.some(node => !node.measured?.width || !node.measured?.height)) return;
    const sizes: Sizes = Object.fromEntries(measured.map(node => [node.id, { width: node.measured!.width!, height: node.measured!.height! }]));
    setReady(false);
    const request: LayoutRequest = { revision: ++revision.current, sessionId: snapshot.sessionId, epoch: snapshot.epoch, mode, direction, input: snapshot.nodes, sizes };
    worker.current.postMessage(request);
  }, [mapped, initialized, measurement, mode, direction, snapshot.sessionId, snapshot.epoch, snapshot.nodes, flow]);

  useEffect(() => { setNodes(previous => previous.map(node => ({ ...node, selected: node.id === selectedId }))); }, [selectedId, setNodes]);

  function locate() {
    const node = flow.getNode(selectedId);
    if (node) void flow.setCenter(node.position.x + (node.measured?.width ?? 220) / 2, node.position.y + (node.measured?.height ?? 80) / 2, { zoom: 1, duration: 0 });
  }
  return <div className="knowledge-tree" data-testid="knowledge-tree">
    <div className="canvas-toolbar">
      <LayoutSwitcher mode={mode} direction={direction} onMode={setMode} onDirection={setDirection}/>
      <div className="canvas-actions">
        <button data-testid="fit-all" onClick={() => void flow.fitView({ padding: 0.22, duration: 0 })}>适配全部</button>
        <button data-testid="locate-selected" disabled={!selectedId || !ready} onClick={locate}>定位选中</button>
        <button data-testid="zoom-in" aria-label="放大画布" onClick={() => void flow.zoomIn({ duration: 0 })}>＋</button>
        <button data-testid="zoom-out" aria-label="缩小画布" onClick={() => void flow.zoomOut({ duration: 0 })}>－</button>
      </div>
    </div>
    <div className="flow-surface" data-testid="flow-surface">
      <ReactFlow<KnowledgeFlowNode> nodes={nodes} edges={edges} nodeTypes={nodeTypes}
        onNodesChange={onNodesChange} nodesDraggable={false} nodesConnectable={false}
        edgesReconnectable={false} deleteKeyCode={null} minZoom={0.08} maxZoom={2}
        onNodeClick={(_, node) => onSelect(node.id)} onPaneClick={() => onSelect("")}
        onViewportChange={setViewport} zoomOnScroll panOnDrag fitView>
        <Background gap={24} size={1}/>
        <Controls showInteractive={false}/>
        {mode === "mindmap" && <ViewportPortal><div className="workspace-origin">Workspace<span>{snapshot.workspace.workspaceName}</span></div></ViewportPortal>}
      </ReactFlow>
      {!snapshot.nodes.length && <div className="canvas-empty">使用左侧操作创建 Category 或 Topic</div>}
    </div>
    <output className="graph-status" data-testid="graph-state" data-ready={ready ? "true" : "false"}
      data-mode={accepted?.mode ?? mode} data-direction={accepted?.direction ?? direction} data-algorithm={accepted?.algorithm ?? ""}
      data-node-count={nodes.length} data-edge-count={edges.length}
      data-viewport-x={viewport.x} data-viewport-y={viewport.y} data-zoom={viewport.zoom}>
      {error ? <span role="alert">{error}</span> : `${nodes.length} 节点 · ${edges.length} 连接 · ${ready ? (accepted?.algorithm ?? "空知识库") : "测量与布局中…"}`}
      {accepted && <span> · {accepted.durationMs.toFixed(1)} ms</span>}
    </output>
  </div>;
}
