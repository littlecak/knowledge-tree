import {chromium} from "playwright-core";import fs from "node:fs/promises";import path from "node:path";import assert from "node:assert/strict";import {execFileSync} from "node:child_process";
const ev=path.resolve("../../docs/MVP-01/evidence-v05"),root=path.join(ev,"default-build","run-"+Date.now(),"库");await fs.mkdir(path.dirname(root),{recursive:true});
const b=await chromium.connectOverCDP("http://127.0.0.1:9222"),p=b.contexts()[0].pages()[0];p.setDefaultTimeout(15000);
const invoke=(command,args)=>p.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args}),sid=()=>p.getByTestId("workspace-info").getAttribute("data-session-id");
const wait=async f=>{const end=Date.now()+15000;while(Date.now()<end){if(await f())return;await new Promise(r=>setTimeout(r,70));}throw Error("default smoke timeout")};
const ps=s=>execFileSync("pwsh.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(s,"utf16le").toString("base64")],{windowsHide:true}),q=s=>"'"+s.replaceAll("'","''")+"'";
try{
 await p.getByTestId("root-path").fill(root);await p.getByTestId("workspace-name").fill("标准构建验证");await p.getByTestId("create-workspace").click();await p.getByTestId("status").filter({hasText:"workspace_create 成功"}).waitFor();
 const id=await sid(),first=await invoke("sync_status",{sessionId:id});assert.equal(first.fixtureMode,false);assert.equal(first.intervalMs,1800000);
 await fs.mkdir(path.join(root,"暂不可访问"));await fs.mkdir(path.join(root,"正常"));
 await wait(async()=>await p.getByTestId("node-暂不可访问").count()===1&&await p.getByTestId("node-正常").count()===1);
 const snapshot=await invoke("sync_current",{sessionId:id}),target=path.join(root,"暂不可访问"),aclFile=path.join(path.dirname(root),"acl.txt"),prefix="$ErrorActionPreference='Stop';$p="+q(target)+";";
 ps(prefix+"$a=Get-Acl -LiteralPath $p;$a.Sddl | Set-Content -LiteralPath "+q(aclFile)+";$rights=[System.Security.AccessControl.FileSystemRights]::ListDirectory -bor [System.Security.AccessControl.FileSystemRights]::ReadAttributes;$r=New-Object System.Security.AccessControl.FileSystemAccessRule([System.Security.Principal.WindowsIdentity]::GetCurrent().User,$rights,[System.Security.AccessControl.AccessControlType]::Deny);$a.AddAccessRule($r);Set-Acl -LiteralPath $p -AclObject $a");
 let inaccessible;
 try{await p.getByTestId("scan").click();await p.getByTestId("status").filter({hasText:"scanner_refresh 成功"}).waitFor();inaccessible=await invoke("sync_current",{sessionId:id});const item=inaccessible.nodes.find(n=>n.title==="暂不可访问");assert.ok(item);assert.equal(item.availability,"inaccessible");assert.equal(inaccessible.nodes.find(n=>n.title==="正常").availability,"available");}
 finally{ps(prefix+"$a=Get-Acl -LiteralPath $p;$a.SetSecurityDescriptorSddlForm((Get-Content -LiteralPath "+q(aclFile)+" -Raw).Trim());Set-Acl -LiteralPath $p -AclObject $a");}
 await p.getByTestId("scan").click();await new Promise(r=>setTimeout(r,1400));const normal=await invoke("sync_status",{sessionId:id});assert.equal(normal.lightChecks,0);
 const injected=await p.evaluate(async sessionId=>{try{await window.__TAURI_INTERNALS__.invoke("v05_test_loss",{sessionId});return {accepted:true}}catch(e){return {accepted:false,error:String(e)}}},id);assert.equal(injected.accepted,false);
 const final=await invoke("sync_current",{sessionId:id});assert.deepEqual(final.nodes.map(n=>n.nodeId).sort(),snapshot.nodes.map(n=>n.nodeId).sort());
 await p.screenshot({path:path.join(ev,"default-build-monitoring.png"),fullPage:true});await p.getByTestId("close-workspace").click();const close=p.waitForEvent("close");await p.evaluate(()=>window.__TAURI_INTERNALS__.invoke("plugin:window|close",{label:"main"})).catch(e=>{if(!String(e).includes("closed"))throw e});await close;
 await fs.writeFile(path.join(ev,"default-build-smoke.json"),JSON.stringify({passed:true,root,defaultIntervalMs:normal.intervalMs,fixtureMode:normal.fixtureMode,lightChecks:normal.lightChecks,testOnlyEnvironmentIgnored:true,testInjectionRejected:injected,inaccessibleSnapshot:inaccessible,finalSnapshot:final,normalWindowClosed:true,at:new Date().toISOString()},null,2));console.log("PASS default build native events, default clock, injection rejected, real attribute/list denial preserves only affected node, normal close");
}catch(e){console.error(e);await fs.writeFile(path.join(ev,"default-build-failure.json"),JSON.stringify({message:String(e),stack:e.stack},null,2));process.exitCode=1;}finally{await b.close();}

