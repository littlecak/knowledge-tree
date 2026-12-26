import {useState,useRef,useCallback,useEffect} from "react";
import {invoke, isTauri} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import {getCurrentWindow} from "@tauri-apps/api/window";
import type {Snapshot,NodeKind,AppError} from "./types";
import {KnowledgeTree} from "./tree/KnowledgeTree";
import {WorkspaceRegistry} from "./WorkspaceRegistry";
import {DocumentPanel,type DocumentState} from "./editor/DocumentPanel";
import {NodeManagement} from "./NodeManagement";
import {WorkspaceStatistics} from "./WorkspaceStatistics";

const phaseLabels:Record<string,string>={Opening:"正在打开",Scanning:"正在扫描 · 禁止写入",Initializing:"正在初始化",Indexing:"正在准备索引",Closing:"正在关闭"};

export default function App() {
  const [path,setPath]=useState("");
  const [workspaceName,setWorkspaceName]=useState("V01 测试知识库");
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
const snapshotRef=useRef<Snapshot|null>(null);
const [selectedCache,setSelectedCache]=useState<import("./types").NodeDto|null>(null);
const [syncStatus,setSyncStatus]=useState("未启动监控"),[externalVersions,setExternalVersions]=useState<Record<string,number>>({});
useEffect(()=>{let disposed=false,unlisten:(()=>void)|undefined;listen<{sessionId:string;snapshot:Snapshot;reason:string;changedNodeIds:string[]}>("sync-update",({payload:e})=>{
 const current=snapshotRef.current;if(!current||current.sessionId!==e.sessionId||e.snapshot.epoch<=current.epoch)return;
 snapshotRef.current=e.snapshot;setSnapshot(e.snapshot);setSyncStatus(e.snapshot.issues.length?"发现扫描问题":e.reason==="light"?"轻量核验完成":e.reason.includes("loss")?"完整补扫完成":"监控正常 · 已同步");
 if(e.changedNodeIds.length)setExternalVersions(prev=>{const next={...prev};for(const id of e.changedNodeIds)next[id]=(next[id]??0)+1;return next;});
}).then(fn=>{if(disposed)fn();else unlisten=fn;});return()=>{disposed=true;unlisten?.();};},[]);
  const [parent,setParent]=useState("");
  const [name,setName]=useState("");
  const [selected,setSelected]=useState("");
  const [rename,setRename]=useState("");
  const [busy,setBusy]=useState(false);
  const [phase,setPhase]=useState("");
  const [discoveredNodes,setDiscoveredNodes]=useState<number|null>(null);
  useEffect(()=>{
    if(!isTauri())return;
    let disposed=false,unlisten:(()=>void)|undefined;
    listen<{phase:string;discoveredNodes?:number}>("sync-progress",({payload})=>{
      setPhase(payload.phase);setDiscoveredNodes(payload.discoveredNodes??null);
    })
      .then(fn=>{if(disposed)fn();else unlisten=fn;});
    return ()=>{disposed=true;unlisten?.();};
  },[]);
  const [status,setStatus]=useState("请选择新建目录或打开已有知识库");
  const [error,setError]=useState<AppError|null>(null);
  const [comparison,setComparison]=useState<unknown>(null);
  const [resourceBusy,setResourceBusy]=useState(false);
  const documentState=useRef<DocumentState>({dirty:false,saving:false});
  const onDocumentState=useCallback((state:DocumentState)=>{documentState.current=state;setResourceBusy(!!state.resourceBusy);},[]);
  const prepareDocument=useRef<(()=>Promise<boolean>)|null>(null);
  const registerPrepare=useCallback((prepare:(()=>Promise<boolean>)|null)=>{prepareDocument.current=prepare;},[]);
  const leavingRef=useRef(false),[leaving,setLeaving]=useState(false);
  async function withLeave(action:()=>Promise<void>|void){
    if(leavingRef.current||busy)return;
    leavingRef.current=true;setLeaving(true);
    try {
      if(documentState.current.resourceBusy)return;
      if(prepareDocument.current && !await prepareDocument.current())return;
      await action();
    } finally {leavingRef.current=false;setLeaving(false);}
  }
  function resetSelection(){
    setSelected("");setSelectedCache(null);setParent("");setRename("");setComparison(null);
  }
  async function openWorkspace(command:string, rootPath=path, expectedWorkspaceId?:string){
    await withLeave(async()=>{
      const result=await run(command,{rootPath,workspaceName,expectedWorkspaceId});
      if(result&&rootPath!==path)setPath(rootPath);
      if(result){resetSelection();setExternalVersions({});}
    });
  }
  const node=snapshot?.nodes.find(n=>n.nodeId===selected) ?? (selectedCache?.nodeId===selected?{...selectedCache,availability:"missing"}:undefined);
  const enabled=isTauri()&&!busy&&!resourceBusy&&!leaving;
  const writable=snapshot?.role==="Writer"&&snapshot.phase==="Ready";
  async function run(command:string,args:Record<string,unknown>) {
    setBusy(true);setError(null);
    try {
      const reply=await invoke<Snapshot|{snapshot:Snapshot;failure?:AppError|null}>(command,args);
      const result="snapshot" in reply ? reply.snapshot : reply;
      if(!snapshotRef.current||result.sessionId!==snapshotRef.current.sessionId||result.epoch>=snapshotRef.current.epoch){snapshotRef.current=result;setSnapshot(result);}setSyncStatus(result.issues.length?"发现扫描问题":"监控正常");if(command==="scanner_refresh")setExternalVersions(prev=>{const next={...prev};for(const n of result.nodes)next[n.nodeId]=(next[n.nodeId]??0)+1;return next;});setStatus(command+" 成功");
      if(command==="workspace_create"||command==="workspace_open")setComparison(null);
      if("snapshot" in reply && reply.failure){
        setError(reply.failure);setStatus("操作已停止，已完成部分和现场已保留");
      }
      return result;
    } catch(e) {
      const value=typeof e==="object"&&e!==null?e as AppError:{code:"UNKNOWN",message:String(e)};
      if(value.details&&typeof value.details==="object"&&"sessionClosed" in value.details&&value.details.sessionClosed===true){snapshotRef.current=null;setSnapshot(null);setSelectedCache(null);setSelected("");setSyncStatus("知识库未激活，请重新打开");}setError(value);setStatus("操作失败，原有资料未被静默覆盖");return null;
    } finally {setBusy(false);}
  }
  async function create(kind:NodeKind) {
    if(!snapshot)return;
    const result=await run("node_create",{sessionId:snapshot.sessionId,parentId:parent||null,name,nodeKind:kind});
    if(result)setName("");
  }
  async function renameNode() {
    if(!snapshot||!node)return;
    const before={nodeId:node.nodeId,nodeKind:node.nodeKind,parentId:node.parentId,relativePath:node.relativePath};
    const result=await run("node_rename",{sessionId:snapshot.sessionId,nodeId:node.nodeId,name:rename});
    if(result){
      const after=result.nodes.find(n=>n.nodeId===before.nodeId);
      setComparison({before,after:after&&{nodeId:after.nodeId,nodeKind:after.nodeKind,parentId:after.parentId,relativePath:after.relativePath},nodeIdUnchanged:after?.nodeId===before.nodeId,nodeKindUnchanged:after?.nodeKind===before.nodeKind});
    }
  }
  function manageNode(command:string,args:Record<string,unknown>){
    const active=snapshotRef.current;
    if(!active)return;
    void withLeave(async()=>{
      const result=await run(command,{sessionId:active.sessionId,...args});
      if(result&&command==="node_trash")resetSelection();
    });
  }
  async function closeWorkspace(){
    const active=snapshotRef.current;
    if(!active)return true;
    setBusy(true);setError(null);
    try{
      await invoke("workspace_close",{sessionId:active.sessionId});
      snapshotRef.current=null;setSnapshot(null);setSyncStatus("监控已停止");resetSelection();setStatus("知识库已关闭");
      return true;
    }catch(e){setError(e as AppError);return false;}
    finally{setBusy(false);}
  }
  function close(){return withLeave(async()=>{await closeWorkspace();});}
  const closeWindow=useRef<()=>void>(()=>{});
  const closeRequested=useRef(false);
  closeWindow.current=()=>{
    if(!closeRequested.current||leavingRef.current||busy)return;
    closeRequested.current=false;
    void withLeave(async()=>{
      if(await closeWorkspace())await getCurrentWindow().destroy();
    }).catch(e=>setError({code:"IO_ERROR",message:String(e)}));
  };
  useEffect(()=>{if(!busy&&!leaving)closeWindow.current();},[busy,leaving]);
  useEffect(()=>{
    if(!isTauri())return;
    let disposed=false,unlisten:(()=>void)|undefined;
    getCurrentWindow().onCloseRequested(event=>{
      event.preventDefault();
      closeRequested.current=true;
      closeWindow.current();
    }).then(fn=>{if(disposed)fn();else unlisten=fn;})
      .catch(e=>setError({code:"IO_ERROR",message:"窗口关闭保护注册失败："+String(e)}));
    return ()=>{disposed=true;unlisten?.();};
  },[]);
  function selectNode(id:string) {
    if(id===selected)return;
    void withLeave(()=>{
      const current=snapshotRef.current;
      const next=current?.nodes.find(n=>n.nodeId===id);
      if(!current||!next)return;
      setSelected(id);setSelectedCache(next);setRename(next.title);
      void invoke("sync_select",{sessionId:current.sessionId,nodeId:id}).catch(()=>{});
    });
  }
  return <main>
    <header><div><small>V1.0 · 阶段一</small><h1>知识树</h1></div><span className="badge">{snapshot?snapshot.role:"未打开"}</span></header>
     {!isTauri()&&<p role="alert">请通过 npm run tauri dev 启动桌面程序；浏览器页面不提供模拟文件操作。</p>}
    <p data-testid="sync-status" role="status">{busy?(phaseLabels[phase]??"正在校验"):syncStatus}</p>
    {busy&&phase==="Scanning"&&discoveredNodes!==null&&<p data-testid="scan-count">扫描已发现 {discoveredNodes} 个候选节点，最终数量待校验</p>}
    <div className="app-grid">
      <aside className="sidebar">
        <section><h2>知识库与节点操作</h2>
          <label>知识库绝对路径<input data-testid="root-path" value={path} onChange={e=>setPath(e.target.value)} placeholder="新建目录或已有知识库根目录"/></label>
          <label>新知识库名称<input data-testid="workspace-name" value={workspaceName} onChange={e=>setWorkspaceName(e.target.value)}/></label>
          <div className="actions">
            <button disabled={!enabled} data-testid="create-workspace" onClick={()=>void openWorkspace("workspace_create")}>创建测试知识库</button>
            <button disabled={!enabled} data-testid="open-workspace" onClick={()=>void openWorkspace("workspace_open")}>打开已有知识库</button>
            <button disabled={!enabled||!snapshot} data-testid="scan" onClick={()=>snapshot&&void run("scanner_refresh",{sessionId:snapshot.sessionId})}>重新扫描</button>
            <button disabled={!enabled||!snapshot} data-testid="close-workspace" onClick={()=>void close()}>关闭知识库</button>
          </div>
          <WorkspaceRegistry enteredPath={path} enabled={enabled} activeSession={snapshot?.sessionId??null} open={(root,expectedId)=>void openWorkspace("workspace_open",root,expectedId)}/>
          {snapshot&&<dl data-testid="workspace-info" data-session-id={snapshot.sessionId}><dt>名称 / WorkspaceId</dt><dd>{snapshot.workspace.workspaceName}<code>{snapshot.workspace.workspaceId}</code></dd><dt>实际根目录</dt><dd>{snapshot.rootPath}</dd><dt>状态 / 节点数</dt><dd>{snapshot.phase} / {snapshot.nodes.length}</dd><dt>会话权限</dt><dd data-testid="workspace-role">{snapshot.role}{snapshot.phase==="Restricted"?" · 受限，请查看扫描问题":snapshot.role==="Reader"?" · 只读，请关闭后重新打开以申请写权限":""}</dd></dl>}
          {snapshot&&<WorkspaceStatistics snapshot={snapshot} busy={busy}/>}
          <hr/><label>新节点父级<select data-testid="parent" value={parent} onChange={e=>setParent(e.target.value)}><option value="">Workspace 根目录</option>{snapshot?.nodes.map(n=><option key={n.nodeId} value={n.nodeId}>{n.relativePath} ({n.nodeKind})</option>)}</select></label>
          <label>新节点名称<input data-testid="node-name" value={name} onChange={e=>setName(e.target.value)}/></label>
          <div className="actions"><button disabled={!enabled||!writable} data-testid="create-category" onClick={()=>void create("category")}>创建 Category</button><button disabled={!enabled||!writable} data-testid="create-topic" onClick={()=>void create("topic")}>创建 Topic</button></div>
          <label>选中节点的新名称<input data-testid="rename-name" value={rename} onChange={e=>setRename(e.target.value)}/></label>
          <button disabled={!enabled||!writable||!node} data-testid="rename-node" onClick={()=>void renameNode()}>重命名选中节点</button>
          {snapshot&&<NodeManagement key={snapshot.sessionId} snapshot={snapshot} node={node} enabled={enabled} writable={writable} onAction={manageNode}/>}
          <hr/><details open><summary>Node 列表与层级</summary><div data-testid="node-list" className="node-list">{snapshot?.nodes.map(n=><button className={"node "+(selected===n.nodeId?"selected":"")} key={n.nodeId} data-testid={"node-"+n.relativePath} style={{paddingLeft:8+(n.relativePath.split("/").length-1)*14}} onClick={()=>selectNode(n.nodeId)}><strong>{n.title}</strong><span>{n.nodeKind==="category"?"Category":"Topic"}</span><code>{n.nodeId}</code></button>)}</div></details>
        </section>
      </aside>
      <section className="canvas-panel" aria-label="知识树画布">
        {snapshot?<KnowledgeTree key={snapshot.sessionId} snapshot={snapshot} selectedId={selected} onSelect={selectNode}/>:<div className="canvas-welcome"><h2>树形布局 / 思维导图</h2><p>打开真实知识库后展示同一份 NodeDto 数据</p></div>}
      </section>
      <aside className="node-inspector"><section><h2>节点信息</h2>
        <p>选择画布或左侧列表中的节点，再点击“定位选中”。</p>
        <pre data-testid="node-info">{node?JSON.stringify({title:node.title,nodeId:node.nodeId,nodeKind:node.nodeKind,parentId:node.parentId,relativePath:node.relativePath,style:node.style},null,2):"未选择节点"}</pre>
        {comparison!==null&&<details open><summary>V01 重命名验证</summary><pre data-testid="rename-comparison">{JSON.stringify(comparison,null,2)}</pre></details>}
      </section></aside>
    </div>
    {snapshot&&node&&<DocumentPanel key={snapshot.sessionId+":"+node.nodeId} sessionId={snapshot.sessionId} node={node} externalVersion={externalVersions[node.nodeId]??0} writable={writable} leaving={leaving} onState={onDocumentState} onPrepare={registerPrepare}/>}
    <section className="operation-result" aria-live="polite"><h2>操作结果</h2><p data-testid="status">{busy?"正在处理…":status}</p>{error&&<pre className="error" role="alert" data-testid="error">{JSON.stringify(error,null,2)}</pre>}
      {snapshot&&snapshot.issues.length>0&&<details className="error" data-testid="issues" open><summary>扫描问题（原件保留）</summary>{snapshot.issues.map((i,k)=><p key={k}>{i.code} · {i.path}<br/>{i.message}</p>)}</details>}
    </section>
  </main>;
}
