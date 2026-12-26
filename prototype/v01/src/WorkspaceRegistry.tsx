import {useEffect, useState} from "react";
import {invoke, isTauri} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import type {AppError} from "./types";
import "./workspaceRegistry.css";

type Registration = {
  workspaceId: string;
  workspaceName: string;
  rootPath: string;
  lastOpenedAt: string | null;
  availability: "available" | "missing" | "identityChanged" | "unavailable";
};

type Props = {
  enteredPath: string;
  enabled: boolean;
  activeSession: string | null;
  open(path: string, expectedWorkspaceId: string): void;
};

const availabilityLabels: Record<Registration["availability"], string> = {
  available: "",
  missing: "路径已失效。请重新选择知识库位置。",
  identityChanged: "此路径的 WorkspaceId 已变化。请核对目录身份。",
  unavailable: "无法访问或验证此知识库。请检查路径和权限。",
};

function errorText(error: unknown) {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

export function WorkspaceRegistry({enteredPath, enabled, activeSession, open}: Props) {
  const [registrations, setRegistrations] = useState<Registration[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [changing, setChanging] = useState(false);
  const [listError, setListError] = useState("");
  const [changeError, setChangeError] = useState("");

  useEffect(() => {
    if (!isTauri()) return;
    let current = true;
    invoke<Registration[]>("workspace_registry_list")
      .then(entries => {
        if (current) {
          setRegistrations(entries);
          setListError("");
        }
      })
      .catch(error => {
        if (current) setListError(errorText(error));
      });
    return () => { current = false; };
  }, [activeSession, refresh]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<AppError>("workspace-registry-error", ({payload}) => setChangeError(payload.message))
      .then(stop => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(error => { if (!disposed) setChangeError(errorText(error)); });
    return () => { disposed = true; unlisten?.(); };
  }, []);

  async function change(command: "workspace_registry_add" | "workspace_registry_remove", rootPath: string) {
    setChanging(true);
    setChangeError("");
    try {
      await invoke(command, {rootPath});
      setRefresh(version => version + 1);
    } catch (error) {
      setChangeError(errorText(error));
    } finally {
      setChanging(false);
    }
  }

  if (!isTauri()) return null;
  const mayChange = enabled && !changing;
  const pathCounts = new Map<string, number>();
  for (const entry of registrations) {
    pathCounts.set(entry.workspaceId, (pathCounts.get(entry.workspaceId) ?? 0) + 1);
  }
  const multipleLocations = [...pathCounts.values()].some(count => count > 1);

  function group(label: string, entries: Registration[]) {
    if (entries.length === 0) return null;
    return <div>
      <h3>{label}</h3>
      <ul>
        {entries.map(entry => {
          const alternative = (pathCounts.get(entry.workspaceId) ?? 0) > 1;
          return <li key={entry.rootPath} data-testid="workspace-registration"
            data-workspace-id={entry.workspaceId} data-root-path={entry.rootPath}
            data-availability={entry.availability}>
            <strong>{entry.workspaceName}</strong>
            <code>{entry.rootPath}</code>
            {entry.lastOpenedAt && <time dateTime={entry.lastOpenedAt}>
              {new Date(entry.lastOpenedAt).toLocaleString()}
            </time>}
            {alternative && <p data-testid="workspace-duplicate-path">同一 WorkspaceId 有多个位置。请选择要打开的实际路径。</p>}
            {entry.availability !== "available" &&
              <p role="status">{availabilityLabels[entry.availability]}</p>}
            <div className="actions">
              <button data-testid="open-registered-workspace"
                disabled={!mayChange || entry.availability !== "available"}
                onClick={() => open(entry.rootPath, entry.workspaceId)}>打开此位置</button>
              <button data-testid="remove-registered-workspace" disabled={!mayChange}
                title="只移除本机记录，保留知识库文件"
                onClick={() => void change("workspace_registry_remove", entry.rootPath)}>移除登记</button>
            </div>
          </li>;
        })}
      </ul>
    </div>;
  }

  return <details className="workspace-registry" data-testid="workspace-registry" open={!activeSession}>
    <summary>本机知识库登记{multipleLocations && " · 有同身份多位置"}</summary>
    <div className="actions">
      <button data-testid="register-workspace" disabled={!mayChange || !enteredPath.trim()}
        onClick={() => void change("workspace_registry_add", enteredPath)}>登记输入的路径</button>
      <button data-testid="refresh-workspace-registry" disabled={!mayChange}
        onClick={() => setRefresh(version => version + 1)}>刷新已登记路径</button>
    </div>
    {listError && <p role="alert">{listError}</p>}
    {changeError && <p role="alert">{changeError}</p>}
    {registrations.length === 0 && !listError && <p>暂无登记。</p>}
    {group("最近打开", registrations.filter(entry => entry.lastOpenedAt))}
    {group("尚未打开", registrations.filter(entry => !entry.lastOpenedAt))}
  </details>;
}
