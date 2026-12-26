import type { NodeDto } from "../types.ts";

export type LayoutMode = "tree" | "mindmap";
export type Direction = "TB" | "LR";
export type Side = "left" | "right" | "top" | "bottom";
export type Size = { width: number; height: number };
export type Sizes = Record<string, Size>;
export type LayoutBox = Size & { id: string; x: number; y: number; side: "left" | "right" };
export type LayoutResult = { boxes: LayoutBox[]; algorithm: string; durationMs: number };
export type VisualStyle = {
  width: number; height: number | "auto"; backgroundColor: string; textColor: string;
  borderColor: string; borderWidth: number; fontSize: number; fontWeight: "normal" | "bold";
  shape: "rectangle" | "rounded" | "circle"; edgeColor: string; edgeStyle: "straight" | "curve" | "step";
};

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

export function resolveStyles(input: readonly NodeDto[]) {
  const forest = makeForest(input);
  const resolved = new Map<string, VisualStyle>();
  const defaultsForChildren = new Map<string, Record<string, unknown>>();
  const defaults: VisualStyle = {
    width: 220, height: "auto", backgroundColor: "#FFFFFF", textColor: "#20344B",
    borderColor: "#204E87", borderWidth: 1, fontSize: 14, fontWeight: "normal",
    shape: "rounded", edgeColor: "#7792AC", edgeStyle: "step",
  };
  for (const dto of forest.ordered) {
    const extended = dto as NodeDto & { styleInheritance?: "parent" | "none"; childStyleDefaults?: Record<string, unknown> };
    const inherited = extended.styleInheritance === "none" ? {} : defaultsForChildren.get(dto.parentId ?? "") ?? {};
    const style = { ...defaults, ...inherited, ...dto.style } as VisualStyle;
    if (typeof style.width !== "number") style.width = defaults.width;
    if (style.shape === "circle") {
      style.width = Math.max(style.width, typeof style.height === "number" ? style.height : style.width);
      style.height = style.width;
    }
    resolved.set(dto.nodeId, style);
    defaultsForChildren.set(dto.nodeId, { ...inherited, ...extended.childStyleDefaults });
  }
  return resolved;
}

export function estimateSizes(input: readonly NodeDto[]): Sizes {
  const styles = resolveStyles(input);
  return Object.fromEntries(input.map(dto => {
    const s = styles.get(dto.nodeId)!;
    const lines = Math.max(1, Math.ceil(dto.title.length * s.fontSize / Math.max(1, s.width - 28)));
    return [dto.nodeId, { width: s.width, height: typeof s.height === "number" ? s.height : 56 + lines * s.fontSize * 1.4 }];
  }));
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
