import type { NodeDto } from "../types.ts";
import type { Direction, LayoutMode, Sizes, LayoutResult } from "./layoutModel.ts";
import { treeLayout } from "./treeLayout.ts";
import { mindMapLayout } from "./mindMapLayout.ts";

export type LayoutRequest = { revision: number; sessionId: string; epoch: number; mode: LayoutMode; direction: Direction; input: NodeDto[]; sizes: Sizes };
export type LayoutReply = Pick<LayoutRequest, "revision" | "sessionId" | "epoch" | "mode" | "direction"> & { result?: LayoutResult; error?: string };
self.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const request = event.data;
  const token = { revision: request.revision, sessionId: request.sessionId, epoch: request.epoch, mode: request.mode, direction: request.direction };
  try {
    const result = request.mode === "tree" ? treeLayout(request.input, request.sizes, request.direction) : mindMapLayout(request.input, request.sizes);
    self.postMessage({ ...token, result } satisfies LayoutReply);
  } catch (error) {
    self.postMessage({ ...token, error: String(error) } satisfies LayoutReply);
  }
};