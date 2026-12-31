import { hierarchy, tree } from "d3-hierarchy";
import type { NodeDto } from "../types.ts";
import { makeForest, type Sizes, type LayoutResult, type LayoutBox, type ManualPositions } from "./layoutModel.ts";

type Branch = { dto?: NodeDto; children: Branch[] };

const GRID_CELL = 256;

class SpatialGrid {
  private cells = new Map<string, LayoutBox[]>();
  public maxHeight = 80;
  public maxBottom = Number.NEGATIVE_INFINITY;

  insert(box: LayoutBox) {
    if (box.height > this.maxHeight) this.maxHeight = box.height;
    const bottom = box.y + box.height;
    if (bottom > this.maxBottom) this.maxBottom = bottom;
    const minCx = Math.floor(box.x / GRID_CELL);
    const maxCx = Math.floor((box.x + box.width) / GRID_CELL);
    const minCy = Math.floor(box.y / GRID_CELL);
    const maxCy = Math.floor(bottom / GRID_CELL);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = `${cx},${cy}`;
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(box);
      }
    }
  }

  collides(candidate: LayoutBox, gap = 20): boolean {
    const left = candidate.x - gap;
    const right = candidate.x + candidate.width + gap;
    const top = candidate.y - gap;
    const bottom = candidate.y + candidate.height + gap;
    const minCx = Math.floor(left / GRID_CELL);
    const maxCx = Math.floor(right / GRID_CELL);
    const minCy = Math.floor(top / GRID_CELL);
    const maxCy = Math.floor(bottom / GRID_CELL);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(`${cx},${cy}`);
        if (!bucket) continue;
        for (const other of bucket) {
          if (
            candidate.x < other.x + other.width + gap &&
            candidate.x + candidate.width + gap > other.x &&
            candidate.y < other.y + other.height + gap &&
            candidate.y + candidate.height + gap > other.y
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }
}

function placeWithoutOverlap(base: LayoutBox, grid: SpatialGrid): LayoutBox {
  if (!grid.collides(base)) return base;
  const maxOtherH = Math.max(grid.maxHeight, base.height);
  const stepY = Math.max(40, Math.min(base.height + 24, maxOtherH + 24));
  const stepX = Math.max(60, base.width + 44);
  const sign = base.side === "left" ? -1 : 1;
  for (let col = 0; col <= 10; col++) {
    const x = base.x + sign * col * stepX;
    for (let row = 0; row <= 60; row++) {
      const offsets = row === 0 ? [0] : [row * stepY, -row * stepY];
      for (const dy of offsets) {
        if (col === 0 && dy === 0) continue;
        const candidate: LayoutBox = {
          ...base,
          x,
          y: base.y + dy,
          side: x + base.width / 2 < 0 ? "left" : "right",
        };
        if (!grid.collides(candidate)) return candidate;
      }
    }
  }
  // Guaranteed fallback outside the bounding envelope of all placed boxes.
  const maxBottom = Number.isFinite(grid.maxBottom) ? Math.max(grid.maxBottom, base.y) : base.y;
  return {
    ...base,
    y: maxBottom + 32,
    side: base.x + base.width / 2 < 0 ? "left" : "right",
  };
}

export function mindMapLayout(
  input: readonly NodeDto[],
  sizes: Sizes,
  manualPositions?: Readonly<ManualPositions>,
): LayoutResult {
  const start = performance.now(), forest = makeForest(input), baseBoxes: LayoutBox[] = [];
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
      baseBoxes.push({ id, x: sign * centers.get(p.depth)! - size.width / 2, y: p.x - size.height / 2, ...size, side });
    }
  }

  const hasManual = manualPositions && forest.ordered.some(dto => Boolean(manualPositions[dto.nodeId]));
  if (!hasManual) {
    return { boxes: baseBoxes, algorithm: "d3-hierarchy", durationMs: performance.now() - start };
  }

  const baseById = new Map(baseBoxes.map(box => [box.id, box]));
  const grid = new SpatialGrid();
  const finalById = new Map<string, LayoutBox>();

  // Preserve manual positions untouched first.
  for (const dto of forest.ordered) {
    const manual = manualPositions[dto.nodeId];
    if (!manual) continue;
    const size = sizes[dto.nodeId];
    const box: LayoutBox = {
      id: dto.nodeId,
      x: manual.x,
      y: manual.y,
      ...size,
      side: manual.x + size.width / 2 < 0 ? "left" : "right",
    };
    grid.insert(box);
    finalById.set(dto.nodeId, box);
  }

  // Place auto nodes around fixed manual nodes without overlapping.
  for (const dto of forest.ordered) {
    if (finalById.has(dto.nodeId)) continue;
    const base = baseById.get(dto.nodeId)!;
    const resolved = placeWithoutOverlap(base, grid);
    grid.insert(resolved);
    finalById.set(dto.nodeId, resolved);
  }

  const boxes = forest.ordered.map(dto => finalById.get(dto.nodeId)!);
  return { boxes, algorithm: "d3-hierarchy", durationMs: performance.now() - start };
}
