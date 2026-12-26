import { hierarchy, tree } from "d3-hierarchy";
import type { NodeDto } from "../types.ts";
import { makeForest, type Sizes, type LayoutResult, type LayoutBox } from "./layoutModel.ts";

type Branch = { dto?: NodeDto; children: Branch[] };
export function mindMapLayout(input: readonly NodeDto[], sizes: Sizes): LayoutResult {
  const start = performance.now(), forest = makeForest(input), boxes: LayoutBox[] = [];
  function branch(dto: NodeDto): Branch {
    return { dto, children: (forest.children.get(dto.nodeId) ?? []).map(branch) };
  }
  const maxHeight = Math.max(80, ...input.map(n => sizes[n.nodeId].height));
  for (const side of ["right", "left"] as const) {
    const roots = forest.roots.filter((_, index) => index % 2 === (side === "right" ? 0 : 1));
    if (!roots.length) continue;
    // Virtual Workspace root exists ONLY inside d3 hierarchy, never in NodeDto/React Flow/files.
    const root = hierarchy<Branch>({ children: roots.map(branch) }, d => d.children);
    const positioned = tree<Branch>().nodeSize([maxHeight + 44, 1]).separation(() => 1)(root);
    const layerWidths = new Map<number, number>();
    for (const p of positioned.descendants()) if (p.data.dto) {
      layerWidths.set(p.depth, Math.max(layerWidths.get(p.depth) ?? 0, sizes[p.data.dto.nodeId].width));
    }
    const centers = new Map<number, number>();
    for (let depth = 1; depth <= positioned.height; depth++) {
      const width = layerWidths.get(depth) ?? 0, previous = layerWidths.get(depth - 1) ?? 0;
      centers.set(depth, depth === 1 ? 160 + width / 2 : centers.get(depth - 1)! + previous / 2 + 100 + width / 2);
    }
    for (const p of positioned.descendants()) if (p.data.dto) {
      const id = p.data.dto.nodeId, size = sizes[id], sign = side === "right" ? 1 : -1;
      boxes.push({ id, x: sign * centers.get(p.depth)! - size.width / 2, y: p.x - size.height / 2, ...size, side });
    }
  }
  return { boxes, algorithm: "d3-hierarchy", durationMs: performance.now() - start };
}
