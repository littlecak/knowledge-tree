import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { KnowledgeFlowNode } from "./nodeMapper.ts";

const ACTIVE_HANDLES: ReadonlyArray<{ id: string; type: "target" | "source"; position: Position }> = [
  { id: "in-top", type: "target", position: Position.Top },
  { id: "out-bottom", type: "source", position: Position.Bottom },
  { id: "in-left", type: "target", position: Position.Left },
  { id: "out-left", type: "source", position: Position.Left },
  { id: "in-right", type: "target", position: Position.Right },
  { id: "out-right", type: "source", position: Position.Right },
];

export const KnowledgeNode = memo(function KnowledgeNode({ data, selected }: NodeProps<KnowledgeFlowNode>) {
  const { dto, visual: s, childCount, collapsed, hiddenDescendantCount, positionMode, multiSelected, onToggleCollapse } = data;
  const circle = s.shape === "circle";
  return (
    <div
      className={
        "knowledge-card " +
        (selected ? "is-selected" : "") +
        (multiSelected ? " is-multi-selected" : "") +
        (collapsed ? " is-collapsed" : "") +
        (circle ? " is-circle" : "")
      }
      data-node-id={dto.nodeId}
      data-kind={dto.nodeKind}
      data-parent-id={dto.parentId ?? ""}
      data-relative-path={dto.relativePath}
      data-collapsed={collapsed ? "true" : "false"}
      data-hidden-descendants={String(hiddenDescendantCount)}
      data-position-mode={positionMode}
      data-sort-order={String(dto.sortOrder)}
      data-shape={s.shape}
      data-edge-style={s.edgeStyle}
      data-edge-color={s.edgeColor}
      data-border-width={String(s.borderWidth)}
      data-font-size={String(s.fontSize)}
      data-font-weight={s.fontWeight}
      data-multi-selected={multiSelected ? "true" : "false"}
      title={dto.title}
      style={{
        minHeight: typeof s.height === "number" ? 0 : 78,
        background: s.backgroundColor,
        color: s.textColor,
        borderColor: s.borderColor,
        borderWidth: s.borderWidth,
        borderRadius: circle ? "50%" : s.shape === "rectangle" ? 0 : 10,
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
      }}
    >
      {ACTIVE_HANDLES.map(h => (
        <Handle key={h.id} id={h.id} type={h.type} position={h.position} isConnectable={false} />
      ))}
      <div className="knowledge-card-header">
        <span className={"kind-label " + dto.nodeKind}>
          {dto.nodeKind === "category" ? "领域 · Category" : "主题 · Topic"}
        </span>
        <div className="knowledge-card-badges">
          {positionMode === "manual" && (
            <span className="manual-pin" data-testid="node-manual-badge" title="思维导图手动位置">
              手动
            </span>
          )}
          {childCount > 0 && (
            <button
              type="button"
              className="collapse-toggle nodrag nopan"
              data-testid="node-collapse-toggle"
              aria-label={collapsed ? "展开子节点" : "折叠子节点"}
              aria-expanded={!collapsed}
              title={collapsed ? `展开已折叠的 ${hiddenDescendantCount} 个后代节点` : "折叠子分支"}
              onMouseDown={e => e.stopPropagation()}
              onClick={e => {
                e.stopPropagation();
                onToggleCollapse?.(dto.nodeId);
              }}
            >
              <span>{collapsed ? "▶" : "▼"}</span>
              {collapsed && hiddenDescendantCount > 0 && (
                <span className="collapsed-badge" data-testid="node-collapsed-count">
                  +{hiddenDescendantCount}
                </span>
              )}
            </button>
          )}
        </div>
      </div>
      <strong className="knowledge-title">{dto.title}</strong>
    </div>
  );
});
