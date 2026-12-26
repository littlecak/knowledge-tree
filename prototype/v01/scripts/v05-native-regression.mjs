import {chromium} from "playwright-core";import fs from "node:fs/promises";import path from "node:path";import crypto from "node:crypto";import assert from "node:assert/strict";
const ev=path.resolve("../../docs/MVP-01/evidence-v05"),prior=JSON.parse(await fs.readFile(path.join(ev,"v04-regression/docs/MVP-01/evidence-v04/desktop-exercise.json"),"utf8"));
const root=path.join(ev,"native-regression","run-"+Date.now(),"库");await fs.mkdir(path.dirname(root),{recursive:true});await fs.cp(prior.migratedRoot,root,{recursive:true,errorOnExist:true,force:false});
const browser=await chromium.connectOverCDP("http://127.0.0.1:9222"),page=browser.contexts()[0].pages()[0];page.setDefaultTimeout(15000);const errors=[];page.on("pageerror",e=>errors.push(e.message));page.on("dialog",d=>d.accept());
const invoke=(command,args)=>page.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const sid=()=>page.getByTestId("workspace-info").getAttribute("data-session-id"),hash=b=>crypto.createHash("sha256").update(b).digest("hex"),fileHash=async p=>hash(await fs.readFile(p));
const wait=async fn=>{const until=Date.now()+15000;while(Date.now()<until){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw new Error("native integration timeout")};
try{
 await page.getByTestId("root-path").fill(root);await page.getByTestId("open-workspace").click();await page.getByTestId("status").filter({hasText:"workspace_open 成功"}).waitFor();
 const id=prior.ids["节点甲"],sharedId=prior.sharedResourceId;await page.getByTestId("node-"+prior.renamedName).click();await wait(async()=>await page.getByTestId("document-panel").getAttribute("data-loaded")==="true");
 assert.equal((await invoke("sync_status",{sessionId:await sid()})).fixtureMode,false);
 const before=await invoke("resource_list",{sessionId:await sid(),nodeId:id}),bodyPath=path.join(root,prior.renamedName,"content.json"),bodyHash=await fileHash(bodyPath);
 const source=path.join(path.dirname(root),"监控期间 导入.txt");await fs.writeFile(source,"正常App导入与监控协作");
 await page.getByTestId("resource-source-path").fill(source);await page.getByTestId("resource-import-attachment").click();await page.getByTestId("resource-status").filter({hasText:"导入成功："}).waitFor();
 const after=await invoke("resource_list",{sessionId:await sid(),nodeId:id});assert.equal(after.manifest.resources.length,before.manifest.resources.length+1);
 await new Promise(r=>setTimeout(r,600));assert.equal((await invoke("sync_current",{sessionId:await sid()})).nodes.find(n=>n.nodeId===id).availability,"available");
 assert.equal(await fileHash(bodyPath),bodyHash);assert.deepEqual(await page.getByTestId("resource-error").allTextContents(),[]);
 const imageRecord=after.manifest.resources.find(r=>r.resourceId===sharedId),imagePath=path.join(root,prior.renamedName,imageRecord.relativePath);
 const replacement=path.join(root,"节点乙",prior.migration[1].resources[0].relativePath),expected=await fileHash(replacement);
 await page.getByTestId("rich-content").click();await page.keyboard.press("Control+End");await page.keyboard.press("ArrowRight");await page.keyboard.press("Enter");await page.keyboard.insertText("保留本地未保存内容");
 assert.equal(await page.getByTestId("document-panel").getAttribute("data-dirty"),"true");await fs.copyFile(replacement,imagePath);
 await wait(async()=>{const src=await page.getByTestId("rich-content").locator('figure[data-resource-id="'+sharedId+'"] img').getAttribute("src");return src&&hash(Buffer.from(src.split(",")[1],"base64"))===expected;});
 assert.equal(await page.getByTestId("document-panel").getAttribute("data-dirty"),"true");assert.ok((await page.getByTestId("rich-content").innerText()).includes("保留本地未保存内容"));
 await page.keyboard.press("Control+s");await page.getByTestId("document-status").filter({hasText:"正文保存成功"}).waitFor();assert.equal(await page.getByTestId("document-panel").getAttribute("data-dirty"),"false");
 await page.getByTestId("document-panel").screenshot({path:path.join(ev,"native-resource-refresh.png")});
 const workspacePath=path.join(root,"workspace.json"),workspace=await fs.readFile(workspacePath);let w=JSON.parse(workspace);w.theme="dark";await fs.writeFile(workspacePath,JSON.stringify(w));
 await wait(async()=>(await invoke("sync_current",{sessionId:await sid()})).issues.some(i=>i.code==="MANAGED_EXTERNAL"&&i.path.endsWith("workspace.json")));
 assert.equal((await invoke("sync_current",{sessionId:await sid()})).workspace.theme,"light");
 const blocked=await page.evaluate(async args=>{try{await window.__TAURI_INTERNALS__.invoke("node_create",args);return false}catch(e){return e}},{sessionId:await sid(),parentId:null,name:"不得创建",nodeKind:"topic"});assert.equal(blocked.code,"MANAGED_EXTERNAL");await assert.rejects(fs.access(path.join(root,"不得创建")));await fs.writeFile(workspacePath,workspace);
 const jp=path.join(root,".kg/operation-journal.json"),journal=await fs.readFile(jp);await fs.writeFile(jp,'{"schemaVersion":1,"pending":[{"unknown":true}]}');
 await wait(async()=>(await invoke("sync_current",{sessionId:await sid()})).issues.some(i=>i.path.endsWith("operation-journal.json")&&i.code==="MANAGED_EXTERNAL"));await fs.writeFile(jp,journal);
 const diag=await invoke("sync_status",{sessionId:await sid()});await page.getByTestId("close-workspace").click();assert.deepEqual(errors,[]);
 await fs.writeFile(path.join(ev,"native-regression.json"),JSON.stringify({passed:true,root,fixtureMode:false,sourceHash:await fileHash(source),importBefore:before.manifest.resources.length,importAfter:after.manifest.resources.length,externalImageHash:expected,dirtyKept:true,workspaceChangeRejected:true,journalChangeAlerted:true,diagnostics:diag,errors},null,2));
 console.log("PASS native monitoring: App import acknowledged, external image refreshed, Dirty kept, workspace/journal abnormal writes alarmed");
}catch(e){console.error(e);await page.screenshot({path:path.join(ev,"native-regression-failure.png"),fullPage:true}).catch(()=>{});await fs.writeFile(path.join(ev,"native-regression-failure.json"),JSON.stringify({message:String(e),stack:e.stack,errors},null,2));process.exitCode=1;}finally{await browser.close();}

