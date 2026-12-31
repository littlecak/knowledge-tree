import type { Node, Edge } from "@xyflow/react";
import type { NodeDto } from "../types.ts";
import {
  computeVisibleSubgraph,
  makeForest,
  resolvePreorderStyles,
  type CollapsedMap,
  type Direction,
  type LayoutMode,
  type LayoutResult,
  type VisibleSubgraph,
  type VisualStyle,
} from "./layoutModel.ts";

export type KnowledgeData = {
  dto: NodeDto;
  visual: VisualStyle;
  childCount: number;
  descendantCount: number;
  collapsed: boolean;
  hiddenDescendantCount: number;
  positionMode: "auto" | "manual";
  multiSelected: boolean;
  onToggleCollapse?: (nodeId: string) => void;
};

export type KnowledgeFlowNode = Node<KnowledgeData, "knowledge">;

export type MapNodesOptions = {
  collapsed?: Readonly<CollapsedMap>;
  draggable?: boolean;
  mode?: LayoutMode;
  subgraph?: VisibleSubgraph;
  styles?: ReadonlyMap<string, VisualStyle>;
  existingPositions?: ReadonlyMap<string, { x: number; y: number }>;
  multiSelectedIds?: ReadonlySet<string>;
  onToggleCollapse?: (nodeId: string) => void;
};

export function mapNodes(input: readonly NodeDto[], options: MapNodesOptions = {}): KnowledgeFlowNode[] {
  const collapsed = options.collapsed ?? {};
  const mode = options.mode ?? "tree";
  const draggable = Boolean(options.draggable);
  const { visible, childCounts, descendantCounts, hiddenDescendantCounts } =
    options.subgraph ?? computeVisibleSubgraph(input, collapsed);
  // Visible subgraph is already in parent-before-child preorder and includes every ancestor
  // of every visible node, so resolving styles over `visible` is exact and O(visible).
  const styles = options.styles ?? resolvePreorderStyles(visible);

  return visible.map(dto => {
    const visual = styles.get(dto.nodeId)!;
    const position = options.existingPositions?.get(dto.nodeId) ?? { x: 0, y: 0 };
    const isCollapsed = Boolean(collapsed[dto.nodeId]) && (descendantCounts.get(dto.nodeId) ?? 0) > 0;
    const positionMode = mode === "mindmap" && dto.viewState?.mindmap?.positionMode === "manual" ? "manual" : "auto";
    const multiSelected = Boolean(options.multiSelectedIds?.has(dto.nodeId));
    const fixedHeight = visual.shape === "circle"
      ? visual.width
      : typeof visual.height === "number"
        ? visual.height
        : undefined;
    return {
      id: dto.nodeId,
      type: "knowledge",
      position,
      data: {
        dto,
        visual,
        childCount: childCounts.get(dto.nodeId) ?? 0,
        descendantCount: descendantCounts.get(dto.nodeId) ?? 0,
        collapsed: isCollapsed,
        hiddenDescendantCount: hiddenDescendantCounts.get(dto.nodeId) ?? 0,
        positionMode,
        multiSelected,
        onToggleCollapse: options.onToggleCollapse,
      },
      draggable,
      connectable: false,
      deletable: false,
      style: { width: visual.width, ...(fixedHeight !== undefined ? { height: fixedHeight } : {}) },
    };
  });
}

export function mapEdges(
  input: readonly NodeDto[],
  result: LayoutResult,
  mode: LayoutMode,
  direction: Direction,
  precomputedStyles?: ReadonlyMap<string, VisualStyle>,
): Edge[] {
  const forest = makeForest(input);
  const styles = precomputedStyles ?? resolvePreorderStyles(forest.ordered);
  const boxes = new Map(result.boxes.map(box => [box.id, box]));
  return forest.ordered.filter(dto => dto.parentId && forest.byId.has(dto.parentId)).map(dto => {
    const style = styles.get(dto.nodeId)!;
    const childBox = boxes.get(dto.nodeId);
    const parentBox = boxes.get(dto.parentId!);
    const left = mode === "mindmap" && parentBox && childBox
      ? childBox.x + childBox.width / 2 < parentBox.x + parentBox.width / 2
      : childBox?.side === "left";
    const out = mode === "mindmap" ? (left ? "left" : "right") : direction === "TB" ? "bottom" : "right";
    const into = mode === "mindmap" ? (left ? "right" : "left") : direction === "TB" ? "top" : "left";
    return {
      id: JSON.stringify([dto.parentId, dto.nodeId]),
      source: dto.parentId!,
      target: dto.nodeId,
      sourceHandle: "out-" + out,
      targetHandle: "in-" + into,
      deletable: false,
      data: { edgeStyle: style.edgeStyle, edgeColor: style.edgeColor },
      type: style.edgeStyle === "straight" ? "straight" : style.edgeStyle === "curve" ? "default" : "smoothstep",
      style: { stroke: style.edgeColor, strokeWidth: 1.6 },
    };
  });
}
