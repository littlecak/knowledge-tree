import {useEffect,useMemo,useRef,useState} from "react";
import {EditorState} from "@tiptap/pm/state";
import {EditorContent,useEditor} from "@tiptap/react";
import {invoke} from "@tauri-apps/api/core";
import type {AppError,NodeDto} from "../types";
import {editorExtensions} from "./extensions";
import {MarkdownEditor} from "./MarkdownEditor";
import {ResourcePanel,type ResourceRecord} from "../resources/ResourcePanel";
import {assertKnown,equivalent,fromEditor,type DocumentContent,type DocumentDto,type PMNode} from "./documentModel";
import {fromMarkdown,toMarkdown} from "./markdownAdapter";
import "./editor.css";

export type DocumentState={dirty:boolean;saving:boolean;resourceBusy?:boolean};
type Mode="rich"|"markdown"|"read";
type LocalDraft={content:DocumentContent;editRevision:number;markdown:string|null;markdownValid:boolean};
type Conflict={conflictId:string;generation:number;base:DocumentDto;local:LocalDraft;localSha256:string;external:DocumentDto};
type Choice="external"|"local"|"manual";
type Props={
 sessionId:string;node:NodeDto;externalVersion?:number;writable:boolean;leaving:boolean;
 onState:(state:DocumentState)=>void;onPrepare:(prepare:(()=>Promise<boolean>)|null)=>void;
};
const IDLE_MS=30_000;
function describe(error:unknown){
 if(error&&typeof error==="object"&&"message" in error){
  const value=error as AppError;
  return [value.code,value.message].filter(Boolean).join(" · ");
 }
 return String(error);
}

export function DocumentPanel({sessionId,node,externalVersion=0,writable,leaving,onState,onPrepare}:Props){
 const args={sessionId,nodeId:node.nodeId};
 const [loaded,setLoaded]=useState<DocumentDto|null>(null),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false);
 const [mode,setMode]=useState<Mode>(writable?"rich":"read"),[source,setSource]=useState("");
 const [message,setMessage]=useState("正在加载正文…"),[error,setError]=useState(""),[failed,setFailed]=useState(false);
 const [latex,setLatex]=useState("E=mc^2"),[url,setUrl]=useState("https://example.com");
 const [conflict,setConflict]=useState<Conflict|null>(null),[blocked,setBlocked]=useState(false);
 const [manual,setManual]=useState<string|null>(null),[resourceBusy,setResourceBusy]=useState(false);
 const baseline=useRef<DocumentDto|null>(null),revision=useRef(0),dirtyRef=useRef(false);
 const modeRef=useRef(mode),sourceRef=useRef(""),resourceBusyRef=useRef(false),blockedRef=useRef(false);
 const pending=useRef<Promise<boolean>|null>(null),checking=useRef<Promise<void>|null>(null);
 const mounted=useRef(true),loadTicket=useRef(0),observedVersion=useRef(0);
 const lastEdit=useRef(0),lastAttempt=useRef(-1),composing=useRef(false);
 const [editSignal,setEditSignal]=useState(0);
 useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;loadTicket.current++;};},[]);
 function notify(){onState({dirty:dirtyRef.current,saving:!!pending.current,resourceBusy:resourceBusyRef.current});}
 function resourceWorking(value:boolean){resourceBusyRef.current=value;setResourceBusy(value);notify();}
 function updateDirty(value:boolean){dirtyRef.current=value;setDirty(value);notify();}
 function markDirty(){
  revision.current++;lastEdit.current=performance.now();
  setEditSignal(value=>value+1);setFailed(false);updateDirty(true);
 }
 const extensions=useMemo(()=>editorExtensions(sessionId,node.nodeId),[sessionId,node.nodeId]);
 const editor=useEditor({
  extensions,content:{type:"doc",content:[{type:"paragraph"}]},immediatelyRender:false,editable:false,
  editorProps:{attributes:{"data-testid":"rich-content","aria-label":"节点正文"}},
  onUpdate(){markDirty();},
 },[sessionId,node.nodeId]);
 function checked(candidate:PMNode):PMNode{
  assertKnown(candidate);if(!editor)throw new Error("编辑器尚未就绪");
  const temporary=candidate.content?.length?candidate:{type:"doc",content:[{type:"paragraph"}]};
  const pm=editor.schema.nodeFromJSON(temporary);pm.check();
  const result=fromEditor(pm.toJSON());
  if(!equivalent(candidate,result))throw new Error("编辑器 Schema 适配将改变内容，已阻止加载或提交");
  return result;
 }
 function apply(candidate:PMNode){const result=checked(candidate);editor!.commands.setContent(result.content?.length?result:{type:"doc",content:[{type:"paragraph"}]},{emitUpdate:false,errorOnInvalidContent:true});const state=editor!.state;editor!.view.updateState(EditorState.create({schema:editor!.schema,doc:state.doc,plugins:state.plugins}));}
 function current():PMNode{
  if(modeRef.current==="markdown"){const candidate=fromMarkdown(sourceRef.current);toMarkdown(candidate);return checked(candidate);}
  return checked(fromEditor(editor!.getJSON()));
 }
 function changeMode(next:Mode){modeRef.current=next;setMode(next);}
 function accept(document:DocumentDto,notice:string){
  apply(document.content.document);baseline.current=document;setLoaded(document);
  setError("");setFailed(false);changeMode(writable?"rich":"read");updateDirty(false);setMessage(notice);
 }
 function block(value:boolean){
  blockedRef.current=value;setBlocked(value);
  if(value)editor?.setEditable(false,false);
 }
 function showConflict(record:Conflict){
  block(true);setConflict(record);setFailed(false);
  setError("CONFLICT_EXTERNAL · 请核对三个版本并选择保留内容");
  setMessage("已保存临时冲突材料，正式正文暂停写入");
 }
 async function load(){
  const ticket=++loadTicket.current;
  setError("");setMessage("正在加载正文…");
  try{
   const record=writable?await invoke<Conflict|null>("document_conflict_load",args):null;
   if(!mounted.current||ticket!==loadTicket.current)return;
   if(record){
    apply(record.local.content.document);baseline.current=record.base;setLoaded(record.base);
    revision.current=Math.max(revision.current,record.local.editRevision);
    if(record.local.markdown!==null){
     sourceRef.current=record.local.markdown;setSource(record.local.markdown);changeMode("markdown");
    }else changeMode("rich");
    updateDirty(true);showConflict(record);
    return;
   }
   const disk=await invoke<DocumentDto>("document_load",args);
   if(mounted.current&&ticket===loadTicket.current)accept(disk,"正文已加载");
  }catch(e){
   if(mounted.current&&ticket===loadTicket.current){setError(describe(e));setMessage("正文或保护材料不可用");}
  }
 }
 useEffect(()=>{
  if(editor)void load();
  return ()=>onState({dirty:false,saving:false});
 },[editor]);
 const editable=writable&&!leaving&&!blocked&&!!loaded&&node.availability==="available";
 useEffect(()=>{editor?.setEditable(mode==="rich"&&editable,false);},[editor,mode,editable]);

 function localDraft(base:DocumentDto,allowInvalid:boolean):LocalDraft{
  const markdown=modeRef.current==="markdown"?sourceRef.current:null;
  let document:PMNode,markdownValid=true;
  try{document=current();}
  catch(e){
   if(markdown===null||!allowInvalid)throw e;
   document=checked(fromEditor(editor!.getJSON()));markdownValid=false;
  }
  return {content:{...base.content,document},editRevision:revision.current,markdown,markdownValid};
 }
 async function protect(){
  const base=baseline.current;
  if(!writable||!base||!editor||!dirtyRef.current)return;
  block(true);
  try{
   const record=await invoke<Conflict|null>("document_conflict_protect",{...args,base,local:localDraft(base,true)});
   if(!mounted.current)return;
   if(record)showConflict(record);else block(false);
  }catch(e){
   if(!mounted.current)return;
   setError("临时冲突材料保护失败 · "+describe(e));setMessage("当前编辑仍在窗口中，请重试临时保护");
  }
 }
 async function performSave(){
  const base=baseline.current;
  if(!writable||!base||!editor||resourceBusyRef.current||composing.current)return false;
  if(!dirtyRef.current)return true;
  if(node.availability!=="available"){
   setError("节点不可用，编辑内容保留");setFailed(true);return false;
  }
  if(blockedRef.current)return false;
  lastAttempt.current=revision.current;
  setSaving(true);setError("");setFailed(false);
  try{
   const local=localDraft(base,false);
   const result=await invoke<DocumentDto>("document_save",{
    ...args,base,loadedFingerprint:base.fingerprint,editRevision:local.editRevision,content:local.content,markdown:local.markdown,
   });
   baseline.current=result;setLoaded(result);
   if(revision.current===local.editRevision&&result.savedRevision===local.editRevision){
    if(modeRef.current==="markdown")apply(result.content.document);
    updateDirty(false);
   }
   setMessage("正文保存成功");return true;
  }catch(e){
   const appError=e as AppError;
   if(appError?.code==="CONFLICT_EXTERNAL"){
    const details=appError.details as {conflict?:Conflict;protectionError?:unknown}|undefined;
    if(details?.conflict&&details.conflict.local.editRevision===revision.current)showConflict(details.conflict);
    else if(details?.protectionError){
     block(true);setError(describe(e));setMessage("当前编辑仍在窗口中，请重试临时保护");
    }else await protect();
   }else{
    setError(describe(e));setFailed(true);setMessage("保存失败，当前编辑及未保存状态保留");
   }
   return false;
  }finally{setSaving(false);}
 }
 function save(){
  if(pending.current)return pending.current;
  const task=Promise.resolve().then(async()=>{
   if(checking.current)await checking.current;
   return performSave();
  }).finally(()=>{pending.current=null;notify();});
  pending.current=task;notify();return task;
 }
 const saveRef=useRef(save);saveRef.current=save;
 useEffect(()=>{
  if(!writable)return;
  const handler=(event:KeyboardEvent)=>{
   if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==="s"){
    event.preventDefault();event.stopPropagation();void saveRef.current();
   }
  };
  window.addEventListener("keydown",handler,true);
  return ()=>window.removeEventListener("keydown",handler,true);
 },[writable]);
 useEffect(()=>{
  if(!editable||!dirty||saving||resourceBusy||composing.current||lastAttempt.current===revision.current)return;
  const remaining=Math.max(0,IDLE_MS-(performance.now()-lastEdit.current));
  const timer=window.setTimeout(()=>{if(!composing.current)void saveRef.current();},remaining);
  return ()=>window.clearTimeout(timer);
 },[editable,dirty,saving,resourceBusy,editSignal]);
 const prepare=useRef(async()=>true);
 prepare.current=async()=>{
  if(resourceBusyRef.current)return false;
  if(checking.current)await checking.current;
  if(pending.current&&!await pending.current)return false;
  if(!dirtyRef.current)return true;
  if(blockedRef.current){
   if(node.availability==="missing"&&conflict){
    try{
     const retained=await invoke<Conflict|null>("document_conflict_load",args);
     if(retained?.conflictId===conflict.conflictId&&retained.generation===conflict.generation&&
        retained.local.editRevision===revision.current&&retained.localSha256===conflict.localSha256){
      return window.confirm("节点目录已经删除，当前编辑已保存在临时冲突材料中。保留材料并离开此节点？");
     }
     setError("无法核验临时冲突材料；当前编辑保留在窗口中");
    }catch(e){setError("无法核验临时保护 · "+describe(e));}
    return false;
   }
   setMessage("请先处理当前节点的正文冲突");return false;
  }
  return await saveRef.current()&&!dirtyRef.current;
 };
 useEffect(()=>{onPrepare(()=>prepare.current());return ()=>onPrepare(null);},[onPrepare]);
 function switchMode(target:Mode){
  if(!editable||!editor||saving||resourceBusyRef.current||modeRef.current===target)return;
  try{
   if(target==="markdown"){
    const projection=toMarkdown(checked(fromEditor(editor.getJSON())));
    sourceRef.current=projection.source;setSource(projection.source);setMessage(projection.notice);
   }else if(modeRef.current==="markdown"){
    apply(current());setMessage("Markdown 已应用到结构化正文");
   }
   changeMode(target);setError("");
  }catch(e){setError(describe(e));setMessage("转换已阻止，原内容和当前输入保持");}
 }

 const externalCheck=useRef(async()=>{});
 externalCheck.current=async()=>{
  window.dispatchEvent(new CustomEvent("kg-resource-refresh",{detail:args}));
  if(!baseline.current||!editor)return;
  if(node.availability!=="available"){setError("节点当前不可用；本地编辑保持");return;}
  try{
   const disk=await invoke<DocumentDto>("document_load",args);
   if(!mounted.current||!baseline.current)return;
   if(dirtyRef.current){
    if(blockedRef.current||disk.fingerprint.sha256!==baseline.current.fingerprint.sha256)await protect();
   }else if(disk.fingerprint.sha256!==baseline.current.fingerprint.sha256){
    accept(disk,"正文已重新加载");
   }
  }catch(e){if(mounted.current)setError(describe(e));}
 };
 useEffect(()=>{
  if(!loaded||saving||resourceBusy||externalVersion<=observedVersion.current)return;
  observedVersion.current=externalVersion;
  checking.current=(checking.current??Promise.resolve()).then(()=>externalCheck.current());
  const task=checking.current;
  void task.finally(()=>{if(checking.current===task)checking.current=null;});
 },[externalVersion,saving,resourceBusy,loaded]);

 async function resolve(choice:Choice){
  if(!conflict||pending.current)return;
  const record=conflict;
  const task=Promise.resolve().then(async()=>{
   if(checking.current)await checking.current;
   setSaving(true);
   try{
    const candidate=choice==="manual"?{...record.local.content,document:checked(JSON.parse(manual??""))}:null;
    const result=await invoke<DocumentDto>("document_conflict_resolve",{
     ...args,conflictId:record.conflictId,generation:record.generation,choice,manual:candidate,
    });
    setConflict(null);setManual(null);block(false);accept(result,"正文冲突已解决");return true;
   }catch(e){
    try{const latest=await invoke<Conflict|null>("document_conflict_load",args);if(latest)showConflict(latest);}
    catch{/* Keep the displayed versions and manual input. */}
    setError(describe(e));return false;
   }finally{setSaving(false);}
  }).finally(()=>{pending.current=null;notify();});
  pending.current=task;notify();await task;
 }
 function insertResourceImage(resource:ResourceRecord){
  if(!editor||!editable||resourceBusyRef.current||modeRef.current!=="rich"||resource.resourceType!=="image")return;
  editor.chain().focus().insertContent({type:"resourceImage",attrs:{resourceId:resource.resourceId,alt:resource.displayName,title:resource.displayName,caption:"",width:"auto",height:"auto",align:"left"}}).run();
 }

 if(!editor)return <section className="document-panel">正在初始化编辑器…</section>;
 const tool=(id:string,label:string,action:()=>void)=><button key={id} data-testid={id} disabled={!editable} onMouseDown={e=>e.preventDefault()} onClick={action}>{label}</button>;
 return <section className="document-panel" data-testid="document-panel" data-node-id={node.nodeId} data-session-id={sessionId} data-dirty={String(dirty)} data-mode={mode} data-loaded={String(!!loaded)} data-edit-revision={revision.current} data-saved-revision={loaded?.savedRevision??""}
   onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;lastEdit.current=performance.now();setEditSignal(value=>value+1);}}>
  <div className="document-heading"><div><h2>{node.title} · 正文</h2>{writable&&<span>空闲 30 秒自动保存</span>}</div><strong data-testid="document-dirty">{saving?"正在保存":blocked?"发生冲突":failed?"保存失败":dirty?"未保存":loaded?"已保存":"未加载"}</strong></div>
  <nav className="document-modes">
   {writable&&<>
    <button data-testid="mode-rich" disabled={!editable||saving||resourceBusy} onClick={()=>switchMode("rich")}>富文本</button>
    <button data-testid="mode-markdown" disabled={!editable||saving||resourceBusy} onClick={()=>switchMode("markdown")}>Markdown</button>
    <button data-testid="mode-read" disabled={!editable||saving||resourceBusy} onClick={()=>switchMode("read")}>阅读</button>
    {mode!=="read"&&<button data-testid="document-save" disabled={!editable||saving||resourceBusy} onClick={()=>void save()}>保存 Ctrl+S</button>}
   </>}
   <button data-testid="document-reload" disabled={saving||resourceBusy||blocked||leaving} onClick={()=>{
    if(!dirtyRef.current||window.confirm("重新加载将放弃当前未保存修改，是否继续？"))void load();
   }}>重新读取</button>
   {mode==="markdown"&&!blocked&&<button data-testid="markdown-discard" disabled={saving||leaving} onClick={()=>{
    if(!window.confirm("放弃这次 Markdown 源码修改并返回富文本？"))return;
    changeMode("rich");setError("");
    const remaining=!!baseline.current&&!equivalent(fromEditor(editor.getJSON()),baseline.current.content.document);
    if(remaining)markDirty();else updateDirty(false);
    setMessage("源码已放弃；切换前的富文本仍保留");
   }}>放弃源码并返回</button>}
  </nav>
  {mode==="rich"&&writable&&<div className="document-toolbar" data-testid="editor-toolbar">
   {tool("format-paragraph","段落",()=>editor.chain().focus().setParagraph().run())}
   {[1,2,3].map(level=>tool("format-h"+level,"H"+level,()=>editor.chain().focus().toggleHeading({level:level as 1|2|3}).run()))}
   {tool("format-bold","加粗",()=>editor.chain().focus().toggleBold().run())}
   {tool("format-italic","斜体",()=>editor.chain().focus().toggleItalic().run())}
   {tool("format-underline","下划线",()=>editor.chain().focus().toggleUnderline().run())}
   {tool("format-bullet","无序列表",()=>editor.chain().focus().toggleBulletList().run())}
   {tool("format-ordered","有序列表",()=>editor.chain().focus().toggleOrderedList().run())}
   {tool("format-code","代码块",()=>editor.chain().focus().toggleCodeBlock().run())}
   {tool("insert-table","2×3 表格",()=>editor.chain().focus().insertTable({rows:2,cols:3,withHeaderRow:true}).run())}
   {tool("editor-undo","撤销",()=>editor.chain().focus().undo().run())}
   {tool("editor-redo","重做",()=>editor.chain().focus().redo().run())}
   <input aria-label="链接 URL" data-testid="link-url" value={url} onChange={e=>setUrl(e.target.value)}/>
   {tool("insert-link","设置链接",()=>{if(/^https?:\/\//.test(url))editor.chain().focus().setMark("link",{href:url}).run();else setError("链接只允许 http/https");})}
   <input aria-label="LaTeX 公式" data-testid="math-latex" value={latex} onChange={e=>setLatex(e.target.value)}/>
   {tool("insert-inline-math","行内公式",()=>editor.chain().focus().insertContent({type:"inlineMath",attrs:{latex}}).run())}
   {tool("insert-block-math","独立公式",()=>editor.chain().focus().insertContent({type:"blockMath",attrs:{latex}}).run())}
  </div>}
  <div hidden={mode==="markdown"} className={mode==="read"?"document-body reading":"document-body"} data-testid="document-body"><EditorContent editor={editor}/></div>
  {mode==="markdown"&&(editable?<MarkdownEditor value={source} onChange={value=>{
   sourceRef.current=value;setSource(value);markDirty();
  }}/>:<pre className="document-body">{source}</pre>)}
  {conflict&&<section className="conflict-panel" data-testid="document-conflict" data-generation={conflict.generation} aria-label="正文冲突">
   <h3>{node.title} · 正文冲突</h3>
   <div className="conflict-versions">
    <details><summary>基线版本 Base</summary><code>{conflict.base.fingerprint.sha256}</code><pre>{JSON.stringify(conflict.base.content.document,null,2)}</pre></details>
    <details open><summary>本地版本 Local</summary><code>{conflict.localSha256}</code><pre>{conflict.local.markdown??JSON.stringify(conflict.local.content.document,null,2)}</pre></details>
    <details open><summary>外部版本 External</summary><code>{conflict.external.fingerprint.sha256}</code><pre>{JSON.stringify(conflict.external.content.document,null,2)}</pre></details>
   </div>
   <div className="actions">
    <button data-testid="conflict-external" disabled={saving} onClick={()=>void resolve("external")}>使用外部版本</button>
    <button data-testid="conflict-local" disabled={saving||!conflict.local.markdownValid} onClick={()=>void resolve("local")}>保留本地版本</button>
    <button data-testid="conflict-manual" disabled={saving} onClick={()=>setManual(JSON.stringify(conflict.local.content.document,null,2))}>手动处理</button>
   </div>
   {manual!==null&&<label>最终正文 JSON<textarea data-testid="conflict-manual-content" value={manual} onChange={event=>setManual(event.target.value)} disabled={saving} rows={12}/>
    <button data-testid="conflict-manual-save" disabled={saving} onClick={()=>void resolve("manual")}>提交手动处理结果</button>
   </label>}
  </section>}
  {blocked&&!conflict&&<button data-testid="conflict-retry" disabled={saving} onClick={()=>void protect()}>重试临时保护</button>}
  <ResourcePanel sessionId={sessionId} nodeId={node.nodeId} disabled={saving||node.availability!=="available"}
   readOnly={!editable} externalVersion={externalVersion} canInsert={mode==="rich"&&editable}
   onBusy={resourceWorking} onInsertImage={insertResourceImage}/>
  <p data-testid="document-status" aria-live="polite">{message}</p>
  {error&&<pre role="alert" data-testid="document-error" className="error">{error}</pre>}
 </section>;
}
