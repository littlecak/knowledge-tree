import {useEffect,useRef,useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import type {AppError} from "../types";

export type ResourceType="image"|"attachment"|"webpage"|"video";
export interface ResourceRecord {
 resourceId:string;resourceType:ResourceType;displayName:string;
 relativePath?:string;url?:string;description?:string;
}
export interface ResourceManifest {schemaVersion:1;resources:ResourceRecord[]}
export interface ResourceListDto {nodeId:string;manifest:ResourceManifest}
export interface ResourceResolution {nodeId:string;resource:ResourceRecord;path:string|null;sha256:string|null;size:number|null}
type Props={sessionId:string;nodeId:string;externalVersion?:number;canInsert:boolean;disabled:boolean;readOnly?:boolean;onBusy:(busy:boolean)=>void;onInsertImage:(resource:ResourceRecord)=>void};
function describe(error:unknown){
 if(error&&typeof error==="object"&&"message" in error){const e=error as AppError;return [e.code,e.message,e.path,e.details?JSON.stringify(e.details):""].filter(Boolean).join(" · ");}
 return String(error);
}

/** V04: single-file copy and node-scoped resolution; no resource lifecycle manager. */
export function ResourcePanel({sessionId,nodeId,externalVersion=0,canInsert,disabled,readOnly=false,onBusy,onInsertImage}:Props){
 const [records,setRecords]=useState<ResourceRecord[]|null>(null),[source,setSource]=useState(""),[busy,setBusy]=useState(false);
 const [message,setMessage]=useState("正在读取当前节点清单…"),[error,setError]=useState(""),[preview,setPreview]=useState<{id:string;name:string;src:string}|null>(null);
 const [resolution,setResolution]=useState<ResourceResolution|null>(null);
 const mounted=useRef(true),request=useRef(0),busyRef=useRef(false);
 useEffect(()=>{mounted.current=true;void load();return ()=>{mounted.current=false;request.current++;};},[sessionId,nodeId]);
 useEffect(()=>{if(externalVersion>0&&!busyRef.current)void load();},[externalVersion]);
 function setWorking(value:boolean){busyRef.current=value;setBusy(value);onBusy(value);}
 async function load(){
  const ticket=++request.current;setError("");setPreview(null);setResolution(null);setRecords(null);
  try{
   const result=await invoke<ResourceListDto>("resource_list",{sessionId,nodeId});
   if(!mounted.current||ticket!==request.current)return;
   if(result.nodeId!==nodeId)throw new Error("资源清单返回的 NodeId 与当前节点不一致");
   setRecords(result.manifest.resources);setMessage("当前节点资源 "+result.manifest.resources.length+" 项");
  }catch(e){if(mounted.current&&ticket===request.current){setError(describe(e));setMessage("资源清单不可用；原文件保持不变");}}
 }
 async function pick(resourceType:"image"|"attachment"){
  if(busyRef.current||disabled||readOnly)return;
  setWorking(true);setError("");
  try{
   const result=await invoke<string|null>("resource_pick_file",{resourceType});
   if(mounted.current&&result!==null){setSource(result);setMessage("已选择源文件，点击对应导入按钮完成复制");}
  }catch(e){if(mounted.current)setError(describe(e));}
  finally{if(mounted.current)setWorking(false);}
 }
 async function importFile(resourceType:"image"|"attachment"){
  if(busyRef.current||disabled||readOnly||records===null)return;
  setWorking(true);setError("");
  try{
   let sourcePath=source;
   if(!sourcePath)sourcePath=await invoke<string|null>("resource_pick_file",{resourceType})??"";
   if(!sourcePath){setMessage("已取消选择，未导入文件");return;}
   const result=await invoke<ResourceRecord>("resource_import",{sessionId,nodeId,sourcePath,resourceType});
   if(!mounted.current)return;
   await load();
   if(mounted.current)setMessage("导入成功："+result.displayName+" · "+result.resourceId);
  }catch(e){if(mounted.current){setError(describe(e));setMessage("导入失败，未虚报成功；请查看具体状态");}}
  finally{if(mounted.current)setWorking(false);}
 }
 async function inspect(resource:ResourceRecord){
  if(busyRef.current||disabled)return;
  setWorking(true);setError("");setPreview(null);setResolution(null);
  try{
   const result=await invoke<ResourceResolution>("resource_resolve",{sessionId,nodeId,resourceId:resource.resourceId});
   if(!mounted.current)return;
   if(result.nodeId!==nodeId||result.resource.resourceId.toLowerCase()!==resource.resourceId.toLowerCase())throw new Error("资源定位返回的联合身份不一致");
   setResolution(result);
   if(resource.resourceType==="image"){
    const src=await invoke<string>("resource_read_image",{sessionId,nodeId,resourceId:resource.resourceId});
    if(mounted.current)setPreview({id:resource.resourceId,name:resource.displayName,src});
   }
   if(mounted.current)setMessage("已核验当前节点资源："+resource.displayName);
  }catch(e){if(mounted.current)setError(describe(e));}
  finally{if(mounted.current)setWorking(false);}
 }
 const blocked=busy||disabled;
 return <section className="resource-panel" data-testid="resource-panel" data-node-id={nodeId} data-session-id={sessionId} data-busy={busy?"true":"false"} data-loaded={records!==null?"true":"false"}>
  <div className="resource-heading"><div><h3>当前节点资料</h3><p>单文件导入；图片通过当前节点清单引用。</p></div><button data-testid="resource-refresh" disabled={blocked} onClick={()=>void load()}>重新读取清单</button></div>
  <label className="resource-source">本地源文件<input data-testid="resource-source-path" value={source} disabled={blocked||readOnly} onChange={e=>setSource(e.target.value)} placeholder="选择文件或输入完整路径"/></label>
  <div className="resource-actions">
   <button data-testid="resource-pick-image" disabled={blocked||readOnly} onClick={()=>void pick("image")}>选择图片</button>
   <button data-testid="resource-pick-attachment" disabled={blocked||readOnly} onClick={()=>void pick("attachment")}>选择附件</button>
   <button data-testid="resource-import-image" disabled={blocked||readOnly||records===null} onClick={()=>void importFile("image")}>导入图片</button>
   <button data-testid="resource-import-attachment" disabled={blocked||readOnly||records===null} onClick={()=>void importFile("attachment")}>导入附件</button>
  </div>
  <p data-testid="resource-status" aria-live="polite">{busy?"正在处理当前节点资源…":message}</p>
  {error&&<pre role="alert" data-testid="resource-error" className="error">{error}</pre>}
  {records!==null&&<div className="resource-list" data-testid="resource-list">
   {records.length===0&&<p>当前节点资源清单为空</p>}
   {records.map(resource=><article className="resource-record" key={resource.resourceId} data-testid={"resource-"+resource.resourceId} data-resource-id={resource.resourceId}>
    <div><strong data-testid="resource-name">{resource.displayName}</strong><span className="resource-type">{resource.resourceType}</span><code>{resource.resourceId}</code><code className="resource-path">{resource.relativePath??resource.url}</code></div>
    <div className="resource-actions"><button data-testid={"resource-inspect-"+resource.resourceId} disabled={blocked} onClick={()=>void inspect(resource)}>{resource.resourceType==="image"?"预览与核验":"核验定位"}</button>
    {resource.resourceType==="image"&&<button data-testid={"resource-insert-"+resource.resourceId} disabled={blocked||!canInsert} onMouseDown={event=>event.preventDefault()} onClick={()=>{onInsertImage(resource);setMessage("图片引用已插入正文；请保存正文");}}>插入正文</button>}</div>
   </article>)}
  </div>}
  {preview&&<figure className="resource-preview" data-testid="resource-preview" data-resource-id={preview.id}><img src={preview.src} alt={preview.name}/><figcaption>{preview.name}</figcaption></figure>}
  {resolution&&<details className="resource-resolution" open><summary>当前节点定位结果</summary><pre data-testid="resource-resolution">{JSON.stringify(resolution,null,2)}</pre></details>}
 </section>;
}

