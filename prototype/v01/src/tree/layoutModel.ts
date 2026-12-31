import type { LayoutDirection, LayoutMode, NodeDto, NodeStyle } from "../types.ts";

export type { LayoutMode };
export type Direction = LayoutDirection;
export type Side = "left" | "right" | "top" | "bottom";
export type Size = { width: number; height: number };
export type Sizes = Record<string, Size>;
export type CollapsedMap = Record<string, boolean>;
export type ManualPositions = Record<string, { x: number; y: number }>;
export type LayoutBox = Size & { id: string; x: number; y: number; side: "left" | "right" };
export type LayoutResult = { boxes: LayoutBox[]; algorithm: string; durationMs: number; overlapCount?: number };
export type VisualStyle = {
  width: number; height: number | "auto"; backgroundColor: string; textColor: string;
  borderColor: string; borderWidth: number; fontSize: number; fontWeight: "normal" | "bold";
  shape: "rectangle" | "rounded" | "circle"; edgeColor: string; edgeStyle: "straight" | "curve" | "step";
};
export type StyleField = keyof NodeStyle;
export type StyleSource = "self" | "parent" | "default";
export type ResolvedStyleDetail = {
  visual: VisualStyle;
  sources: Record<StyleField, StyleSource>;
  inherited: NodeStyle;
};

export const STYLE_FIELDS: readonly StyleField[] = [
  "width",
  "height",
  "backgroundColor",
  "textColor",
  "borderColor",
  "borderWidth",
  "fontSize",
  "fontWeight",
  "shape",
  "edgeColor",
  "edgeStyle",
];

export const APPEARANCE_STYLE_FIELDS: readonly StyleField[] = [
  "backgroundColor",
  "textColor",
  "borderColor",
  "borderWidth",
  "fontSize",
  "fontWeight",
  "shape",
  "edgeColor",
  "edgeStyle",
];

export const DEFAULT_VISUAL_STYLE: VisualStyle = {
  width: 220,
  height: "auto",
  backgroundColor: "#FFFFFF",
  textColor: "#20344B",
  borderColor: "#204E87",
  borderWidth: 1,
  fontSize: 14,
  fontWeight: "normal",
  shape: "rounded",
  edgeColor: "#7792AC",
  edgeStyle: "step",
};

export type VisibleSubgraph = {
  forest: ReturnType<typeof makeForest>;
  visible: NodeDto[];
  childCounts: Map<string, number>;
  descendantCounts: Map<string, number>;
  hiddenDescendantCounts: Map<string, number>;
};

export type TreeDragDecision =
  | { kind: "noop" }
  | { kind: "cross-parent"; reason: string }
  | { kind: "reorder"; parentId: string | null; orders: { nodeId: string; sortOrder: number }[] };

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export function compareNodes(a: NodeDto, b: NodeDto) {
  return a.sortOrder - b.sortOrder || compareText(a.title.toLowerCase(), b.title.toLowerCase()) || compareText(a.nodeId, b.nodeId);
}

export function makeForest(input: readonly NodeDto[]) {
  const byId = new Map<string, NodeDto>();
  for (const dto of input) {
    if (byId.has(dto.nodeId)) throw new Error("重复 NodeId：" + dto.nodeId);
    byId.set(dto.nodeId, dto);
  }
  const children = new Map<string | null, NodeDto[]>();
  for (const dto of input) {
    const parent = dto.parentId && byId.has(dto.parentId) ? dto.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(dto); children.set(parent, list);
  }
  for (const list of children.values()) list.sort(compareNodes);
  const ordered: NodeDto[] = [];
  const seen = new Set<string>();
  function visit(node: NodeDto) {
    if (seen.has(node.nodeId)) throw new Error("知识结构出现循环：" + node.nodeId);
    seen.add(node.nodeId); ordered.push(node);
    for (const child of children.get(node.nodeId) ?? []) visit(child);
  }
  for (const root of children.get(null) ?? []) visit(root);
  if (ordered.length !== input.length) throw new Error("知识结构出现循环，不能自动布局");
  return { byId, children, ordered, roots: children.get(null) ?? [] };
}

export function extractCollapsed(input: readonly NodeDto[], mode: LayoutMode): CollapsedMap {
  const map: CollapsedMap = {};
  for (const dto of input) {
    const collapsed = mode === "tree" ? dto.viewState?.tree?.collapsed : dto.viewState?.mindmap?.collapsed;
    if (collapsed) map[dto.nodeId] = true;
  }
  return map;
}

export function extractManualPositions(input: readonly NodeDto[]): ManualPositions {
  const manual: ManualPositions = {};
  for (const dto of input) {
    const mm = dto.viewState?.mindmap;
    if (mm?.positionMode === "manual" && typeof mm.x === "number" && Number.isFinite(mm.x) && typeof mm.y === "number" && Number.isFinite(mm.y)) {
      manual[dto.nodeId] = { x: mm.x, y: mm.y };
    }
  }
  return manual;
}

export function computeVisibleSubgraph(input: readonly NodeDto[], collapsed: Readonly<CollapsedMap>): VisibleSubgraph {
  const forest = makeForest(input);
  const childCounts = new Map<string, number>();
  const descendantCounts = new Map<string, number>();
  const hiddenDescendantCounts = new Map<string, number>();

  function countDescendants(id: string): number {
    const list = forest.children.get(id) ?? [];
    childCounts.set(id, list.length);
    let total = 0;
    for (const child of list) total += 1 + countDescendants(child.nodeId);
    descendantCounts.set(id, total);
    return total;
  }
  for (const root of forest.roots) countDescendants(root.nodeId);

  const visible: NodeDto[] = [];
  function collect(dto: NodeDto) {
    visible.push(dto);
    const total = descendantCounts.get(dto.nodeId) ?? 0;
    const isCollapsed = Boolean(collapsed[dto.nodeId]) && total > 0;
    hiddenDescendantCounts.set(dto.nodeId, isCollapsed ? total : 0);
    if (isCollapsed) return;
    for (const child of forest.children.get(dto.nodeId) ?? []) collect(child);
  }
  for (const root of forest.roots) collect(root);

  return { forest, visible, childCounts, descendantCounts, hiddenDescendantCounts };
}

export function ancestorsOf(input: readonly NodeDto[], nodeId: string): string[] {
  const byId = new Map(input.map(dto => [dto.nodeId, dto]));
  const result: string[] = [];
  const seen = new Set<string>([nodeId]);
  let current = byId.get(nodeId);
  while (current?.parentId && byId.has(current.parentId) && !seen.has(current.parentId)) {
    seen.add(current.parentId);
    result.unshift(current.parentId);
    current = byId.get(current.parentId);
  }
  return result;
}

export function subtreeCollapsibleIds(input: readonly NodeDto[], rootId: string): string[] {
  const forest = makeForest(input);
  if (!forest.byId.has(rootId)) return [];
  const ids: string[] = [];
  function walk(id: string) {
    const list = forest.children.get(id) ?? [];
    if (list.length > 0) ids.push(id);
    for (const child of list) walk(child.nodeId);
  }
  walk(rootId);
  return ids;
}

export function evaluateTreeSiblingDrag(
  input: readonly NodeDto[],
  boxes: readonly LayoutBox[],
  draggedId: string,
  dropPosition: { x: number; y: number },
  direction: Direction,
): TreeDragDecision {
  const forest = makeForest(input);
  const dragged = forest.byId.get(draggedId);
  const boxMap = new Map(boxes.map(box => [box.id, box]));
  const draggedBox = boxMap.get(draggedId);
  if (!dragged || !draggedBox) return { kind: "noop" };

  const dx = dropPosition.x - draggedBox.x;
  const dy = dropPosition.y - draggedBox.y;
  if (Math.hypot(dx, dy) < 4) return { kind: "noop" };

  const parentKey = dragged.parentId && forest.byId.has(dragged.parentId) ? dragged.parentId : null;
  const siblings = forest.children.get(parentKey) ?? [];
  const dropRect = { x: dropPosition.x, y: dropPosition.y, width: draggedBox.width, height: draggedBox.height };
  const cx = dropRect.x + dropRect.width / 2;
  const cy = dropRect.y + dropRect.height / 2;
  const crossReason = "树形布局拖动仅支持调整同级排序，严禁跨父拖动；跨父移动请使用「移动到」命令。";

  for (const box of boxes) {
    if (box.id === draggedId) continue;
    const other = forest.byId.get(box.id);
    if (!other) continue;
    const otherParent = other.parentId && forest.byId.has(other.parentId) ? other.parentId : null;
    if (otherParent === parentKey) continue;
    const centerInside =
      cx >= box.x - 16 && cx <= box.x + box.width + 16 &&
      cy >= box.y - 16 && cy <= box.y + box.height + 16;
    const overlapW = Math.max(0, Math.min(dropRect.x + dropRect.width, box.x + box.width) - Math.max(dropRect.x, box.x));
    const overlapH = Math.max(0, Math.min(dropRect.y + dropRect.height, box.y + box.height) - Math.max(dropRect.y, box.y));
    const overlapArea = overlapW * overlapH;
    const minArea = Math.min(dropRect.width * dropRect.height, box.width * box.height);
    if (centerInside || (minArea > 0 && overlapArea / minArea >= 0.2)) {
      return { kind: "cross-parent", reason: crossReason };
    }
  }

  const siblingBoxes = siblings.map(s => boxMap.get(s.nodeId)).filter((b): b is LayoutBox => Boolean(b));
  if (siblingBoxes.length > 0) {
    if (direction === "TB") {
      const minY = Math.min(...siblingBoxes.map(b => b.y));
      const maxY = Math.max(...siblingBoxes.map(b => b.y + b.height));
      const bandCenter = (minY + maxY) / 2;
      const tolerance = Math.max(120, (maxY - minY) * 1.2 + 50);
      if (Math.abs(cy - bandCenter) > tolerance) {
        return { kind: "cross-parent", reason: crossReason };
      }
    } else {
      const minX = Math.min(...siblingBoxes.map(b => b.x));
      const maxX = Math.max(...siblingBoxes.map(b => b.x + b.width));
      const bandCenter = (minX + maxX) / 2;
      const tolerance = Math.max(150, (maxX - minX) * 1.2 + 60);
      if (Math.abs(cx - bandCenter) > tolerance) {
        return { kind: "cross-parent", reason: crossReason };
      }
    }
  }

  if (siblings.length <= 1) return { kind: "noop" };

  const scored = siblings.map((s, index) => {
    const b = boxMap.get(s.nodeId);
    const axis = s.nodeId === draggedId
      ? (direction === "TB" ? cx : cy)
      : b
        ? (direction === "TB" ? b.x + b.width / 2 : b.y + b.height / 2)
        : index * 1000;
    return { dto: s, index, axis };
  });
  scored.sort((a, b) => a.axis - b.axis || a.index - b.index);
  const changed = scored.some((item, index) => item.dto.nodeId !== siblings[index].nodeId);
  if (!changed) return { kind: "noop" };

  return {
    kind: "reorder",
    parentId: parentKey,
    orders: scored.map((item, index) => ({ nodeId: item.dto.nodeId, sortOrder: (index + 1) * 100 })),
  };
}

function computeVisualAndSources(own: NodeStyle, inherited: NodeStyle): ResolvedStyleDetail {
  const merged: NodeStyle = { ...DEFAULT_VISUAL_STYLE, ...inherited, ...own };
  const visual: VisualStyle = {
    width: typeof merged.width === "number" && Number.isFinite(merged.width) && merged.width > 0
      ? merged.width
      : DEFAULT_VISUAL_STYLE.width,
    height: typeof merged.height === "number" && Number.isFinite(merged.height) && merged.height > 0
      ? merged.height
      : "auto",
    backgroundColor: merged.backgroundColor ?? DEFAULT_VISUAL_STYLE.backgroundColor,
    textColor: merged.textColor ?? DEFAULT_VISUAL_STYLE.textColor,
    borderColor: merged.borderColor ?? DEFAULT_VISUAL_STYLE.borderColor,
    borderWidth: typeof merged.borderWidth === "number" && Number.isFinite(merged.borderWidth) && merged.borderWidth >= 0
      ? merged.borderWidth
      : DEFAULT_VISUAL_STYLE.borderWidth,
    fontSize: typeof merged.fontSize === "number" && Number.isFinite(merged.fontSize) && merged.fontSize > 0
      ? merged.fontSize
      : DEFAULT_VISUAL_STYLE.fontSize,
    fontWeight: merged.fontWeight ?? DEFAULT_VISUAL_STYLE.fontWeight,
    shape: merged.shape ?? DEFAULT_VISUAL_STYLE.shape,
    edgeColor: merged.edgeColor ?? DEFAULT_VISUAL_STYLE.edgeColor,
    edgeStyle: merged.edgeStyle ?? DEFAULT_VISUAL_STYLE.edgeStyle,
  };
  if (visual.shape === "circle") {
    const diameter = Math.max(visual.width, typeof visual.height === "number" ? visual.height : visual.width);
    visual.width = diameter;
    visual.height = diameter;
  }

  const sources = {} as Record<StyleField, StyleSource>;
  for (const field of STYLE_FIELDS) {
    if (own[field] !== undefined) sources[field] = "self";
    else if (inherited[field] !== undefined) sources[field] = "parent";
    else sources[field] = "default";
  }

  return { visual, sources, inherited };
}

/**
 * Resolves styles for a preorder list of nodes (where every ancestor precedes its descendants,
 * such as `VisibleSubgraph.visible` or `forest.ordered`) in O(nodes.length) without rebuilding a forest.
 */
export function resolvePreorderStyleDetails(ordered: readonly NodeDto[]): Map<string, ResolvedStyleDetail> {
  const details = new Map<string, ResolvedStyleDetail>();
  const defaultsForChildren = new Map<string, NodeStyle>();

  for (const dto of ordered) {
    const parentDefaults = dto.parentId ? defaultsForChildren.get(dto.parentId) ?? {} : {};
    const inherited: NodeStyle = dto.styleInheritance === "none" ? {} : { ...parentDefaults };
    const own: NodeStyle = dto.style ?? {};
    const detail = computeVisualAndSources(own, inherited);
    details.set(dto.nodeId, detail);
    defaultsForChildren.set(dto.nodeId, { ...inherited, ...(dto.childStyleDefaults ?? {}) });
  }
  return details;
}

export function resolvePreorderStyles(ordered: readonly NodeDto[]): Map<string, VisualStyle> {
  const details = resolvePreorderStyleDetails(ordered);
  const resolved = new Map<string, VisualStyle>();
  for (const [id, detail] of details) resolved.set(id, detail.visual);
  return resolved;
}

/**
 * Resolves a single node's style detail in O(depth) by walking only its ancestor chain,
 * avoiding full-workspace style resolution on 10,000+ node libraries.
 */
export function resolveNodeStyleDetail(
  input: readonly NodeDto[],
  nodeId: string,
  byId?: ReadonlyMap<string, NodeDto>,
): ResolvedStyleDetail | undefined {
  const lookup = byId ?? new Map(input.map(dto => [dto.nodeId, dto]));
  const target = lookup.get(nodeId);
  if (!target) return undefined;

  const chain: NodeDto[] = [target];
  const seen = new Set<string>([nodeId]);
  let cursor = target;
  while (cursor.parentId && lookup.has(cursor.parentId) && !seen.has(cursor.parentId)) {
    seen.add(cursor.parentId);
    const parent = lookup.get(cursor.parentId)!;
    chain.push(parent);
    cursor = parent;
  }
  chain.reverse();

  let parentDefaults: NodeStyle = {};
  let lastDetail: ResolvedStyleDetail | undefined;
  for (const dto of chain) {
    const inherited: NodeStyle = dto.styleInheritance === "none" ? {} : { ...parentDefaults };
    lastDetail = computeVisualAndSources(dto.style ?? {}, inherited);
    parentDefaults = { ...inherited, ...(dto.childStyleDefaults ?? {}) };
  }
  return lastDetail;
}

export function resolveStyleDetails(input: readonly NodeDto[]): Map<string, ResolvedStyleDetail> {
  const forest = makeForest(input);
  return resolvePreorderStyleDetails(forest.ordered);
}

export function resolveStyles(input: readonly NodeDto[]) {
  const details = resolveStyleDetails(input);
  const resolved = new Map<string, VisualStyle>();
  for (const [id, detail] of details) resolved.set(id, detail.visual);
  return resolved;
}

export function estimateNodeSize(dto: NodeDto, visual: VisualStyle): Size {
  if (visual.shape === "circle") {
    return { width: visual.width, height: visual.width };
  }
  const innerWidth = Math.max(24, visual.width - 28 - visual.borderWidth * 2);
  const lines = Math.max(1, Math.ceil(dto.title.length * visual.fontSize / innerWidth));
  const autoHeight = Math.max(78, 56 + lines * visual.fontSize * 1.45 + visual.borderWidth * 2);
  return { width: visual.width, height: typeof visual.height === "number" ? visual.height : autoHeight };
}

export function estimateSizes(input: readonly NodeDto[]): Sizes {
  const styles = resolveStyles(input);
  return Object.fromEntries(input.map(dto => [dto.nodeId, estimateNodeSize(dto, styles.get(dto.nodeId)!)]));
}

export function overlaps(boxes: readonly LayoutBox[]) {
  const pairs: string[][] = [];
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    if (a.x < b.x + b.width - 0.5 && a.x + a.width > b.x + 0.5 &&
        a.y < b.y + b.height - 0.5 && a.y + a.height > b.y + 0.5) pairs.push([a.id, b.id]);
  }
  return pairs;
}
