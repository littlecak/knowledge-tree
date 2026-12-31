import { memo, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  AppError,
  EdgeStyle,
  FontWeight,
  NodeDto,
  NodeShape,
  NodeStyle,
  Snapshot,
  StyleApplyResult,
  StyleInheritance,
} from "../types.ts";
import {
  APPEARANCE_STYLE_FIELDS,
  DEFAULT_VISUAL_STYLE,
  resolveNodeStyleDetail,
  STYLE_FIELDS,
  type StyleField,
  type StyleSource,
} from "./layoutModel.ts";

type Props = {
  snapshot: Snapshot;
  nodeMap?: ReadonlyMap<string, NodeDto>;
  node?: NodeDto;
  selectedIds: string[];
  writable: boolean;
  enabled: boolean;
  focusRequest: number;
  onSnapshot: (snapshot: Snapshot) => void;
  onError: (error: AppError) => void;
  onClearMultiSelect: () => void;
};

type FormDraft = {
  widthMode: "auto" | "fixed";
  widthPx: string;
  heightMode: "auto" | "fixed";
  heightPx: string;
  backgroundColor: string;
  textColor: string;
  borderColor: string;
  borderWidth: string;
  fontSize: string;
  fontWeight: FontWeight;
  shape: NodeShape;
  edgeColor: string;
  edgeStyle: EdgeStyle;
};

const SOURCE_LABELS: Record<StyleSource, string> = {
  self: "自身",
  parent: "继承父级",
  default: "默认",
};

function normalizeError(err: unknown): AppError {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    return err as AppError;
  }
  return { code: "UNKNOWN", message: String(err) };
}

function isHexColor(value: string): boolean {
  return /^#[0-9A-Fa-f]{6}$/.test(value);
}

function draftFromVisual(own: NodeStyle, inherited: NodeStyle, visual: typeof DEFAULT_VISUAL_STYLE): FormDraft {
  const widthFixed = typeof own.width === "number" ? own.width : own.width === "auto" ? undefined : typeof inherited.width === "number" ? inherited.width : undefined;
  const heightFixed = typeof own.height === "number" ? own.height : own.height === "auto" ? undefined : typeof inherited.height === "number" ? inherited.height : undefined;
  return {
    widthMode: widthFixed !== undefined ? "fixed" : "auto",
    widthPx: String(widthFixed ?? visual.width),
    heightMode: heightFixed !== undefined ? "fixed" : "auto",
    heightPx: String(heightFixed ?? (typeof visual.height === "number" ? visual.height : 100)),
    backgroundColor: visual.backgroundColor,
    textColor: visual.textColor,
    borderColor: visual.borderColor,
    borderWidth: String(visual.borderWidth),
    fontSize: String(visual.fontSize),
    fontWeight: visual.fontWeight,
    shape: visual.shape,
    edgeColor: visual.edgeColor,
    edgeStyle: visual.edgeStyle,
  };
}

function childDraftFromDefaults(defaults?: NodeStyle): FormDraft {
  const src = defaults ?? {};
  return {
    widthMode: typeof src.width === "number" ? "fixed" : "auto",
    widthPx: String(typeof src.width === "number" ? src.width : DEFAULT_VISUAL_STYLE.width),
    heightMode: typeof src.height === "number" ? "fixed" : "auto",
    heightPx: String(typeof src.height === "number" ? src.height : 100),
    backgroundColor: src.backgroundColor ?? DEFAULT_VISUAL_STYLE.backgroundColor,
    textColor: src.textColor ?? DEFAULT_VISUAL_STYLE.textColor,
    borderColor: src.borderColor ?? DEFAULT_VISUAL_STYLE.borderColor,
    borderWidth: String(src.borderWidth ?? DEFAULT_VISUAL_STYLE.borderWidth),
    fontSize: String(src.fontSize ?? DEFAULT_VISUAL_STYLE.fontSize),
    fontWeight: src.fontWeight ?? DEFAULT_VISUAL_STYLE.fontWeight,
    shape: src.shape ?? DEFAULT_VISUAL_STYLE.shape,
    edgeColor: src.edgeColor ?? DEFAULT_VISUAL_STYLE.edgeColor,
    edgeStyle: src.edgeStyle ?? DEFAULT_VISUAL_STYLE.edgeStyle,
  };
}

function buildPatchFromDraft(draft: FormDraft, fields: Iterable<StyleField>): { patch?: Record<string, unknown>; error?: string } {
  const patch: Record<string, unknown> = {};
  for (const field of fields) {
    if (field === "width") {
      if (draft.widthMode === "auto") patch.width = "auto";
      else {
        const value = Number(draft.widthPx);
        if (!Number.isFinite(value) || value <= 0) return { error: "节点宽度必须为大于 0 的数值" };
        patch.width = value;
      }
    } else if (field === "height") {
      if (draft.heightMode === "auto") patch.height = "auto";
      else {
        const value = Number(draft.heightPx);
        if (!Number.isFinite(value) || value <= 0) return { error: "节点高度必须为大于 0 的数值" };
        patch.height = value;
      }
    } else if (field === "backgroundColor" || field === "textColor" || field === "borderColor" || field === "edgeColor") {
      const value = draft[field].trim();
      if (!isHexColor(value)) return { error: `${field} 必须为 6 位 HEX 颜色（如 #204E87）` };
      patch[field] = value.toUpperCase();
    } else if (field === "borderWidth") {
      const value = Number(draft.borderWidth);
      if (!Number.isFinite(value) || value < 0) return { error: "边框宽度必须为大于等于 0 的数值" };
      patch.borderWidth = value;
    } else if (field === "fontSize") {
      const value = Number(draft.fontSize);
      if (!Number.isFinite(value) || value <= 0) return { error: "字体大小必须为大于 0 的数值" };
      patch.fontSize = value;
    } else if (field === "fontWeight") {
      patch.fontWeight = draft.fontWeight;
    } else if (field === "shape") {
      patch.shape = draft.shape;
    } else if (field === "edgeStyle") {
      patch.edgeStyle = draft.edgeStyle;
    }
  }
  return { patch };
}

export const StylePanel = memo(function StylePanel({
  snapshot,
  nodeMap,
  node,
  selectedIds,
  writable,
  enabled,
  focusRequest,
  onSnapshot,
  onError,
  onClearMultiSelect,
}: Props) {
  const canWrite = writable && enabled;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const lookup = useMemo(
    () => nodeMap ?? new Map(snapshot.nodes.map(n => [n.nodeId, n])),
    [nodeMap, snapshot.nodes],
  );
  const detail = useMemo(
    () => (node ? resolveNodeStyleDetail(snapshot.nodes, node.nodeId, lookup) : undefined),
    [snapshot.nodes, node, lookup],
  );
  const visual = detail?.visual ?? DEFAULT_VISUAL_STYLE;
  const sources = detail?.sources;

  const [draft, setDraft] = useState<FormDraft>(() => draftFromVisual(node?.style ?? {}, detail?.inherited ?? {}, visual));
  const [dirtyFields, setDirtyFields] = useState<Set<StyleField>>(() => new Set());
  const [childDraft, setChildDraft] = useState<FormDraft>(() => childDraftFromDefaults(node?.childStyleDefaults));
  const [dirtyChildFields, setDirtyChildFields] = useState<Set<StyleField>>(() => new Set());
  const [copiedStyle, setCopiedStyle] = useState<{ sourceTitle: string; style: NodeStyle } | null>(null);
  const [includeDimensions, setIncludeDimensions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [batchResult, setBatchResult] = useState<StyleApplyResult | null>(null);
  const [childDefaultsOpen, setChildDefaultsOpen] = useState(false);

  const nodeSyncKey = node
    ? `${node.nodeId}:${JSON.stringify(node.style)}:${node.styleInheritance ?? ""}:${JSON.stringify(node.childStyleDefaults ?? null)}:${JSON.stringify(visual)}`
    : "";

  useEffect(() => {
    if (!node) return;
    setDraft(draftFromVisual(node.style ?? {}, detail?.inherited ?? {}, visual));
    setDirtyFields(new Set());
    setChildDraft(childDraftFromDefaults(node.childStyleDefaults));
    setDirtyChildFields(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeSyncKey]);

  useEffect(() => {
    if (focusRequest > 0) {
      panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      panelRef.current?.focus();
    }
  }, [focusRequest]);

  const validSelectedNodes = useMemo(
    () => selectedIds.map(id => lookup.get(id)).filter((n): n is NodeDto => Boolean(n)),
    [selectedIds, lookup],
  );
  const multiSelected = validSelectedNodes.length >= 2;

  function updateDraft<K extends keyof FormDraft>(key: K, value: FormDraft[K], field: StyleField) {
    setDraft(prev => ({ ...prev, [key]: value }));
    setDirtyFields(prev => new Set(prev).add(field));
    setFeedback("");
  }

  function updateChildDraft<K extends keyof FormDraft>(key: K, value: FormDraft[K], field: StyleField) {
    setChildDraft(prev => ({ ...prev, [key]: value }));
    setDirtyChildFields(prev => new Set(prev).add(field));
    setFeedback("");
  }

  async function saveSingleStyle() {
    if (!canWrite || !node || busy) return;
    const fields = dirtyFields.size > 0 ? dirtyFields : STYLE_FIELDS;
    const { patch, error } = buildPatchFromDraft(draft, fields);
    if (error || !patch) {
      setFeedback(error ?? "样式参数无效");
      return;
    }
    setBusy(true);
    setFeedback("");
    try {
      const updated = await invoke<Snapshot>("node_set_style", {
        sessionId: snapshot.sessionId,
        nodeId: node.nodeId,
        style: patch,
      });
      onSnapshot(updated);
      setDirtyFields(new Set());
      setFeedback("当前节点样式已保存");
    } catch (err) {
      const parsed = normalizeError(err);
      onError(parsed);
      setFeedback(parsed.message);
    } finally {
      setBusy(false);
    }
  }

  async function resetDefaultStyle() {
    if (!canWrite || !node || busy) return;
    setBusy(true);
    setFeedback("");
    try {
      const updated = await invoke<Snapshot>("node_set_style", {
        sessionId: snapshot.sessionId,
        nodeId: node.nodeId,
        resetStyle: true,
      });
      onSnapshot(updated);
      setDirtyFields(new Set());
      setFeedback("已恢复默认样式");
    } catch (err) {
      const parsed = normalizeError(err);
      onError(parsed);
      setFeedback(parsed.message);
    } finally {
      setBusy(false);
    }
  }

  async function changeInheritance(next: StyleInheritance) {
    if (!canWrite || !node || busy) return;
    setBusy(true);
    setFeedback("");
    try {
      const updated = await invoke<Snapshot>("node_set_style", {
        sessionId: snapshot.sessionId,
        nodeId: node.nodeId,
        styleInheritance: next,
      });
      onSnapshot(updated);
      setFeedback(next === "none" ? "已切换为独立样式（不继承父节点默认样式）" : "已开启继承父节点默认样式");
    } catch (err) {
      const parsed = normalizeError(err);
      onError(parsed);
      setFeedback(parsed.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveChildDefaults() {
    if (!canWrite || !node || busy) return;
    const fields = dirtyChildFields.size > 0 ? dirtyChildFields : STYLE_FIELDS;
    const { patch, error } = buildPatchFromDraft(childDraft, fields);
    if (error || !patch) {
      setFeedback(error ?? "子节点默认样式无效");
      return;
    }
    setBusy(true);
    setFeedback("");
    try {
      const updated = await invoke<Snapshot>("node_set_style", {
        sessionId: snapshot.sessionId,
        nodeId: node.nodeId,
        childStyleDefaults: patch,
      });
      onSnapshot(updated);
      setDirtyChildFields(new Set());
      setFeedback("父节点默认子样式已保存");
    } catch (err) {
      const parsed = normalizeError(err);
      onError(parsed);
      setFeedback(parsed.message);
    } finally {
      setBusy(false);
    }
  }

  async function clearChildDefaults() {
    if (!canWrite || !node || busy) return;
    setBusy(true);
    setFeedback("");
    try {
      const updated = await invoke<Snapshot>("node_set_style", {
        sessionId: snapshot.sessionId,
        nodeId: node.nodeId,
        clearChildStyleDefaults: true,
      });
      onSnapshot(updated);
      setDirtyChildFields(new Set());
      setFeedback("已清空子节点默认样式");
    } catch (err) {
      const parsed = normalizeError(err);
      onError(parsed);
      setFeedback(parsed.message);
    } finally {
      setBusy(false);
    }
  }

  function handleCopyStyle() {
    if (!canWrite || !node) return;
    const copied: NodeStyle = {
      width: node.style.width ?? detail?.inherited.width ?? "auto",
      height: node.style.height ?? detail?.inherited.height ?? "auto",
      backgroundColor: visual.backgroundColor,
      textColor: visual.textColor,
      borderColor: visual.borderColor,
      borderWidth: visual.borderWidth,
      fontSize: visual.fontSize,
      fontWeight: visual.fontWeight,
      shape: visual.shape,
      edgeColor: visual.edgeColor,
      edgeStyle: visual.edgeStyle,
    };
    setCopiedStyle({ sourceTitle: node.title, style: copied });
    setFeedback(`已复制「${node.title}」的样式`);
  }

  async function applyBatchStyle(targetIds: string[], stylePayload: Record<string, unknown>, label: string) {
    if (!canWrite || !targetIds.length || busy) return;
    setBusy(true);
    setFeedback("");
    setBatchResult(null);
    try {
      const result = await invoke<StyleApplyResult>("node_apply_styles", {
        sessionId: snapshot.sessionId,
        nodeIds: targetIds,
        style: stylePayload,
        includeDimensions,
        replaceExisting: false,
      });
      onSnapshot(result.snapshot);
      setBatchResult(result);
      setDirtyFields(new Set());
      setFeedback(`${label}：成功 ${result.succeeded} 项，失败 ${result.failed} 项`);
    } catch (err) {
      const parsed = normalizeError(err);
      onError(parsed);
      setFeedback(parsed.message);
    } finally {
      setBusy(false);
    }
  }

  async function pasteToSingle() {
    if (!copiedStyle || !node) return;
    await applyBatchStyle([node.nodeId], copiedStyle.style as Record<string, unknown>, `粘贴到「${node.title}」`);
  }

  async function pasteToSelectedBatch() {
    if (!copiedStyle || !multiSelected) return;
    await applyBatchStyle(
      validSelectedNodes.map(n => n.nodeId),
      copiedStyle.style as Record<string, unknown>,
      `批量粘贴到 ${validSelectedNodes.length} 个已选节点`,
    );
  }

  async function applyDraftToSelectedBatch() {
    if (!multiSelected) return;
    const fields = dirtyFields.size > 0
      ? dirtyFields
      : includeDimensions
        ? STYLE_FIELDS
        : APPEARANCE_STYLE_FIELDS;
    const { patch, error } = buildPatchFromDraft(draft, fields);
    if (error || !patch) {
      setFeedback(error ?? "样式参数无效");
      return;
    }
    await applyBatchStyle(
      validSelectedNodes.map(n => n.nodeId),
      patch,
      `批量应用到 ${validSelectedNodes.length} 个已选节点`,
    );
  }

  const renderSourceBadge = (field: StyleField) => {
    const src = sources?.[field] ?? "default";
    return (
      <span className={"style-source-tag src-" + src} data-testid={"style-source-" + field}>
        {SOURCE_LABELS[src]}
      </span>
    );
  };

  return (
    <div className="style-panel" data-testid="style-panel" ref={panelRef} tabIndex={-1}>
      <div className="style-panel-head">
        <h3>节点样式 (M04)</h3>
        {!writable && <span className="readonly-pill">只读查看</span>}
      </div>

      {multiSelected && (
        <div className="batch-selection-box" data-testid="batch-selection-summary">
          <div className="batch-selection-top">
            <strong>已明确多选 {validSelectedNodes.length} 个节点</strong>
            <button type="button" className="mini-btn" data-testid="style-clear-multiselect" onClick={onClearMultiSelect}>
              清空多选
            </button>
          </div>
          <p className="batch-node-names">{validSelectedNodes.map(n => n.title).join("、")}</p>
        </div>
      )}

      {!node ? (
        <p className="style-empty">请在画布或左侧列表选择一个节点以查看或编辑样式（按住 Ctrl/Shift 点击可明确多选）。</p>
      ) : (
        <>
          <div className="style-clipboard-bar">
            <button
              type="button"
              className="mini-btn"
              data-testid="style-copy"
              disabled={!canWrite || busy}
              onClick={handleCopyStyle}
            >
              复制样式
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="style-paste-single"
              disabled={!canWrite || busy || !copiedStyle}
              onClick={() => void pasteToSingle()}
            >
              粘贴到当前
            </button>
            {multiSelected && (
              <button
                type="button"
                className="mini-btn primary"
                data-testid="style-batch-paste"
                disabled={!canWrite || busy || !copiedStyle}
                onClick={() => void pasteToSelectedBatch()}
              >
                批量粘贴 ({validSelectedNodes.length})
              </button>
            )}
          </div>
          {copiedStyle && (
            <p className="clipboard-hint" data-testid="style-clipboard-status">
              剪贴板：{copiedStyle.sourceTitle}
            </p>
          )}
          <label className="style-checkbox-row">
            <input
              type="checkbox"
              data-testid="style-include-dimensions"
              checked={includeDimensions}
              disabled={!canWrite || busy}
              onChange={e => setIncludeDimensions(e.target.checked)}
            />
            <span>粘贴/批量应用时同时覆盖宽/高尺寸（默认仅应用外观）</span>
          </label>

          <div className="style-form-grid">
            <div className="style-field">
              <div className="style-field-label"><span>宽度 (px)</span>{renderSourceBadge("width")}</div>
              <div className="style-dim-row">
                <select
                  data-testid="style-width-mode"
                  value={draft.widthMode}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("widthMode", e.target.value as "auto" | "fixed", "width")}
                >
                  <option value="auto">自动</option>
                  <option value="fixed">手动</option>
                </select>
                {draft.widthMode === "fixed" && (
                  <input
                    type="number"
                    min={60}
                    step={10}
                    data-testid="style-width-input"
                    value={draft.widthPx}
                    disabled={!canWrite || busy}
                    onChange={e => updateDraft("widthPx", e.target.value, "width")}
                  />
                )}
              </div>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>高度 (px)</span>{renderSourceBadge("height")}</div>
              <div className="style-dim-row">
                <select
                  data-testid="style-height-mode"
                  value={draft.heightMode}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("heightMode", e.target.value as "auto" | "fixed", "height")}
                >
                  <option value="auto">自动</option>
                  <option value="fixed">手动</option>
                </select>
                {draft.heightMode === "fixed" && (
                  <input
                    type="number"
                    min={40}
                    step={10}
                    data-testid="style-height-input"
                    value={draft.heightPx}
                    disabled={!canWrite || busy}
                    onChange={e => updateDraft("heightPx", e.target.value, "height")}
                  />
                )}
              </div>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>背景颜色</span>{renderSourceBadge("backgroundColor")}</div>
              <div className="style-color-row">
                <input
                  type="color"
                  value={isHexColor(draft.backgroundColor) ? draft.backgroundColor : "#FFFFFF"}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("backgroundColor", e.target.value.toUpperCase(), "backgroundColor")}
                />
                <input
                  type="text"
                  data-testid="style-backgroundColor"
                  value={draft.backgroundColor}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("backgroundColor", e.target.value, "backgroundColor")}
                />
              </div>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>字体颜色</span>{renderSourceBadge("textColor")}</div>
              <div className="style-color-row">
                <input
                  type="color"
                  value={isHexColor(draft.textColor) ? draft.textColor : "#20344B"}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("textColor", e.target.value.toUpperCase(), "textColor")}
                />
                <input
                  type="text"
                  data-testid="style-textColor"
                  value={draft.textColor}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("textColor", e.target.value, "textColor")}
                />
              </div>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>字体大小</span>{renderSourceBadge("fontSize")}</div>
              <input
                type="number"
                min={8}
                max={72}
                data-testid="style-fontSize"
                value={draft.fontSize}
                disabled={!canWrite || busy}
                onChange={e => updateDraft("fontSize", e.target.value, "fontSize")}
              />
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>字体粗细</span>{renderSourceBadge("fontWeight")}</div>
              <select
                data-testid="style-fontWeight"
                value={draft.fontWeight}
                disabled={!canWrite || busy}
                onChange={e => updateDraft("fontWeight", e.target.value as FontWeight, "fontWeight")}
              >
                <option value="normal">正常</option>
                <option value="bold">加粗</option>
              </select>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>节点形状</span>{renderSourceBadge("shape")}</div>
              <select
                data-testid="style-shape"
                value={draft.shape}
                disabled={!canWrite || busy}
                onChange={e => updateDraft("shape", e.target.value as NodeShape, "shape")}
              >
                <option value="rounded">圆角矩形</option>
                <option value="rectangle">矩形</option>
                <option value="circle">圆形</option>
              </select>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>边框宽度</span>{renderSourceBadge("borderWidth")}</div>
              <input
                type="number"
                min={0}
                max={20}
                data-testid="style-borderWidth"
                value={draft.borderWidth}
                disabled={!canWrite || busy}
                onChange={e => updateDraft("borderWidth", e.target.value, "borderWidth")}
              />
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>边框颜色</span>{renderSourceBadge("borderColor")}</div>
              <div className="style-color-row">
                <input
                  type="color"
                  value={isHexColor(draft.borderColor) ? draft.borderColor : "#204E87"}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("borderColor", e.target.value.toUpperCase(), "borderColor")}
                />
                <input
                  type="text"
                  data-testid="style-borderColor"
                  value={draft.borderColor}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("borderColor", e.target.value, "borderColor")}
                />
              </div>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>连接线颜色</span>{renderSourceBadge("edgeColor")}</div>
              <div className="style-color-row">
                <input
                  type="color"
                  value={isHexColor(draft.edgeColor) ? draft.edgeColor : "#7792AC"}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("edgeColor", e.target.value.toUpperCase(), "edgeColor")}
                />
                <input
                  type="text"
                  data-testid="style-edgeColor"
                  value={draft.edgeColor}
                  disabled={!canWrite || busy}
                  onChange={e => updateDraft("edgeColor", e.target.value, "edgeColor")}
                />
              </div>
            </div>

            <div className="style-field">
              <div className="style-field-label"><span>连接线样式</span>{renderSourceBadge("edgeStyle")}</div>
              <select
                data-testid="style-edgeStyle"
                value={draft.edgeStyle}
                disabled={!canWrite || busy}
                onChange={e => updateDraft("edgeStyle", e.target.value as EdgeStyle, "edgeStyle")}
              >
                <option value="step">折线</option>
                <option value="curve">曲线</option>
                <option value="straight">直线</option>
              </select>
            </div>
          </div>

          <div className="style-actions">
            <button
              type="button"
              data-testid="style-save-single"
              disabled={!canWrite || busy}
              onClick={() => void saveSingleStyle()}
            >
              应用样式
            </button>
            <button
              type="button"
              className="secondary-btn"
              data-testid="style-reset-default"
              disabled={!canWrite || busy}
              onClick={() => void resetDefaultStyle()}
            >
              恢复默认样式
            </button>
            {multiSelected && (
              <button
                type="button"
                data-testid="style-batch-apply"
                disabled={!canWrite || busy}
                onClick={() => void applyDraftToSelectedBatch()}
              >
                批量应用到已选 ({validSelectedNodes.length})
              </button>
            )}
          </div>

          <div className="style-inheritance-box">
            <label>
              样式继承模式
              <select
                data-testid="style-inheritance"
                value={node.styleInheritance ?? "parent"}
                disabled={!canWrite || busy}
                onChange={e => void changeInheritance(e.target.value as StyleInheritance)}
              >
                <option value="parent">继承父节点默认样式（默认）</option>
                <option value="none">独立设置（不继承父节点默认样式）</option>
              </select>
            </label>
          </div>

          <details
            className="child-defaults-box"
            data-testid="child-defaults-section"
            open={childDefaultsOpen || Boolean(node.childStyleDefaults && Object.keys(node.childStyleDefaults).length > 0)}
            onToggle={e => setChildDefaultsOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>
              父节点默认子样式
              {node.childStyleDefaults && Object.keys(node.childStyleDefaults).length > 0
                ? `（已设 ${Object.keys(node.childStyleDefaults).length} 项）`
                : "（未设置）"}
            </summary>
            <div className="style-form-grid">
              <div className="style-field">
                <div className="style-field-label"><span>子默认宽度 (px)</span></div>
                <div className="style-dim-row">
                  <select
                    data-testid="child-default-width-mode"
                    value={childDraft.widthMode}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("widthMode", e.target.value as "auto" | "fixed", "width")}
                  >
                    <option value="auto">自动</option>
                    <option value="fixed">手动</option>
                  </select>
                  {childDraft.widthMode === "fixed" && (
                    <input
                      type="number"
                      min={60}
                      step={10}
                      data-testid="child-default-width-input"
                      value={childDraft.widthPx}
                      disabled={!canWrite || busy}
                      onChange={e => updateChildDraft("widthPx", e.target.value, "width")}
                    />
                  )}
                </div>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认高度 (px)</span></div>
                <div className="style-dim-row">
                  <select
                    data-testid="child-default-height-mode"
                    value={childDraft.heightMode}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("heightMode", e.target.value as "auto" | "fixed", "height")}
                  >
                    <option value="auto">自动</option>
                    <option value="fixed">手动</option>
                  </select>
                  {childDraft.heightMode === "fixed" && (
                    <input
                      type="number"
                      min={40}
                      step={10}
                      data-testid="child-default-height-input"
                      value={childDraft.heightPx}
                      disabled={!canWrite || busy}
                      onChange={e => updateChildDraft("heightPx", e.target.value, "height")}
                    />
                  )}
                </div>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认背景</span></div>
                <div className="style-color-row">
                  <input
                    type="color"
                    value={isHexColor(childDraft.backgroundColor) ? childDraft.backgroundColor : "#FFFFFF"}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("backgroundColor", e.target.value.toUpperCase(), "backgroundColor")}
                  />
                  <input
                    type="text"
                    data-testid="child-default-backgroundColor"
                    value={childDraft.backgroundColor}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("backgroundColor", e.target.value, "backgroundColor")}
                  />
                </div>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认字体色</span></div>
                <div className="style-color-row">
                  <input
                    type="color"
                    value={isHexColor(childDraft.textColor) ? childDraft.textColor : "#20344B"}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("textColor", e.target.value.toUpperCase(), "textColor")}
                  />
                  <input
                    type="text"
                    data-testid="child-default-textColor"
                    value={childDraft.textColor}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("textColor", e.target.value, "textColor")}
                  />
                </div>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认边框色</span></div>
                <div className="style-color-row">
                  <input
                    type="color"
                    value={isHexColor(childDraft.borderColor) ? childDraft.borderColor : "#204E87"}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("borderColor", e.target.value.toUpperCase(), "borderColor")}
                  />
                  <input
                    type="text"
                    data-testid="child-default-borderColor"
                    value={childDraft.borderColor}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("borderColor", e.target.value, "borderColor")}
                  />
                </div>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认字号</span></div>
                <input
                  type="number"
                  min={8}
                  max={72}
                  data-testid="child-default-fontSize"
                  value={childDraft.fontSize}
                  disabled={!canWrite || busy}
                  onChange={e => updateChildDraft("fontSize", e.target.value, "fontSize")}
                />
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认字重</span></div>
                <select
                  data-testid="child-default-fontWeight"
                  value={childDraft.fontWeight}
                  disabled={!canWrite || busy}
                  onChange={e => updateChildDraft("fontWeight", e.target.value as FontWeight, "fontWeight")}
                >
                  <option value="normal">正常</option>
                  <option value="bold">加粗</option>
                </select>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认形状</span></div>
                <select
                  data-testid="child-default-shape"
                  value={childDraft.shape}
                  disabled={!canWrite || busy}
                  onChange={e => updateChildDraft("shape", e.target.value as NodeShape, "shape")}
                >
                  <option value="rounded">圆角矩形</option>
                  <option value="rectangle">矩形</option>
                  <option value="circle">圆形</option>
                </select>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认边框宽度</span></div>
                <input
                  type="number"
                  min={0}
                  max={20}
                  data-testid="child-default-borderWidth"
                  value={childDraft.borderWidth}
                  disabled={!canWrite || busy}
                  onChange={e => updateChildDraft("borderWidth", e.target.value, "borderWidth")}
                />
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认连线颜色</span></div>
                <div className="style-color-row">
                  <input
                    type="color"
                    value={isHexColor(childDraft.edgeColor) ? childDraft.edgeColor : "#7792AC"}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("edgeColor", e.target.value.toUpperCase(), "edgeColor")}
                  />
                  <input
                    type="text"
                    data-testid="child-default-edgeColor"
                    value={childDraft.edgeColor}
                    disabled={!canWrite || busy}
                    onChange={e => updateChildDraft("edgeColor", e.target.value, "edgeColor")}
                  />
                </div>
              </div>
              <div className="style-field">
                <div className="style-field-label"><span>子默认连线样式</span></div>
                <select
                  data-testid="child-default-edgeStyle"
                  value={childDraft.edgeStyle}
                  disabled={!canWrite || busy}
                  onChange={e => updateChildDraft("edgeStyle", e.target.value as EdgeStyle, "edgeStyle")}
                >
                  <option value="step">折线</option>
                  <option value="curve">曲线</option>
                  <option value="straight">直线</option>
                </select>
              </div>
            </div>
            <div className="style-actions">
              <button
                type="button"
                data-testid="child-defaults-save"
                disabled={!canWrite || busy}
                onClick={() => void saveChildDefaults()}
              >
                保存子级默认
              </button>
              <button
                type="button"
                className="secondary-btn"
                data-testid="child-defaults-clear"
                disabled={!canWrite || busy}
                onClick={() => void clearChildDefaults()}
              >
                清空子级默认
              </button>
            </div>
          </details>
        </>
      )}

      {feedback && (
        <p className="style-feedback" data-testid="style-feedback" role="status">
          {feedback}
        </p>
      )}

      {batchResult && (
        <div className="style-batch-result" data-testid="style-batch-result">
          <p>
            批量结果：成功 {batchResult.succeeded} / 失败 {batchResult.failed}
          </p>
          {batchResult.results.some(item => !item.ok) && (
            <ul>
              {batchResult.results
                .filter(item => !item.ok)
                .map(item => (
                  <li key={item.nodeId}>
                    <code>{item.nodeId}</code>：{item.error?.code} - {item.error?.message}
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
});
