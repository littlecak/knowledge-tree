import type { Direction, LayoutMode } from "./layoutModel.ts";
export function LayoutSwitcher({ mode, direction, onMode, onDirection }: {
  mode: LayoutMode; direction: Direction; onMode: (mode: LayoutMode) => void; onDirection: (direction: Direction) => void;
}) {
  return <div className="layout-switcher" aria-label="知识树布局">
    <button data-testid="layout-tree" aria-pressed={mode === "tree"} onClick={() => onMode("tree")}>树形布局</button>
    <button data-testid="layout-mindmap" aria-pressed={mode === "mindmap"} onClick={() => onMode("mindmap")}>思维导图</button>
    {mode === "tree" && <select aria-label="树形方向" data-testid="tree-direction" value={direction} onChange={e => onDirection(e.target.value as Direction)}><option value="TB">自上而下</option><option value="LR">从左向右</option></select>}
  </div>;
}
