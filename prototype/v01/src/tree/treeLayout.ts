import { graphlib, layout } from "@dagrejs/dagre";
import type { NodeDto } from "../types.ts";
import { makeForest, type Direction, type Sizes, type LayoutResult } from "./layoutModel.ts";

export function treeLayout(input: readonly NodeDto[], sizes: Sizes, direction: Direction = "TB"): LayoutResult {
  const start = performance.now(), forest = makeForest(input);
  const graph = new graphlib.Graph().setGraph({ rankdir: direction, nodesep: 44, ranksep: 90, marginx: 20, marginy: 20 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const dto of forest.ordered) graph.setNode(dto.nodeId, { ...sizes[dto.nodeId] });
  for (const dto of forest.ordered) if (dto.parentId && forest.byId.has(dto.parentId)) graph.setEdge(dto.parentId, dto.nodeId);
  const constraints = [...forest.children.values()].flatMap(list => list.slice(1).map((dto, i) => ({ left: list[i].nodeId, right: dto.nodeId })));
  layout(graph, { disableOptimalOrderHeuristic: true, constraints });
  return {
    algorithm: "dagre", durationMs: performance.now() - start,
    boxes: forest.ordered.map(dto => {
      const p = graph.node(dto.nodeId), size = sizes[dto.nodeId];
      return { id: dto.nodeId, x: Number(p.x) - size.width / 2, y: Number(p.y) - size.height / 2, ...size, side: "right" };
    }),
  };
}
