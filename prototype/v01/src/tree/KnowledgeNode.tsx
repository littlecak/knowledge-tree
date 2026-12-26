import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { KnowledgeFlowNode } from "./nodeMapper.ts";

const sides = { top: Position.Top, right: Position.Right, bottom: Position.Bottom, left: Position.Left };
export const KnowledgeNode = memo(function KnowledgeNode({ data, selected }: NodeProps<KnowledgeFlowNode>) {
  const { dto, visual: s } = data;
  return <div className={"knowledge-card " + (selected ? "is-selected" : "")}
    data-node-id={dto.nodeId} data-kind={dto.nodeKind} data-parent-id={dto.parentId ?? ""} data-relative-path={dto.relativePath} title={dto.title}
    style={{ minHeight: typeof s.height === "number" ? 0 : 78, background: s.backgroundColor, color: s.textColor, borderColor: s.borderColor, borderWidth: s.borderWidth,
      borderRadius: s.shape === "circle" ? "50%" : s.shape === "rectangle" ? 0 : 10,
      fontSize: s.fontSize, fontWeight: s.fontWeight }}>
    {Object.entries(sides).flatMap(([side, position]) => [
      <Handle key={"in-" + side} id={"in-" + side} type="target" position={position} isConnectable={false}/>,
      <Handle key={"out-" + side} id={"out-" + side} type="source" position={position} isConnectable={false}/>,
    ])}
    <span className={"kind-label " + dto.nodeKind}>{dto.nodeKind === "category" ? "领域 · Category" : "主题 · Topic"}</span>
    <strong className="knowledge-title">{dto.title}</strong>
  </div>;
});
