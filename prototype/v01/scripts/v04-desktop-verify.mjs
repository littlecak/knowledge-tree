import {chromium} from "playwright-core";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";

const evidence=path.resolve(process.env.V04_EVIDENCE??"../../docs/MVP-01/evidence-v04");
await fs.mkdir(evidence,{recursive:true});
const mode=process.argv[2]??"exercise";
const browser=await chromium.connectOverCDP("http://127.0.0.1:9222");
const page=browser.contexts()[0].pages()[0];
page.setDefaultTimeout(20000);
const results=[],errors=[],dialogs=[];
page.on("pageerror",error=>errors.push(error.message));
page.on("console",message=>{if(message.type()==="error")errors.push(message.text());});
page.on("dialog",async dialog=>{dialogs.push(dialog.message());await dialog.dismiss();});
const pass=(name,details)=>{results.push({name,status:"passed",details});console.log("PASS",name,JSON.stringify(details));};
const invoke=(command,args)=>page.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const attempt=(command,args)=>page.evaluate(async({command,args})=>{try{return {ok:true,value:await window.__TAURI_INTERNALS__.invoke(command,args)};}catch(error){return {ok:false,error};}},{command,args});
const sid=()=>page.getByTestId("workspace-info").getAttribute("data-session-id");
const snap=async()=>invoke("scanner_refresh",{sessionId:await sid()});
const hash=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
const fileHash=async file=>hash(await fs.readFile(file));

function normalizedWindowsPath(value){
 let result=value;
 if(result.startsWith("\\\\?\\UNC\\"))result="\\\\"+result.slice(8);
 else if(result.startsWith("\\\\?\\"))result=result.slice(4);
 return path.win32.normalize(result);
}
function assertScopedResource(root,nodeRelativePath,resolution){
 assert.equal(typeof resolution.path,"string","资源必须返回实际文件路径");
 const actual=normalizedWindowsPath(resolution.path),base=normalizedWindowsPath(root);
 const relative=path.win32.relative(base,actual);
 assert.ok(relative!==""&&relative!==".."&&!relative.startsWith("..\\")&&!path.win32.isAbsolute(relative),"解析结果必须属于当前知识库");
 const expected=normalizedWindowsPath(path.win32.join(root,nodeRelativePath,...resolution.resource.relativePath.split("/")));
 assert.equal(actual.toLowerCase(),expected.toLowerCase(),"解析路径必须精确对应当前 NodeId 的资源清单");
}

const panel=page.getByTestId("document-panel"),resources=page.getByTestId("resource-panel"),rich=page.getByTestId("rich-content");
const json=async file=>JSON.parse(await fs.readFile(file,"utf8"));
const writeJson=(file,value)=>fs.writeFile(file,JSON.stringify(value,null,2)+"\n");
async function click(id,command){
 await page.getByTestId(id).click();
 if(command)await page.getByTestId("status").filter({hasText:command+" 成功"}).waitFor();
}
async function open(root){await page.getByTestId("root-path").fill(root);await click("open-workspace","workspace_open");}
async function select(name,id){
 await click("node-"+name);
 await page.waitForFunction(id=>{const p=document.querySelector('[data-testid="document-panel"]'),r=document.querySelector('[data-testid="resource-panel"]');return p?.getAttribute("data-node-id")===id&&p.getAttribute("data-loaded")==="true"&&r?.getAttribute("data-node-id")===id&&r.getAttribute("data-loaded")==="true";},id);
}
async function save(){
 await page.keyboard.press("Control+s");
 await page.waitForFunction(()=>document.querySelector('[data-testid="document-error"]')||(document.querySelector('[data-testid="document-panel"]')?.getAttribute("data-dirty")==="false"&&document.querySelector('[data-testid="document-status"]')?.textContent.includes("正文保存成功")));
 assert.deepEqual(await page.getByTestId("document-error").allTextContents(),[]);
 assert.equal(await panel.getAttribute("data-dirty"),"false");
}
async function manifest(nodeId){return invoke("resource_list",{sessionId:await sid(),nodeId});}
async function resolve(nodeId,resourceId){return invoke("resource_resolve",{sessionId:await sid(),nodeId,resourceId});}
async function image(nodeId,resourceId){
 const data=await invoke("resource_read_image",{sessionId:await sid(),nodeId,resourceId});
 assert.match(data,/^data:image\/(?:png|jpeg);base64,/);
 return {sha256:hash(Buffer.from(data.split(",")[1],"base64")),mime:data.slice(5,data.indexOf(";"))};
}
async function inventory(root){
 const files={},directories=[];
 async function walk(dir){for(const entry of await fs.readdir(dir,{withFileTypes:true})){const full=path.join(dir,entry.name),rel=path.relative(root,full).split(path.sep).join("/");
  if(entry.isDirectory()){directories.push(rel);await walk(full);}else if(entry.isFile())files[rel]=await fileHash(full);else throw new Error("Unexpected non-ordinary fixture entry: "+full);
 }}
 await walk(root);return {directories:directories.sort(),files:Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b)))};
}
async function rendered(resourceId,expectedHash){
 await page.waitForFunction(id=>{const img=document.querySelector('[data-testid="rich-content"] figure[data-resource-id="'+id+'"] img');return img?.complete&&img.naturalWidth>0;},resourceId);
 const data=await rich.locator('figure[data-resource-id="'+resourceId+'"] img').first().getAttribute("src");
 assert.equal(hash(Buffer.from(data.split(",")[1],"base64")),expectedHash);
}
const plainImage=id=>({schemaVersion:1,updatedAt:"2026-11-20T00:00:00Z",document:{type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"当前节点图片引用验证"}]},{type:"resourceImage",attrs:{resourceId:id,alt:"节点独立图片",title:"节点图片",caption:"同 ResourceId，不同节点独立解析",width:"auto",height:"auto",align:"left"}}]}});
function pdfBytes(){
 const content="BT /F1 16 Tf 30 60 Td (V04 PDF attachment) Tj ET";
 const objects=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Kids [3 0 R] /Count 1 >>","<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>","<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>","<< /Length "+content.length+" >>\nstream\n"+content+"\nendstream"];
 let text="%PDF-1.4\n",offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(text));text+=(i+1)+" 0 obj\n"+objects[i]+"\nendobj\n";}
 const xref=Buffer.byteLength(text);text+="xref\n0 "+offsets.length+"\n0000000000 65535 f \n"+offsets.slice(1).map(offset=>String(offset).padStart(10,"0")+" 00000 n \n").join("")+"trailer\n<< /Size "+offsets.length+" /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
 return Buffer.from(text);
}
async function prepareFixtures(dir){
 await fs.mkdir(dir,{recursive:true});
 const generator=path.resolve("scripts/v04-fixtures.ps1");
 await fs.access(generator);
 const result=spawnSync("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",generator,"-OutputDirectory",dir],{encoding:"utf8",windowsHide:true});
 assert.equal(result.status,0,result.stderr||result.stdout);
 await fs.writeFile(path.join(dir,"参考 文件.pdf"),pdfBytes());
 await fs.writeFile(path.join(dir,"说明 文本.txt"),"V04 附件导入测试\n中文、空格与特殊字符 #。\n");
 return [path.join(dir,"甲/中文 图片 #1.png"),path.join(dir,"乙/中文 图片 #1.png"),path.join(dir,"照片 空格.jpg"),path.join(dir,"参考 文件.pdf"),path.join(dir,"参考 文档.docx"),path.join(dir,"说明 文本.txt")];
}
async function importUI(nodeId,source,resourceType){
 const before=(await manifest(nodeId)).manifest.resources;
 await page.getByTestId("resource-source-path").fill(source);
 await click(resourceType==="image"?"resource-import-image":"resource-import-attachment");
 await page.getByTestId("resource-status").filter({hasText:"导入成功："}).waitFor();
 assert.deepEqual(await page.getByTestId("resource-error").allTextContents(),[]);
 const after=(await manifest(nodeId)).manifest.resources;
 assert.equal(after.length,before.length+1);
 const previous=new Set(before.map(row=>row.resourceId));
 const added=after.filter(row=>!previous.has(row.resourceId));assert.equal(added.length,1);
 assert.equal(added[0].displayName,path.basename(source));assert.equal(added[0].resourceType,resourceType);
 assert.ok(!path.isAbsolute(added[0].relativePath));assert.ok(!added[0].relativePath.includes("\\"));
 const located=await resolve(nodeId,added[0].resourceId);assert.equal(located.nodeId,nodeId);assert.equal(located.sha256,await fileHash(source));assert.equal(await fileHash(located.path),located.sha256);
 return {source,sourceHash:await fileHash(source),resource:added[0],resolved:located};
}
try{
 await page.getByTestId("create-workspace").waitFor();
 if(mode==="reopen"){
  const prior=await json(path.join(evidence,"desktop-exercise.json"));
  await open(prior.migratedRoot);
  const current=await snap();assert.equal(current.workspace.workspaceId,prior.workspaceId);
  assert.deepEqual(current.nodes.map(n=>n.nodeId).sort(),Object.values(prior.ids).sort());
  assert.deepEqual(await inventory(prior.migratedRoot),prior.migratedInventory);
  for(const name of [prior.renamedName,"节点乙"]){
   const id=name===prior.renamedName?prior.ids["节点甲"]:prior.ids["节点乙"];
   await select(name,id);const img=await image(id,prior.sharedResourceId);assert.equal(img.sha256,prior.sharedHashes[id]);await rendered(prior.sharedResourceId,img.sha256);
   const resolution=await resolve(id,prior.sharedResourceId);assertScopedResource(prior.migratedRoot,name,resolution);
   pass("V04-05 新 Tauri 进程重新加载正文图片",{nodeId:id,resourceId:prior.sharedResourceId,sha256:img.sha256});
  }
  await panel.screenshot({path:path.join(evidence,"resources-reopened.png")});
  assert.deepEqual(await inventory(prior.migratedRoot),prior.migratedInventory);assert.deepEqual(errors,[]);
  await writeJson(path.join(evidence,"desktop-reopen.json"),{mode,results,errors,dialogs,appPid:process.env.V04_APP_PID??null});
 }else{
  const run=path.join(evidence,"test-data","run-"+Date.now()),root=path.join(run,"资源验证库"),fixtureDir=path.join(run,"外部导入源");
  const sources=await prepareFixtures(fixtureDir),sourceBefore=await inventory(fixtureDir);
  assert.notEqual(await fileHash(sources[0]),await fileHash(sources[1]));
  await page.getByTestId("root-path").fill(root);await page.getByTestId("workspace-name").fill("V04 资源清单验证");await click("create-workspace","workspace_create");
  for(const name of ["节点甲","节点乙"]){await page.getByTestId("parent").selectOption("");await page.getByTestId("node-name").fill(name);await click("create-topic","node_create");}
  const initial=await snap(),ids=Object.fromEntries(initial.nodes.map(n=>[n.title,n.nodeId])),workspaceId=initial.workspace.workspaceId;
  const a=ids["节点甲"],b=ids["节点乙"],directoryA=path.join(root,"节点甲"),directoryB=path.join(root,"节点乙"),manifestA=path.join(directoryA,".kg-resources.json"),manifestB=path.join(directoryB,".kg-resources.json");
  await select("节点甲",a);assert.deepEqual((await manifest(a)).manifest,{schemaVersion:1,resources:[]});
  assert.deepEqual((await manifest(b)).manifest,{schemaVersion:1,resources:[]});
  pass("V04-01 合法空清单按 NodeId 读取",{nodeIds:[a,b],schemaVersion:1});
  const imported=[];
  for(let i=0;i<sources.length;i++){
   imported.push(await importUI(a,sources[i],i<3?"image":"attachment"));
   if(i===0){await click("resource-inspect-"+imported[0].resource.resourceId);await page.getByTestId("resource-preview").waitFor();await resources.screenshot({path:path.join(evidence,"image-imported.png")});}
  }
  assert.equal(new Set(imported.map(item=>item.resource.resourceId)).size,6);
  assert.notEqual(imported[0].resource.relativePath,imported[1].resource.relativePath);assert.equal(imported[0].resource.displayName,imported[1].resource.displayName);
  assert.deepEqual(await inventory(fixtureDir),sourceBefore);
  assert.equal((await manifest(b)).manifest.resources.length,0);
  await resources.screenshot({path:path.join(evidence,"resource-list.png")});
  await click("resource-inspect-"+imported[3].resource.resourceId);await page.getByTestId("resource-resolution").waitFor();await resources.screenshot({path:path.join(evidence,"attachment-imported.png")});
  pass("V04-02 PNG/JPEG/中文空格/同名导入不覆盖",imported.slice(0,3));
  pass("V04-03 PDF/DOCX/TXT 完整复制与联合身份定位",imported.slice(3));
  await rich.click();await page.keyboard.press("Control+End");await click("resource-insert-"+imported[0].resource.resourceId);
  assert.equal(await panel.getAttribute("data-dirty"),"true");await rendered(imported[0].resource.resourceId,imported[0].sourceHash);await save();
  const contentA=await json(path.join(directoryA,"content.json"));
  assert.ok(JSON.stringify(contentA.document).includes(imported[0].resource.resourceId));
  assert.ok(!JSON.stringify(contentA).includes(fixtureDir));assert.ok(!JSON.stringify(contentA).includes(root));
  const beforeMarkdown=await fileHash(path.join(directoryA,"content.json"));
  for(let i=0;i<3;i++){await click("mode-markdown");assert.equal(await panel.getAttribute("data-mode"),"markdown");await click("mode-rich");assert.equal(await panel.getAttribute("data-mode"),"rich");}
  assert.equal(await fileHash(path.join(directoryA,"content.json")),beforeMarkdown);
  await rendered(imported[0].resource.resourceId,imported[0].sourceHash);await panel.screenshot({path:path.join(evidence,"body-imported-image.png")});
  await click("document-reload");await page.getByTestId("document-status").filter({hasText:"正文已加载"}).waitFor();await rendered(imported[0].resource.resourceId,imported[0].sourceHash);
  pass("V04-05 真实导入图片经 Tiptap 引用/保存/Markdown 往返",{nodeId:a,resourceId:imported[0].resource.resourceId,documentSha256:beforeMarkdown,markdownRoundTrips:3});

  await click("close-workspace");await page.getByTestId("workspace-info").waitFor({state:"detached"});
  const sharedResourceId=imported[0].resource.resourceId,relativeB="__kg_resources/images/节点乙 独立图.png";
  await fs.copyFile(sources[1],path.join(directoryB,relativeB));
  await writeJson(manifestB,{schemaVersion:1,resources:[{resourceId:sharedResourceId,resourceType:"image",displayName:"节点乙独立图片",relativePath:relativeB}]});
  await writeJson(path.join(directoryB,"content.json"),plainImage(sharedResourceId));
  await open(root);
  const sharedHashes={[a]:imported[0].sourceHash,[b]:await fileHash(sources[1])},scopeEvidence=[];
  for(const [name,id] of [["节点甲",a],["节点乙",b]]){
   await select(name,id);const resolved=await resolve(id,sharedResourceId),img=await image(id,sharedResourceId);assert.equal(resolved.sha256,sharedHashes[id]);assert.equal(img.sha256,sharedHashes[id]);await rendered(sharedResourceId,sharedHashes[id]);
   scopeEvidence.push({nodeId:id,resourceId:sharedResourceId,resolved,image:img});await panel.screenshot({path:path.join(evidence,id===a?"same-id-node-a.png":"same-id-node-b.png")});
  }
  assert.notEqual(scopeEvidence[0].image.sha256,scopeEvidence[1].image.sha256);
  const nodeBBefore=await inventory(directoryB);
  await select("节点甲",a);await importUI(a,sources[5],"attachment");assert.deepEqual(await inventory(directoryB),nodeBBefore);
  pass("V04-04 两节点相同 ResourceId 独立解析且甲节点变化不影响乙",scopeEvidence);

  const negative=[];
  async function fails(name,command,args,codes){
   const before=await inventory(root),sourceInventory=await inventory(fixtureDir),out=await attempt(command,{sessionId:await sid(),...args});
   assert.equal(out.ok,false,name+" unexpectedly succeeded");if(codes)assert.ok(codes.includes(out.error.code),name+" unexpected error: "+JSON.stringify(out.error));
   assert.deepEqual(await inventory(root),before,name+" changed fixture data");
   assert.deepEqual(await inventory(fixtureDir),sourceInventory,name+" changed import sources");
   negative.push({name,command,error:out.error,originalFilesUnchanged:true});return out.error;
  }
  await fails("源文件不存在","resource_import",{nodeId:a,sourcePath:path.join(fixtureDir,"不存在.png"),resourceType:"image"},["NOT_FOUND_CONFIRMED"]);
  await fails("源目标是目录","resource_import",{nodeId:a,sourcePath:fixtureDir,resourceType:"attachment"},["VALIDATION_FAILED"]);
  await fails("图片格式不支持","resource_import",{nodeId:a,sourcePath:sources[5],resourceType:"image"},["FORMAT_UNSUPPORTED"]);
  await fails("错误节点不回退查找另一节点资源","resource_resolve",{nodeId:b,resourceId:imported[1].resource.resourceId},["RESOURCE_MISSING"]);
  await fails("缺少 NodeId","resource_resolve",{resourceId:sharedResourceId});
  const goodManifestBytes=await fs.readFile(manifestA),goodManifest=JSON.parse(goodManifestBytes.toString("utf8"));
  try{
   await fs.writeFile(manifestA,"{broken");
   await fails("损坏清单拒绝读取","resource_list",{nodeId:a},["FORMAT_INVALID"]);
   await fails("损坏清单拒绝导入且不覆盖","resource_import",{nodeId:a,sourcePath:sources[0],resourceType:"image"},["FORMAT_INVALID"]);
   await click("resource-refresh");await page.getByTestId("resource-error").waitFor();await resources.screenshot({path:path.join(evidence,"manifest-error-protected.png")});
  }finally{await fs.writeFile(manifestA,goodManifestBytes);}
  try{
   await fs.unlink(manifestA);
   await fails("丢失清单不自动重建","resource_list",{nodeId:a},["NOT_FOUND_CONFIRMED"]);
   await fails("丢失清单拒绝导入","resource_import",{nodeId:a,sourcePath:sources[0],resourceType:"image"},["NOT_FOUND_CONFIRMED"]);
  }finally{await fs.writeFile(manifestA,goodManifestBytes);}
  try{
   await writeJson(manifestA,{...goodManifest,resources:[...goodManifest.resources,goodManifest.resources[0]]});
   await fails("同节点重复 ResourceId 报警","resource_list",{nodeId:a},["RESOURCE_ID_DUPLICATE"]);
   await fails("同节点重复 ResourceId 拒绝导入","resource_import",{nodeId:a,sourcePath:sources[0],resourceType:"image"},["RESOURCE_ID_DUPLICATE"]);
   assert.equal((await resolve(b,sharedResourceId)).sha256,sharedHashes[b]);
  }finally{await fs.writeFile(manifestA,goodManifestBytes);}
  try{
   const wrong=structuredClone(goodManifest);wrong.resources[0].relativePath="../节点乙/__kg_resources/images/节点乙 独立图.png";await writeJson(manifestA,wrong);
   await fails("越界相对路径被拒绝","resource_resolve",{nodeId:a,resourceId:sharedResourceId},["VALIDATION_FAILED"]);
   await fails("越界清单禁止继续导入","resource_import",{nodeId:a,sourcePath:sources[0],resourceType:"image"},["VALIDATION_FAILED"]);
  }finally{await fs.writeFile(manifestA,goodManifestBytes);}
  const imageA=path.join(directoryA,imported[0].resource.relativePath),away=imageA+".fixture-away";
  try{await fs.rename(imageA,away);await fails("已登记资源文件丢失保留原引用","resource_resolve",{nodeId:a,resourceId:sharedResourceId},["NOT_FOUND_CONFIRMED"]);assert.ok(JSON.stringify(await json(path.join(directoryA,"content.json"))).includes(sharedResourceId));}
  finally{await fs.rename(away,imageA);}
  try{
   await fs.chmod(manifestA,0o444);
   await fails("只读清单禁止导入","resource_import",{nodeId:a,sourcePath:sources[0],resourceType:"image"},["TEMP_UNAVAILABLE"]);
  }finally{await fs.chmod(manifestA,0o666);}
  await click("resource-refresh");await page.waitForFunction(()=>document.querySelector('[data-testid="resource-panel"]')?.getAttribute("data-loaded")==="true");
  await writeJson(path.join(evidence,"exceptions.json"),negative);
  pass("V04-07 清单/路径/缺失/唯一性异常保护",{cases:negative.length,originalFilesUnchanged:true});

  const manifestBeforeRename=await fileHash(manifestA),documentBeforeRename=await fileHash(path.join(directoryA,"content.json")),renamedName="节点甲 已重命名";
  await page.getByTestId("rename-name").fill(renamedName);await click("rename-node","node_rename");
  const renamed=await snap(),nodeA=renamed.nodes.find(node=>node.nodeId===a);assert.equal(nodeA.relativePath,renamedName);assert.equal(nodeA.nodeKind,"topic");
  await click("scan","scanner_refresh");await select(renamedName,a);await click("document-reload");await page.getByTestId("document-status").filter({hasText:"正文已加载"}).waitFor();
  assert.equal(await fileHash(path.join(root,renamedName,".kg-resources.json")),manifestBeforeRename);assert.equal(await fileHash(path.join(root,renamedName,"content.json")),documentBeforeRename);
  assert.equal((await resolve(a,sharedResourceId)).sha256,sharedHashes[a]);await rendered(sharedResourceId,sharedHashes[a]);await panel.screenshot({path:path.join(evidence,"node-renamed-image.png")});
  pass("V04-06 节点重命名保持 NodeId/ResourceId/清单及正文",{nodeId:a,renamedName,manifestSha256:manifestBeforeRename,documentSha256:documentBeforeRename});

  await click("close-workspace");await page.getByTestId("workspace-info").waitFor({state:"detached"});
  const sourceInventory=await inventory(root),migratedRoot=path.join(run,"迁移目标","资源验证库");
  await fs.mkdir(path.dirname(migratedRoot),{recursive:true});await fs.cp(root,migratedRoot,{recursive:true,errorOnExist:true,force:false});
  assert.deepEqual(await inventory(migratedRoot),sourceInventory);assert.deepEqual(await inventory(root),sourceInventory);
  await open(migratedRoot);const copied=await snap();assert.equal(copied.workspace.workspaceId,workspaceId);assert.deepEqual(copied.nodes.map(node=>node.nodeId).sort(),Object.values(ids).sort());
  const migration=[];
  for(const [name,id] of [[renamedName,a],["节点乙",b]]){
   await select(name,id);const m=await manifest(id),resolved=await resolve(id,sharedResourceId);assert.equal(resolved.sha256,sharedHashes[id]);assertScopedResource(migratedRoot,name,resolved);await rendered(sharedResourceId,sharedHashes[id]);migration.push({nodeId:id,resources:m.manifest.resources,resolved});
  }
  await panel.screenshot({path:path.join(evidence,"workspace-migrated-image.png")});
  const migratedInventory=await inventory(migratedRoot);assert.deepEqual(migratedInventory,sourceInventory);assert.deepEqual(await inventory(fixtureDir),sourceBefore);assert.deepEqual(errors,[]);
  pass("V04-06 关闭后整库复制迁移保持全部 ID/相对路径/资源哈希",{originalRoot:root,migratedRoot,workspaceId,migration});
  await writeJson(path.join(evidence,"file-hashes.json"),{sources:sourceBefore,imported:imported.map(({source,sourceHash,resource,resolved})=>({source,sourceHash,resource,targetHash:resolved.sha256})),sourceInventory,migratedInventory});
  await writeJson(path.join(evidence,"shared-resource-resolution.json"),scopeEvidence);
  await writeJson(path.join(evidence,"desktop-exercise.json"),{root,migratedRoot,fixtureDir,ids,workspaceId,renamedName,sharedResourceId,sharedHashes,imported,migration,migratedInventory,results,errors,dialogs,appPid:process.env.V04_APP_PID??null});
 }
 console.log("V04_DESKTOP_COMPLETE",mode);process.exit(0);
}catch(error){
 console.error(error);const suffix=Date.now();
 await page.screenshot({path:path.join(evidence,"failure-"+suffix+".png"),fullPage:true}).catch(()=>{});
 await writeJson(path.join(evidence,"failure-"+suffix+".json"),{error:String(error),stack:error.stack,results,errors,dialogs});
 process.exit(1);
}

