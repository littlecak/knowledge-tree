import type { Node, Edge } from "@xyflow/react";
import type { NodeDto } from "../types.ts";
import { makeForest, resolveStyles, type LayoutResult, type VisualStyle, type LayoutMode, type Direction } from "./layoutModel.ts";

export type KnowledgeData = { dto: NodeDto; visual: VisualStyle };
export type KnowledgeFlowNode = Node<KnowledgeData, "knowledge">;
export function mapNodes(input: readonly NodeDto[]): KnowledgeFlowNode[] {
  const forest = makeForest(input), styles = resolveStyles(input);
  return forest.ordered.map(dto => {
    const visual = styles.get(dto.nodeId)!;
    return {
      id: dto.nodeId, type: "knowledge", position: { x: 0, y: 0 },
      data: { dto, visual }, draggable: false, connectable: false, deletable: false,
      style: { width: visual.width, ...(typeof visual.height === "number" ? { height: visual.height } : {}) },
    };
  });
}
export function mapEdges(input: readonly NodeDto[], result: LayoutResult, mode: LayoutMode, direction: Direction): Edge[] {
  const forest = makeForest(input), styles = resolveStyles(input), boxes = new Map(result.boxes.map(box => [box.id, box]));
  return forest.ordered.filter(dto => dto.parentId && forest.byId.has(dto.parentId)).map(dto => {
    const style = styles.get(dto.nodeId)!, left = boxes.get(dto.nodeId)?.side === "left";
    const out = mode === "mindmap" ? left ? "left" : "right" : direction === "TB" ? "bottom" : "right";
    const into = mode === "mindmap" ? left ? "right" : "left" : direction === "TB" ? "top" : "left";
    return { id: JSON.stringify([dto.parentId, dto.nodeId]), source: dto.parentId!, target: dto.nodeId,
      sourceHandle: "out-" + out, targetHandle: "in-" + into, deletable: false,
      type: style.edgeStyle === "straight" ? "straight" : style.edgeStyle === "curve" ? "default" : "smoothstep",
      style: { stroke: style.edgeColor, strokeWidth: 1.6 },
    };
  });
}
