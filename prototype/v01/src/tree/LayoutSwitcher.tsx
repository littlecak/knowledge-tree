import type { Direction, LayoutMode } from "./layoutModel.ts";

export function LayoutSwitcher({
  mode,
  direction,
  writable,
  manualCount,
  onMode,
  onDirection,
  onAutoRelayout,
}: {
  mode: LayoutMode;
  direction: Direction;
  writable: boolean;
  manualCount: number;
  onMode: (mode: LayoutMode) => void;
  onDirection: (direction: Direction) => void;
  onAutoRelayout: () => void;
}) {
  return (
    <div className="layout-switcher" aria-label="知识树布局">
      <button type="button" data-testid="layout-tree" aria-pressed={mode === "tree"} onClick={() => onMode("tree")}>
        树形布局
      </button>
      <button type="button" data-testid="layout-mindmap" aria-pressed={mode === "mindmap"} onClick={() => onMode("mindmap")}>
        思维导图
      </button>
      {mode === "tree" && (
        <select
          aria-label="树形方向"
          data-testid="tree-direction"
          value={direction}
          onChange={e => onDirection(e.target.value as Direction)}
        >
          <option value="TB">自上而下</option>
          <option value="LR">从左向右</option>
        </select>
      )}
      {mode === "mindmap" && (
        <button
          type="button"
          data-testid="mindmap-auto-relayout"
          disabled={!writable}
          title={writable ? "重置当前思维导图手动位置并重新自动排布" : "只读或非就绪会话禁止重新排布"}
          onClick={onAutoRelayout}
        >
          重新自动排布{manualCount > 0 ? ` (${manualCount})` : ""}
        </button>
      )}
    </div>
  );
}
