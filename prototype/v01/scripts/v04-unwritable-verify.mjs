import {chromium} from "playwright-core";
import fs from "node:fs/promises";import path from "node:path";import {execFileSync} from "node:child_process";import assert from "node:assert/strict";import crypto from "node:crypto";
const evidence=path.resolve("../../docs/MVP-01/evidence-v04"),base=path.join(evidence,"acl-test","run-"+Date.now());await fs.mkdir(base,{recursive:true});
const b=await chromium.connectOverCDP("http://127.0.0.1:9222"),p=b.contexts()[0].pages()[0];
const invoke=(command,args)=>p.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const psLiteral=s=>"'"+s.replaceAll("'","''")+"'";
const ps=script=>execFileSync("pwsh.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],{windowsHide:true,encoding:"utf8"});
const hash=async f=>crypto.createHash("sha256").update(await fs.readFile(f)).digest("hex");
let aclSet=false,result;
try{
 const snap=await invoke("workspace_create",{rootPath:path.join(base,"库"),workspaceName:"不可写目录验证"}),sessionId=snap.sessionId;
 const s=await invoke("node_create",{sessionId,parentId:null,name:"附件节点",nodeKind:"topic"}),nodeId=s.nodes[0].nodeId;
 const node=path.join(base,"库/附件节点"),target=path.join(node,"__kg_resources/attachments"),manifest=path.join(node,".kg-resources.json"),acl=path.join(base,"original-acl.txt"),source=path.join(base,"源.txt");await fs.writeFile(source,"V04 original source");
 const before={manifest:await hash(manifest),source:await hash(source),files:await fs.readdir(target)};
 const prefix="$ErrorActionPreference='Stop';$p="+psLiteral(target)+";";
 ps(prefix+"$a=Get-Acl -LiteralPath $p;$a.Sddl | Set-Content -LiteralPath "+psLiteral(acl)+";$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;$r=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,[System.Security.AccessControl.FileSystemRights]::WriteData,[System.Security.AccessControl.AccessControlType]::Deny);$a.AddAccessRule($r);Set-Acl -LiteralPath $p -AclObject $a");aclSet=true;
 try{
  result=await p.evaluate(async args=>{try{return {ok:true,value:await window.__TAURI_INTERNALS__.invoke("resource_import",args)};}catch(error){return {ok:false,error};}},{sessionId,nodeId,sourcePath:source,resourceType:"attachment"});
  assert.equal(result.ok,false);assert.ok(["TEMP_UNAVAILABLE","IO_ERROR"].includes(result.error.code));assert.equal(await hash(manifest),before.manifest);assert.equal(await hash(source),before.source);assert.deepEqual(await fs.readdir(target),before.files);
 }finally{ps(prefix+"$a=Get-Acl -LiteralPath $p;$a.SetSecurityDescriptorSddlForm((Get-Content -LiteralPath "+psLiteral(acl)+" -Raw).Trim());Set-Acl -LiteralPath $p -AclObject $a");aclSet=false;}
 await invoke("workspace_close",{sessionId});
 await fs.writeFile(path.join(evidence,"unwritable-directory.json"),JSON.stringify({passed:true,base,nodeId,target,result,before,aclRestored:true},null,2));
 console.log("PASS actual NTFS target directory denied write; source/manifest/files unchanged; original ACL restored",JSON.stringify(result));
}catch(e){console.error(e);await fs.writeFile(path.join(evidence,"unwritable-directory-failure.json"),JSON.stringify({message:String(e),aclSet,result,base},null,2));process.exitCode=1;}
finally{await b.close();}


