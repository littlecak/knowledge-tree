import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
const evidence=path.resolve("../../docs/MVP-01/evidence");
await fs.mkdir(evidence,{recursive:true});
const mode=process.argv[2]||"exercise";
const browser=await chromium.connectOverCDP("http://127.0.0.1:9222");
const page=browser.contexts()[0].pages()[0];
await page.waitForSelector('[data-testid="create-workspace"]');
page.on("pageerror",e=>console.error("PAGE_ERROR",e.message));
const log=[];
const record=(name,details)=>{log.push({name,status:"passed",details});console.log("PASS",name,JSON.stringify(details));};
const hash=async p=>crypto.createHash("sha256").update(await fs.readFile(p)).digest("hex");
const clickOk=async(testid,command)=>{await page.getByTestId(testid).click();await page.getByTestId("status").filter({hasText:command+" 成功"}).waitFor();};
const nodeId=async p=>await page.getByTestId("node-"+p).locator("code").innerText();
try{
 if(mode==="reopen"){
  const prior=JSON.parse(await fs.readFile(path.join(evidence,"desktop-exercise.json"),"utf8"));
  await page.getByTestId("root-path").fill(prior.root);
  await clickOk("open-workspace","workspace_open");
  const workspaceId=await page.getByTestId("workspace-info").locator("code").innerText();
  assert.equal(workspaceId,prior.workspaceId);
  for(const [rel,id]of Object.entries(prior.nodes)){assert.equal(await nodeId(rel),id);}
  await page.getByTestId("node-汽车工程/智能底盘技术").click();
  await page.screenshot({path:path.join(evidence,"desktop-reopened.png"),fullPage:true});
  record("实际进程重新启动后Workspace及所有NodeId保持",{workspaceId,nodes:prior.nodes});
  await fs.writeFile(path.join(evidence,"desktop-reopen.json"),JSON.stringify({mode,results:log,pidObserved:process.env.V01_APP_PID||null},null,2));
 }else{
  const runDir=path.join(evidence,"test-data","run-"+Date.now());
  await fs.mkdir(runDir,{recursive:true});
  const root=path.join(runDir,"测试知识库");
  await page.getByTestId("root-path").fill(root);
  await page.getByTestId("workspace-name").fill("V01 实际桌面测试");
  await clickOk("create-workspace","workspace_create");
  const workspaceId=await page.getByTestId("workspace-info").locator("code").innerText();
  const persisted=JSON.parse(await fs.readFile(path.join(root,"workspace.json"),"utf8"));
  assert.equal(workspaceId,persisted.workspaceId);
  record("Workspace真实创建与IPC读取",{workspaceId,root});
  const add=async(parentId,name,kind)=>{
   await page.getByTestId("parent").selectOption(parentId);
   await page.getByTestId("node-name").fill(name);
   await clickOk(kind==="category"?"create-category":"create-topic","node_create");
  };
  await add("","汽车工程","category");const car=await nodeId("汽车工程");
  await add(car,"智能底盘","category");const chassis=await nodeId("汽车工程/智能底盘");
  await add(chassis,"线控转向","topic");const linear=await nodeId("汽车工程/智能底盘/线控转向");
  await add(car,"电机控制","topic");const motor=await nodeId("汽车工程/电机控制");
  await add(motor,"控制方法","topic");
  await add("","计算机科学","category");
  record("Category/Topic及真实目录创建",{car,chassis,linear,motor});
  const beforeMeta=JSON.parse(await fs.readFile(path.join(root,"汽车工程","智能底盘",".kg-node.json"),"utf8"));
  await page.getByTestId("scan").click();
  await page.getByTestId("status").filter({hasText:"scanner_refresh 成功"}).waitFor();
  assert.equal(await nodeId("汽车工程/智能底盘"),chassis);
  record("重复扫描不重新生成NodeId",{chassis});
  const bodyHash=await hash(path.join(root,"汽车工程","智能底盘","content.json"));
  await page.getByTestId("node-汽车工程/智能底盘").click();
  await page.getByTestId("rename-name").fill("智能底盘技术");
  await clickOk("rename-node","node_rename");
  const after=JSON.parse(await fs.readFile(path.join(root,"汽车工程","智能底盘技术",".kg-node.json"),"utf8"));
  assert.equal(beforeMeta.nodeId,after.nodeId);assert.equal(beforeMeta.nodeKind,after.nodeKind);
  assert.equal(after.nodeId,chassis);
  assert.equal(await hash(path.join(root,"汽车工程","智能底盘技术","content.json")),bodyHash);
  assert.equal(await nodeId("汽车工程/智能底盘技术/线控转向"),linear);
  const comparison=JSON.parse(await page.getByTestId("rename-comparison").innerText());
  assert.equal(comparison.nodeIdUnchanged,true);assert.equal(comparison.after.parentId,car);
  record("实际目录重命名保持NodeId类型及子树",{before:beforeMeta.nodeId,after:after.nodeId,comparison});
  await page.screenshot({path:path.join(evidence,"desktop-renamed.png"),fullPage:true});
  const expectError=async(button,code)=>{
   await page.getByTestId(button).click();
   await page.getByTestId("error").waitFor();
   const error=JSON.parse(await page.getByTestId("error").innerText());assert.equal(error.code,code);record("异常-"+code,error);
  };
  const carHash=await hash(path.join(root,"汽车工程",".kg-node.json"));
  await page.getByTestId("parent").selectOption("");await page.getByTestId("node-name").fill("汽车工程");
  await expectError("create-category","NAME_EXISTS");assert.equal(await hash(path.join(root,"汽车工程",".kg-node.json")),carHash);
  await page.getByTestId("node-name").fill("非法?名称");await expectError("create-topic","VALIDATION_FAILED");
  await page.getByTestId("parent").selectOption(motor);await page.getByTestId("node-name").fill("非法分类");await expectError("create-category","INVALID_HIERARCHY");
  for(const [dir,code]of [["不存在","NOT_FOUND_CONFIRMED"],["缺少身份","NOT_FOUND_CONFIRMED"],["坏身份","FORMAT_INVALID"]]){
   const target=path.join(runDir,dir);
   if(dir!=="不存在")await fs.mkdir(target);
   if(dir==="坏身份")await fs.writeFile(path.join(target,"workspace.json"),"{bad");
   await page.getByTestId("root-path").fill(target);await expectError("open-workspace",code);
  }
  await page.getByTestId("root-path").fill(root);await clickOk("open-workspace","workspace_open");
  const missing=path.join(root,"缺元数据目录");await fs.mkdir(missing);
  await clickOk("scan","scanner_refresh");
  assert.match(await page.getByTestId("issues").innerText(),/NOT_FOUND_CONFIRMED/);
  assert.equal(await fs.stat(path.join(missing,".kg-node.json")).then(()=>true,()=>false),false);
  record("缺失节点元数据报警且无自动覆盖",{missing});
  await page.screenshot({path:path.join(evidence,"desktop-errors.png"),fullPage:true});
  await page.getByTestId("close-workspace").click();
  await page.getByTestId("status").filter({hasText:"知识库已关闭"}).waitFor();
  await clickOk("open-workspace","workspace_open");
  assert.equal(await page.getByTestId("workspace-info").locator("code").innerText(),workspaceId);
  assert.equal(await nodeId("汽车工程/智能底盘技术"),chassis);
  const nodes={};
  for(const rel of ["汽车工程","汽车工程/智能底盘技术","汽车工程/智能底盘技术/线控转向","汽车工程/电机控制","汽车工程/电机控制/控制方法","计算机科学"]){nodes[rel]=await nodeId(rel);}
  record("关闭知识库并重新打开身份保持",{workspaceId,nodes});
  await fs.writeFile(path.join(evidence,"desktop-exercise.json"),JSON.stringify({root,workspaceId,nodes,results:log},null,2));
 }
 console.log("DESKTOP_VERIFICATION_COMPLETE",mode);
 process.exit(0);
}catch(e){
 console.error(e);
 await page.screenshot({path:path.join(evidence,"desktop-failure.png"),fullPage:true}).catch(()=>{});
 await fs.writeFile(path.join(evidence,"desktop-failure.json"),JSON.stringify({error:String(e),results:log},null,2));
 process.exit(1);
}
