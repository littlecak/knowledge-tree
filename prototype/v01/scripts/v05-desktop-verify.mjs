import {chromium} from "playwright-core";import fs from "node:fs/promises";import path from "node:path";import crypto from "node:crypto";import assert from "node:assert/strict";import {execFileSync} from "node:child_process";
const ev=path.resolve("../../docs/MVP-01/evidence-v05");await fs.mkdir(ev,{recursive:true});
const browser=await chromium.connectOverCDP("http://127.0.0.1:9222"),page=browser.contexts()[0].pages()[0];page.setDefaultTimeout(15000);let dialogAction="accept";const results=[],errors=[],timeline=[];
page.on("pageerror",e=>errors.push(e.message));page.on("console",m=>{if(m.type()==="error")errors.push(m.text());});page.on("dialog",d=>d[dialogAction]());
const invoke=(command,args)=>page.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const attempt=(command,args)=>page.evaluate(async({command,args})=>{try{return{ok:true,value:await window.__TAURI_INTERNALS__.invoke(command,args)}}catch(error){return{ok:false,error}}},{command,args});
const sid=()=>page.getByTestId("workspace-info").getAttribute("data-session-id"),snap=async()=>invoke("sync_current",{sessionId:await sid()}),diag=async()=>invoke("sync_status",{sessionId:await sid()});
const sha=async p=>crypto.createHash("sha256").update(await fs.readFile(p)).digest("hex"),json=async p=>JSON.parse(await fs.readFile(p,"utf8")),write=(p,v)=>fs.writeFile(p,JSON.stringify(v,null,2)+"\n");
const wait=async(check,label)=>{const end=Date.now()+15000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,80));}throw new Error("Timeout: "+label)};
const click=async(id,cmd)=>{await page.getByTestId(id).click();if(cmd)await page.getByTestId("status").filter({hasText:cmd+" 成功"}).waitFor()};
const pass=(name,details)=>{results.push({name,status:"passed",details});console.log("PASS",name,JSON.stringify(details))};
const nodeAt=async rel=>(await snap()).nodes.find(n=>n.relativePath===rel);
const shown=async rel=>wait(async()=>await page.getByTestId("node-"+rel).count()===1,"frontend "+rel);
const select=async rel=>{await click("node-"+rel);await wait(async()=>await page.getByTestId("document-panel").getAttribute("data-loaded")==="true","doc load")};
const currentTime=()=>performance.now();
const pslit=s=>"'"+s.replaceAll("'","''")+"'";
const ps=code=>execFileSync("pwsh.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(code,"utf16le").toString("base64")],{windowsHide:true});
async function create(name,kind,parent=""){await page.getByTestId("parent").selectOption(parent);await page.getByTestId("node-name").fill(name);await click("create-"+kind,"node_create");return(await snap()).nodes.find(n=>n.title===name).nodeId;}
async function visibleGraph(mode){await click(mode==="tree"?"layout-tree":"layout-mindmap");await wait(async()=>{const a=page.getByTestId("graph-state");return await a.getAttribute("data-ready")==="true"&&await a.getAttribute("data-mode")===mode},"layout "+mode)}
try{
 const run=path.join(ev,"test-data","run-"+Date.now());await fs.mkdir(run,{recursive:true});const root=path.join(run,"活动库甲");
 await page.getByTestId("root-path").fill(root);await page.getByTestId("workspace-name").fill("V05 活动甲");await click("create-workspace","workspace_create");const initial=await diag();assert.equal(initial.fixtureMode,false);assert.equal(initial.intervalMs,1800000);assert.ok(initial.fullScans>=1);
 const a=await create("工程","category"),b=await create("其他","category"),topic=await create("主题","topic",b);
 await fs.writeFile(path.join(root,"根目录资料.txt"),"not node");await fs.writeFile(path.join(root,"工程/附件.txt"),"not child");await click("scan","scanner_refresh");
 assert.equal((await snap()).nodes.length,3);assert.ok(!(await snap()).nodes.some(n=>n.relativePath.includes("__kg_resources")||n.relativePath.startsWith(".kg")));
 await page.screenshot({path:path.join(ev,"before-external-folder.png"),fullPage:true});pass("V05-01 打开全扫/根资料/资源目录排除",{nodes:3,fullScans:(await diag()).fullScans});
 const newDir=path.join(root,"工程/外部新建"),started=currentTime();await fs.mkdir(newDir);await shown("工程/外部新建");const added=await nodeAt("工程/外部新建");assert.equal(added.nodeKind,"topic");assert.equal(added.parentId,a);
 const meta=await json(path.join(newDir,".kg-node.json"));assert.equal(meta.nodeId,added.nodeId);assert.equal(meta.schemaVersion,1);assert.deepEqual((await json(path.join(newDir,".kg-resources.json"))).resources,[]);
 await write(path.join(ev,"registered-node.json"),meta);await page.screenshot({path:path.join(ev,"after-external-folder.png"),fullPage:true});
 for(let i=0;i<6;i++)await fs.writeFile(path.join(newDir,"普通资料.txt"),String(i));
 await wait(async()=>(await diag()).rawEvents>0,"native events");assert.equal((await nodeAt("工程/外部新建")).nodeId,added.nodeId);
 pass("V05-02 实际Windows事件自动登记Topic/去重",{nodeId:added.nodeId,elapsedMs:currentTime()-started,metadata:meta});
 const bodyHash=await sha(path.join(newDir,"content.json")),manifestHash=await sha(path.join(newDir,".kg-resources.json")),nodeBytes=await fs.readFile(path.join(newDir,".kg-node.json"));
 await fs.unlink(path.join(newDir,".kg-node.json"));await wait(async()=>(await snap()).issues.some(i=>i.code==="NODE_IDENTITY_DAMAGED"),"missing metadata");
 await assert.rejects(fs.access(path.join(newDir,".kg-node.json")));assert.equal((await nodeAt("工程/外部新建")).nodeId,added.nodeId);
 await fs.writeFile(path.join(newDir,".kg-node.json"),nodeBytes);await wait(async()=>(await nodeAt("工程/外部新建"))?.availability==="available","original identity restored");
 pass("V05-02 已有节点元数据丢失不补写身份",{nodeId:added.nodeId,originalPreserved:true});
 await fs.rename(newDir,path.join(root,"工程/外部已改名"));await shown("工程/外部已改名");assert.equal((await nodeAt("工程/外部已改名")).nodeId,added.nodeId);
 await visibleGraph("tree");await visibleGraph("mindmap");await page.screenshot({path:path.join(ev,"external-renamed-mindmap.png"),fullPage:true});
 await fs.rename(path.join(root,"工程/外部已改名"),path.join(root,"其他/外部已改名"));await shown("其他/外部已改名");const moved=await nodeAt("其他/外部已改名");assert.equal(moved.parentId,b);assert.equal(moved.nodeId,added.nodeId);assert.equal(await sha(path.join(root,"其他/外部已改名/content.json")),bodyHash);assert.equal(await sha(path.join(root,"其他/外部已改名/.kg-resources.json")),manifestHash);
 await write(path.join(ev,"external-move.json"),{before:added,after:moved,bodyHash,manifestHash});
 await fs.rename(path.join(root,"工程"),path.join(root,"其他/主题/工程"));await shown("其他/主题/工程");await wait(async()=>(await snap()).issues.some(i=>i.code==="INVALID_HIERARCHY"),"illegal hierarchy");assert.equal((await nodeAt("其他/主题/工程")).nodeKind,"category");
 await fs.rename(path.join(root,"其他/主题/工程"),path.join(root,"工程"));await shown("工程");
 pass("V05-03 外部重命名/移动身份保持/非法层级仅报警",{nodeId:added.nodeId,parentId:b});
 const documentPath=path.join(root,"其他/外部已改名/content.json");await select("其他/外部已改名");
 const external={schemaVersion:1,updatedAt:new Date().toISOString(),document:{type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"外部Clean正文"}]}]}};
 await write(documentPath,external);await wait(async()=>(await page.getByTestId("rich-content").innerText()).includes("外部Clean正文"),"clean reload");
 await page.getByTestId("rich-content").click();await page.keyboard.press("Control+End");await page.keyboard.insertText(" 本地Dirty");
 assert.equal(await page.getByTestId("document-panel").getAttribute("data-dirty"),"true");
 external.document.content[0].content[0].text="外部新版本";await write(documentPath,external);
 await page.getByTestId("document-error").waitFor();assert.ok((await page.getByTestId("rich-content").innerText()).includes("本地Dirty"));
 await page.keyboard.press("Control+s");await wait(async()=>(await page.getByTestId("document-error").innerText()).includes("CONFLICT_EXTERNAL"),"external conflict");
 assert.equal((await json(documentPath)).document.content[0].content[0].text,"外部新版本");
 await page.getByTestId("document-panel").screenshot({path:path.join(ev,"dirty-external-protected.png")});
 pass("V05 正文Clean重载/Dirty保留/保存拒写",{nodeId:added.nodeId});
 const beforeDelete=await snap();await fs.rm(path.join(root,"其他/外部已改名"),{recursive:true});await wait(async()=>!(await snap()).nodes.some(n=>n.nodeId===added.nodeId),"deleted node");await wait(async()=>await page.getByTestId("node-其他/外部已改名").count()===0,"deleted frontend");
 assert.ok((await page.getByTestId("rich-content").innerText()).includes("本地Dirty"));await page.keyboard.press("Control+s");await wait(async()=>(await page.getByTestId("document-error").innerText()).includes("节点不可用"),"deleted write blocked");
 const bad=await attempt("document_save",{sessionId:await sid(),nodeId:added.nodeId,loadedFingerprint:{sha256:"none",size:0,modifiedAtMs:"0"},editRevision:1,content:external});assert.equal(bad.ok,false);
 await assert.rejects(fs.access(path.join(root,"其他/外部已改名")));await write(path.join(ev,"external-delete.json"),{before:beforeDelete,after:await snap(),backendError:bad,dirtyRetained:true});
 await select("其他/主题");
 // A real directory-list permission failure; preserve identity instead of interpreting it as deletion.
 const denied=path.join(root,"工程"),acl=path.join(run,"original-acl.txt");const aclPrefix="$ErrorActionPreference='Stop';$p="+pslit(denied)+";";
 ps(aclPrefix+"$a=Get-Acl -LiteralPath $p;$a.Sddl | Set-Content -LiteralPath "+pslit(acl)+";$r=New-Object System.Security.AccessControl.FileSystemAccessRule([System.Security.Principal.WindowsIdentity]::GetCurrent().User,[System.Security.AccessControl.FileSystemRights]::ListDirectory,[System.Security.AccessControl.AccessControlType]::Deny);$a.AddAccessRule($r);Set-Acl -LiteralPath $p -AclObject $a");
 try{await click("scan","scanner_refresh");const inaccessible=(await snap()).nodes.find(n=>n.nodeId===a);assert.ok(inaccessible);assert.equal(inaccessible.availability,"inaccessible");await write(path.join(ev,"temporary-unavailable.json"),{node:inaccessible,issues:(await snap()).issues});}
 finally{ps(aclPrefix+"$a=Get-Acl -LiteralPath $p;$a.SetSecurityDescriptorSddlForm((Get-Content -LiteralPath "+pslit(acl)+" -Raw).Trim());Set-Acl -LiteralPath $p -AclObject $a");}
 await click("scan","scanner_refresh");pass("V05-04 删除拒写/Dirty保持/真实临时不可访问保留身份",{deletedId:added.nodeId,unavailableId:a});
 const mr=path.join(root,"工程/.kg-resources.json"),original=await fs.readFile(mr);await fs.writeFile(mr,JSON.stringify({schemaVersion:1,resources:[]},null,1));
 await wait(async()=>(await snap()).issues.some(i=>i.code==="MANAGED_EXTERNAL"&&i.path.includes(".kg-resources.json")),"managed manifest alarm");
 const rr=await attempt("resource_list",{sessionId:await sid(),nodeId:a});assert.equal(rr.ok,false);assert.ok(["MANAGED_EXTERNAL","NODE_UNAVAILABLE"].includes(rr.error.code));assert.equal((await attempt("document_load",{sessionId:await sid(),nodeId:topic})).ok,true);
 await page.screenshot({path:path.join(ev,"managed-file-alarm.png"),fullPage:true});await fs.writeFile(mr,original);await wait(async()=>(await nodeAt("工程"))?.availability==="available","managed original restored");
 const fullBefore=(await diag()).fullScans;await fs.mkdir(path.join(root,"手动刷新节点"));await click("scan","scanner_refresh");await shown("手动刷新节点");assert.ok((await diag()).fullScans>fullBefore);pass("V05-05 手动刷新执行完整扫描",{fullScans:(await diag()).fullScans});
 await select("其他/主题");const ticks=(await diag()).lightChecks;
 await wait(async()=>(await diag()).lightChecks>ticks,"accelerated timer");const light=(await diag()).audits.filter(a=>a.reason==="light").at(-1);
 assert.equal(light.recursive,false);assert.ok(light.enumerated.length<=1);assert.ok(!light.enumerated.includes("工程"));assert.equal((await diag()).intervalMs,1800000);
 await write(path.join(ev,"light-scope.json"),{defaultMs:1800000,testIntervalMs:1000,light,lightChecks:(await diag()).lightChecks});pass("V05-06 缩短测试时钟触发，正式30分钟，局部一层",{light});
 const fullBeforeLoss=(await diag()).fullScans;await fs.mkdir(path.join(root,"事件丢失后节点"));await invoke("v05_test_loss",{sessionId:await sid()});await wait(async()=>(await diag()).fullScans>fullBeforeLoss,"full recovery");await shown("事件丢失后节点");await fs.mkdir(path.join(root,"补扫后继续监控"));await shown("补扫后继续监控");await write(path.join(ev,"loss-recovery.json"),await diag());pass("V05-07 测试丢失标志进入真实补扫分支后继续监听",{fullScans:(await diag()).fullScans});
 const sidA=await sid(),diagA=await diag();timeline.push({sessionId:sidA,root,state:"active",diagnostics:diagA});
 await page.getByTestId("root-path").fill(path.join(run,"活动库乙"));await page.getByTestId("workspace-name").fill("V05 活动乙");await click("create-workspace","workspace_create");const sidB=await sid();assert.notEqual(sidA,sidB);
 await fs.mkdir(path.join(root,"非活动库不得登记"));await fs.mkdir(path.join(run,"活动库乙/乙新增"));await shown("乙新增");await new Promise(r=>setTimeout(r,1300));assert.equal((await snap()).nodes.length,1);await assert.rejects(fs.access(path.join(root,"非活动库不得登记/.kg-node.json")));
 assert.equal((await attempt("sync_current",{sessionId:sidA})).error.code,"SESSION_EXPIRED");timeline.push({sessionId:sidB,root:path.join(run,"活动库乙"),state:"active",diagnostics:await diag()});
 await click("close-workspace");await fs.mkdir(path.join(run,"活动库乙/关闭后不得登记"));await new Promise(r=>setTimeout(r,500));await assert.rejects(fs.access(path.join(run,"活动库乙/关闭后不得登记/.kg-node.json")));assert.equal((await attempt("sync_status",{sessionId:sidB})).error.code,"SESSION_EXPIRED");
 await write(path.join(ev,"lifecycle.json"),{timeline,closedB:true,oldSessionRejected:true,inactiveFoldersUninitialized:true});pass("V05-08 单活动库切换/停止/旧代次拒绝",{sidA,sidB});
 assert.deepEqual(errors,[]);await write(path.join(ev,"event-audits.json"),diagA);await write(path.join(ev,"desktop-exercise.json"),{root,run,ids:{a,b,topic,added:added.nodeId},results,errors,timeline});
 console.log("V05_DESKTOP_COMPLETE");
}catch(e){console.error(e);const suffix=Date.now();await page.screenshot({path:path.join(ev,"failure-"+suffix+".png"),fullPage:true}).catch(()=>{});await write(path.join(ev,"failure-"+suffix+".json"),{message:String(e),stack:e.stack,results,errors});process.exitCode=1;}
finally{await browser.close();}


