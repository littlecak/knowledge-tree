import {memo, useEffect, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import type {Snapshot} from "./types";

interface Statistics {
  resourceCount: number;
  indexState: string;
}

export const WorkspaceStatistics = memo(function WorkspaceStatistics({snapshot,busy}: {snapshot:Snapshot;busy:boolean}) {
  const [value,setValue] = useState<{sessionId:string;statistics:Statistics}|null>(null);
  const [unavailable,setUnavailable] = useState(false);
  const sessionId=snapshot.sessionId;

  useEffect(() => {
    if (busy) return;
    let active=true;
    setUnavailable(false);
    invoke<Statistics>("workspace_statistics",{sessionId})
      .then(statistics => {if(active)setValue({sessionId,statistics});},
        () => {if(active){setValue(null);setUnavailable(true);}});
    return () => {active=false;};
  },[sessionId,snapshot.epoch,busy]);

  const statistics=value?.sessionId===sessionId?value.statistics:null;
  const index=statistics?.indexState;
  return <dl data-testid="workspace-statistics">
    <dt>已登记资料</dt><dd>{statistics?.resourceCount??"—"}</dd>
    <dt>索引</dt><dd>{index==="ready"?"就绪":index==="INDEX_BUSY"?"繁忙":index||unavailable?"不可用":"正在检查"}</dd>
  </dl>;
});
