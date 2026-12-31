import {memo,useMemo,useState,useRef,useCallback,useEffect} from "react";
import {invoke, isTauri} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import {getCurrentWindow} from "@tauri-apps/api/window";
import type {Snapshot,NodeDto,NodeKind,AppError} from "./types";
import {KnowledgeTree,type CanvasNodeAction} from "./tree/KnowledgeTree";
import {StylePanel} from "./tree/StylePanel";
import {WorkspaceRegistry} from "./WorkspaceRegistry";
import {DocumentPanel,type DocumentState} from "./editor/DocumentPanel";
import {NodeManagement} from "./NodeManagement";
import {WorkspaceStatistics} from "./WorkspaceStatistics";

const phaseLabels:Record<string,string>={Opening:"正在打开",Scanning:"正在扫描 · 禁止写入",Initializing:"正在初始化",Indexing:"正在准备索引",Closing:"正在关闭"};
const EMPTY_NODES: readonly NodeDto[] = [];
const SIDEBAR_LIST_THRESHOLD = 250;
const SIDEBAR_LIST_PAGE = 150;
const PARENT_SELECT_THRESHOLD = 300;

const SidebarParentSelect = memo(function SidebarParentSelect({
  nodes,
  value,
  onChange,
}: {
  nodes: readonly NodeDto[];
  value: string;
  onChange: (next: string) => void;
}) {
  const options = useMemo(() => {
    if (nodes.length <= PARENT_SELECT_THRESHOLD) return { items: nodes, truncated: false };
    const shown: NodeDto[] = [];
    const seen = new Set<string>();
    for (const n of nodes) {
      if (n.parentId === null || n.nodeId === value) {
        if (!seen.has(n.nodeId)) { seen.add(n.nodeId); shown.push(n); }
      }
    }
    for (const n of nodes) {
      if (shown.length >= 200) break;
      if (!seen.has(n.nodeId)) { seen.add(n.nodeId); shown.push(n); }
    }
    return { items: shown, truncated: nodes.length > shown.length };
  }, [nodes, value]);

  return (
    <label>新节点父级
      <select data-testid="parent" value={value} onChange={e => onChange(e.target.value)}>
        <option value="">Workspace 根目录</option>
        {options.items.map(n => <option key={n.nodeId} value={n.nodeId}>{n.relativePath} ({n.nodeKind})</option>)}
        {options.truncated && <option value="" disabled>已展示 {options.items.length} / 共 {nodes.length} 个节点</option>}
      </select>
    </label>
  );
});

const SidebarNodeList = memo(function SidebarNodeList({
  nodes,
  selected,
  onSelect,
}: {
  nodes: readonly NodeDto[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(SIDEBAR_LIST_PAGE);
  const isLarge = nodes.length > SIDEBAR_LIST_THRESHOLD;

  useEffect(() => {
    setFilter("");
    setLimit(SIDEBAR_LIST_PAGE);
  }, [nodes.length > SIDEBAR_LIST_THRESHOLD]);

  const { items, totalMatched } = useMemo(() => {
    if (!isLarge) return { items: nodes, totalMatched: nodes.length };
    const query = filter.trim().toLowerCase();
    const matched = query
      ? nodes.filter(n => n.title.toLowerCase().includes(query) || n.relativePath.toLowerCase().includes(query))
      : nodes;
    const sliced = matched.slice(0, limit);
    if (selected && !sliced.some(n => n.nodeId === selected)) {
      const active = matched.find(n => n.nodeId === selected);
      if (active) return { items: [active, ...sliced], totalMatched: matched.length };
    }
    return { items: sliced, totalMatched: matched.length };
  }, [nodes, isLarge, filter, limit, selected]);

  return (
    <>
      {isLarge && (
        <input
          type="search"
          className="node-list-filter"
          data-testid="node-list-filter"
          placeholder={`筛选节点（共 ${nodes.length} 个）…`}
          value={filter}
          onChange={e => { setFilter(e.target.value); setLimit(SIDEBAR_LIST_PAGE); }}
        />
      )}
      <div data-testid="node-list" className="node-list">
        {items.map(n => (
          <button
            className={"node " + (selected === n.nodeId ? "selected" : "")}
            key={n.nodeId}
            data-testid={"node-" + n.relativePath}
            style={{ paddingLeft: 8 + (n.relativePath.split("/").length - 1) * 14 }}
            onClick={() => onSelect(n.nodeId)}
          >
            <strong>{n.title}</strong>
            <span>{n.nodeKind === "category" ? "Category" : "Topic"}</span>
            <code>{n.nodeId}</code>
          </button>
        ))}
        {isLarge && totalMatched > items.length && (
          <button
            type="button"
            className="node-list-more"
            data-testid="node-list-more"
            onClick={() => setLimit(prev => prev + SIDEBAR_LIST_PAGE)}
          >
            显示更多（已显示 {items.length} / {totalMatched}）
          </button>
        )}
      </div>
    </>
  );
});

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
  const [selectedIds,setSelectedIds]=useState<string[]>([]);
  const selectedRef=useRef("");
  const selectedIdsRef=useRef<string[]>([]);
  selectedRef.current=selected;
  selectedIdsRef.current=selectedIds;
  const [styleFocusSeq,setStyleFocusSeq]=useState(0);
  const [rename,setRename]=useState("");
  const [busy,setBusy]=useState(false);
  const busyRef=useRef(false);
  busyRef.current=busy;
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
  const flushCanvasView=useRef<(()=>Promise<void>)|null>(null);
  const registerFlushCanvas=useCallback((flush:(()=>Promise<void>)|null)=>{flushCanvasView.current=flush;},[]);
  const leavingRef=useRef(false),[leaving,setLeaving]=useState(false);
  async function withLeave(action:()=>Promise<void>|void){
    if(leavingRef.current||busyRef.current)return;
    leavingRef.current=true;setLeaving(true);
    try {
      if(documentState.current.resourceBusy)return;
      if(prepareDocument.current && !await prepareDocument.current())return;
      await action();
    } finally {leavingRef.current=false;setLeaving(false);}
  }
  function resetSelection(){
    selectedRef.current="";selectedIdsRef.current=[];
    setSelected("");setSelectedIds([]);setSelectedCache(null);setParent("");setRename("");setComparison(null);
  }
  async function openWorkspace(command:string, rootPath=path, expectedWorkspaceId?:string){
    await withLeave(async()=>{
      if(flushCanvasView.current)await flushCanvasView.current();
      const result=await run(command,{rootPath,workspaceName,expectedWorkspaceId});
      if(result&&rootPath!==path)setPath(rootPath);
      if(result){resetSelection();setExternalVersions({});}
    });
  }
  const nodeMap = useMemo(() => {
    const map = new Map<string, NodeDto>();
    if (snapshot) {
      for (const n of snapshot.nodes) map.set(n.nodeId, n);
    }
    return map;
  }, [snapshot?.nodes]);
  const node = (selected ? nodeMap.get(selected) : undefined) ?? (selectedCache?.nodeId===selected?{...selectedCache,availability:"missing"}:undefined);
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
  const runRef = useRef(run);
  runRef.current = run;
  const manageNode = useCallback((command:string,args:Record<string,unknown>)=>{
    const active=snapshotRef.current;
    if(!active)return;
    void withLeave(async()=>{
      const result=await runRef.current(command,{sessionId:active.sessionId,...args});
      if(result&&command==="node_trash")resetSelection();
    });
  },[]);
  async function closeWorkspace(){
    const active=snapshotRef.current;
    if(!active)return true;
    if(flushCanvasView.current)await flushCanvasView.current();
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
  const applySnapshot=useCallback((result:Snapshot)=>{
    if(!snapshotRef.current||result.sessionId!==snapshotRef.current.sessionId||result.epoch>=snapshotRef.current.epoch){
      snapshotRef.current=result;setSnapshot(result);
    }
  },[]);
  const handleCanvasNodeAction=useCallback(async(action:CanvasNodeAction):Promise<boolean>=>{
    const active=snapshotRef.current;
    if(!active)return false;
    let succeeded=false;
    await withLeave(async()=>{
      let result:Snapshot|null=null;
      if(action.kind==="create"){
        result=await run("node_create",{sessionId:active.sessionId,parentId:action.parentId,name:action.name,nodeKind:action.nodeKind});
      }else if(action.kind==="rename"){
        result=await run("node_rename",{sessionId:active.sessionId,nodeId:action.nodeId,name:action.name});
        if(result){
          const after=result.nodes.find(n=>n.nodeId===action.nodeId);
          if(after&&selected===action.nodeId){setSelectedCache(after);setRename(after.title);}
        }
      }else if(action.kind==="move"){
        result=await run("node_move",{sessionId:active.sessionId,nodeId:action.nodeId,parentId:action.parentId});
      }else if(action.kind==="changeKind"){
        result=await run("node_change_kind",{sessionId:active.sessionId,nodeId:action.nodeId,nodeKind:action.nodeKind});
      }else if(action.kind==="trash"){
        result=await run("node_trash",{sessionId:active.sessionId,nodeId:action.nodeId});
        if(result&&selected===action.nodeId)resetSelection();
      }
      succeeded=Boolean(result);
    });
    return succeeded;
  },[selected]);
  const selectNode = useCallback((id:string, additive=false) => {
    if(!additive && id===selectedRef.current && selectedIdsRef.current.length<=1)return;
    void withLeave(()=>{
      const current=snapshotRef.current;
      if(!id){
        selectedRef.current="";
        selectedIdsRef.current=[];
        setSelected("");setSelectedIds([]);setSelectedCache(null);setRename("");
        if(current)void invoke("sync_select",{sessionId:current.sessionId,nodeId:null}).catch(()=>{});
        return;
      }
      const next=current?.nodes.find(n=>n.nodeId===id);
      if(!current||!next)return;
      if(additive){
        const idSet=new Set(current.nodes.map(n=>n.nodeId));
        const valid=selectedIdsRef.current.filter(item=>idSet.has(item));
        let nextList:string[];
        let focusNode:NodeDto|undefined=next;
        if(valid.includes(id)){
          if(valid.length<=1){
            nextList=valid;
            focusNode=next;
          }else{
            nextList=valid.filter(item=>item!==id);
            const fallbackId=nextList[nextList.length-1];
            focusNode=current.nodes.find(n=>n.nodeId===fallbackId) ?? next;
          }
        }else{
          const base=valid.length?valid:(selectedRef.current&&idSet.has(selectedRef.current)?[selectedRef.current]:[]);
          nextList=base.includes(id)?base:[...base,id];
          focusNode=next;
        }
        selectedIdsRef.current=nextList;
        setSelectedIds(nextList);
        if(focusNode){
          selectedRef.current=focusNode.nodeId;
          setSelected(focusNode.nodeId);
          setSelectedCache(focusNode);
          setRename(focusNode.title);
        }
        void invoke("sync_select",{sessionId:current.sessionId,nodeId:focusNode?.nodeId??id}).catch(()=>{});
      }else{
        selectedRef.current=id;
        selectedIdsRef.current=[id];
        setSelected(id);setSelectedIds([id]);setSelectedCache(next);setRename(next.title);
        void invoke("sync_select",{sessionId:current.sessionId,nodeId:id}).catch(()=>{});
      }
    });
  },[]);
  const clearMultiSelect=useCallback(()=>{
    const active=selectedRef.current;
    const next=active?[active]:[];
    selectedIdsRef.current=next;
    setSelectedIds(next);
  },[]);
  const openStyleEditor=useCallback((nodeId:string)=>{
    selectNode(nodeId,false);
    setStyleFocusSeq(seq=>seq+1);
  },[selectNode]);
  return <main>
    <header><div><small>V1.0 · 阶段二</small><h1>知识树</h1></div><span className="badge">{snapshot?snapshot.role:"未打开"}</span></header>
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
          <hr/><SidebarParentSelect nodes={snapshot?.nodes ?? EMPTY_NODES} value={parent} onChange={setParent}/>
          <label>新节点名称<input data-testid="node-name" value={name} onChange={e=>setName(e.target.value)}/></label>
          <div className="actions"><button disabled={!enabled||!writable} data-testid="create-category" onClick={()=>void create("category")}>创建 Category</button><button disabled={!enabled||!writable} data-testid="create-topic" onClick={()=>void create("topic")}>创建 Topic</button></div>
          <label>选中节点的新名称<input data-testid="rename-name" value={rename} onChange={e=>setRename(e.target.value)}/></label>
          <button disabled={!enabled||!writable||!node} data-testid="rename-node" onClick={()=>void renameNode()}>重命名选中节点</button>
          {snapshot&&<NodeManagement key={snapshot.sessionId} snapshot={snapshot} node={node} enabled={enabled} writable={writable} onAction={manageNode}/>}
          <hr/><details open><summary>Node 列表与层级{snapshot ? ` (${snapshot.nodes.length})` : ""}</summary><SidebarNodeList nodes={snapshot?.nodes ?? EMPTY_NODES} selected={selected} onSelect={selectNode}/></details>
        </section>
      </aside>
      <section className="canvas-panel" aria-label="知识树画布">
        {snapshot?<KnowledgeTree key={snapshot.sessionId} snapshot={snapshot} selectedId={selected} selectedIds={selectedIds} writable={writable} enabled={enabled} onSelect={selectNode} onClearMultiSelect={clearMultiSelect} onOpenStyleEditor={openStyleEditor} onSnapshot={applySnapshot} onError={setError} onNodeAction={handleCanvasNodeAction} onRegisterFlush={registerFlushCanvas}/>:<div className="canvas-welcome"><h2>树形布局 / 思维导图</h2><p>打开真实知识库后展示同一份 NodeDto 数据</p></div>}
      </section>
      <aside className="node-inspector"><section><h2>节点样式与属性</h2>
        {snapshot&&<StylePanel key={snapshot.sessionId} snapshot={snapshot} nodeMap={nodeMap} node={node} selectedIds={selectedIds} writable={writable} enabled={enabled} focusRequest={styleFocusSeq} onSnapshot={applySnapshot} onError={setError} onClearMultiSelect={clearMultiSelect}/>}
        <p>选择画布或左侧列表中的节点，再点击“定位选中”；按住 Ctrl/Shift 点击可明确多选。</p>
        <pre data-testid="node-info">{node?JSON.stringify({title:node.title,nodeId:node.nodeId,nodeKind:node.nodeKind,parentId:node.parentId,relativePath:node.relativePath,sortOrder:node.sortOrder,style:node.style,styleInheritance:node.styleInheritance,childStyleDefaults:node.childStyleDefaults,viewState:node.viewState},null,2):"未选择节点"}</pre>
        {comparison!==null&&<details open><summary>V01 重命名验证</summary><pre data-testid="rename-comparison">{JSON.stringify(comparison,null,2)}</pre></details>}
      </section></aside>
    </div>
    {snapshot&&node&&<DocumentPanel key={snapshot.sessionId+":"+node.nodeId} sessionId={snapshot.sessionId} node={node} externalVersion={externalVersions[node.nodeId]??0} writable={writable} leaving={leaving} onState={onDocumentState} onPrepare={registerPrepare}/>}
    <section className="operation-result" aria-live="polite"><h2>操作结果</h2><p data-testid="status">{busy?"正在处理…":status}</p>{error&&<pre className="error" role="alert" data-testid="error">{JSON.stringify(error,null,2)}</pre>}
      {snapshot&&snapshot.issues.length>0&&<details className="error" data-testid="issues" open><summary>扫描问题（原件保留）</summary>{snapshot.issues.map((i,k)=><p key={k}>{i.code} · {i.path}<br/>{i.message}</p>)}</details>}
    </section>
  </main>;
}
