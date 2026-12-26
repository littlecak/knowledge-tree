import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const project = fileURLToPath(new URL("../", import.meta.url));
const evidence = path.resolve(process.argv[2] ?? path.join(project,"../../docs/MVP-01/evidence-v06"));
const executable = path.resolve(process.argv[3] ?? path.join(project,"src-tauri/target/debug/knowledge-tree-v01.exe"));
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kg-v06-"));
const root = path.join(testRoot,"双进程库");
const cloned = path.join(testRoot,"同身份副本");
const alternate = path.join(testRoot,"备用测试库");
const results = [];
const processes = [];
const errors = [];
const now = () => performance.now();
const json = (name, data) => fs.writeFile(path.join(evidence,name),JSON.stringify(data,null,2));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const body = name => path.join(root,name,"content.json");
const sqlite = workspace => path.join(workspace,".kg","index.sqlite");
const document = text => ({type:"doc",content:[{type:"paragraph",content:[{type:"text",text}]}]});
const textOf = data => data.document.content[0]?.content?.[0]?.text ?? "";
const disk = async (name="正文一") => textOf(JSON.parse(await fs.readFile(body(name),"utf8")));
const external = (text,name="正文一") => fs.writeFile(body(name),JSON.stringify({
  schemaVersion:1,document:document(text),updatedAt:new Date().toISOString(),
}));
async function inspect(root, relative=""){
  const directory=path.join(root,relative);
  const items=(await fs.readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
  const list=[];
  for(const item of items){
    const name=path.join(relative,item.name);
    const full=path.join(root,name);
    const stat=await fs.stat(full);
    list.push(item.isDirectory()?{name,directory:true,modified:stat.mtimeMs}:
      {name,bytes:stat.size,modified:stat.mtimeMs,sha256:hash(await fs.readFile(full))});
    if(item.isDirectory())list.push(...await inspect(root,name));
  }
  return list;
}
async function until(fn,message,timeout=18000){
  const end=now()+timeout;
  let cause;
  do{
    try {const value=await fn();if(value)return value;}catch(e){cause=e;}
    await sleep(65);
  }while(now()<end);
  throw new Error(message,{cause});
}
async function getPort(){
  const server=net.createServer();
  await new Promise((resolve,reject)=>server.listen(0,"127.0.0.1",resolve).on("error",reject));
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}
async function start(label,env={}){
  const port=await getPort();
  const cache=await fs.mkdtemp(path.join(testRoot,"webview-"));
  const remote="http://127.0.0.1:"+port;
  const child=spawn(executable,[],{cwd:path.dirname(executable),windowsHide:true,stdio:"ignore",env:{
    ...process.env,...env,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+port,
    WEBVIEW2_USER_DATA_FOLDER:cache,
  }});
  child.on("error",e=>errors.push(e.message));
  processes.push(child);
  await until(async()=>{const response=await fetch(remote+"/json/list");return (await response.json()).some(t=>t.type==="page");},"WebView2 调试页不可用 "+label,24000);
  const browser=await chromium.connectOverCDP(remote);
  const page=browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(15000);
  page.on("pageerror",e=>errors.push(label+" "+e.message));
  const app={label,child,page,pid:child.pid,port};
  await clickReady(app);
  return app;
}
function visible(app,id){return app.page.getByTestId(id);}
async function clickReady(app){await visible(app,"open-workspace").waitFor();}
async function invoke(app,cmd,args={}){
  return app.page.evaluate(async ({cmd,args})=>{
    try{return {value:await window.__TAURI_INTERNALS__.invoke(cmd,args)};}
    catch(error){return {error};}
  },{cmd,args}).then(({value,error})=>{if(error)throw error;return value;});
}
async function attempt(app,cmd,args,code){
  try{await invoke(app,cmd,args);}
  catch(error){assert.equal(error.code,code,cmd+" "+JSON.stringify(error));return {cmd,error};}
  throw new Error(cmd+" should be rejected");
}
async function role(app){
  const text=await visible(app,"workspace-role").textContent();
  return text.split(" ")[0];
}
async function session(app){return visible(app,"workspace-info").getAttribute("data-session-id");}
async function open(app,workspace,expected,create=false){
  await visible(app,"root-path").fill(workspace);
  const before=await visible(app,"workspace-info").count()?await session(app):null;
  await visible(app,create?"create-workspace":"open-workspace").click();
  await until(async()=>await visible(app,"workspace-info").count()&&await session(app)!==before,"知识库未打开 "+await visible(app,"status").textContent());
  assert.equal(await role(app),expected);
  return session(app);
}
async function close(app){
  await visible(app,"close-workspace").click();
  await visible(app,"workspace-info").waitFor({state:"detached"});
}
async function normalExit(app){
  await invoke(app,"plugin:window|close",{label:"main"}).catch(()=>{});
  await until(()=>app.child.exitCode!==null,"正常关窗后进程未退出");
}
async function forceExit(app){
  assert(app.child.kill());
  await until(()=>app.child.exitCode!==null||app.child.signalCode!==null,"测试进程未退出");
}
async function createNode(app,name){
  await visible(app,"node-name").fill(name);
  await visible(app,"create-topic").click();
  await visible(app,"node-"+name).waitFor();
  return (await invoke(app,"sync_current",{sessionId:await session(app)})).nodes.find(n=>n.title===name).nodeId;
}
async function select(app,name){
  const panel=visible(app,"document-panel");
  await visible(app,"node-"+name).click();
  await panel.filter({hasText:name+" · 正文"}).waitFor();
  await until(async()=>await panel.getAttribute("data-loaded")==="true","正文未加载 "+name);
}
async function edit(app,text){
  const editor=visible(app,"rich-content");
  await editor.click();
  await app.page.keyboard.press("Control+a");
  await app.page.keyboard.insertText(text);
  await until(async()=>await visible(app,"document-panel").getAttribute("data-dirty")==="true","正文未变 Dirty");
}
async function expectText(app,text){
  await until(async()=>(await visible(app,"rich-content").innerText()).includes(text),"未加载正文 "+text);
}
async function save(app){
  await app.page.keyboard.press("Control+s");
  await until(async()=>await visible(app,"document-panel").getAttribute("data-dirty")==="false","保存未清理 Dirty");
}
async function pass(name, details){
  results.push({name,details});
  console.log("PASS",name);
  await json("desktop-results.json",{testRoot,executable,results,errors});
}
async function draftPath(id){
  return path.join(root,".kg","drafts","conflict-"+id.toLowerCase()+".json");
}

async function standard(){
  const writer=await start("A");
  const sidA=await open(writer,root,"Writer",true);
  const one=await createNode(writer,"正文一");
  const two=await createNode(writer,"正文二");
  const source=path.join(testRoot,"测试资源.txt");
  await fs.writeFile(source,"V06 resource source");
  const rid=(await invoke(writer,"resource_import",{sessionId:sidA,nodeId:one,sourcePath:source,resourceType:"attachment"})).resourceId;
  await select(writer,"正文一");
  await edit(writer,"写入检查");
  await save(writer);
  assert.equal(await disk(),"写入检查");
  await sleep(650);
  await fs.cp(root,cloned,{recursive:true});
  await fs.rename(sqlite(cloned),sqlite(cloned)+".saved");
  await fs.mkdir(path.join(cloned,"Reader 待登记"));
  const cloneBefore=await inspect(cloned);
  const reader=await start("B");
  let sidB=await open(reader,cloned,"Reader");
  const aLock=(await invoke(writer,"sync_status",{sessionId:sidA})).lock;
  const bLock=(await invoke(reader,"sync_status",{sessionId:sidB})).lock;
  assert.equal(aLock.processId,writer.pid);assert.equal(bLock.processId,reader.pid);
  assert.notEqual(aLock.processId,bLock.processId);
  assert.equal(aLock.name,bLock.name);assert.equal(aLock.waitResult,0);assert.equal(bLock.waitResult,258);
  assert(aLock.ownerThreadId);assert.equal(bLock.ownerThreadId,null);
  assert((await invoke(reader,"sync_current",{sessionId:sidB})).issues.some(i=>i.code==="REGISTRATION_PENDING"));
  await attempt(reader,"index_status",{sessionId:sidB},"INDEX_UNAVAILABLE");
  await visible(reader,"scan").click();
  await select(reader,"正文一");
  await expectText(reader,"写入检查");
  await close(reader);
  const cloneAfter=await inspect(cloned);
  assert.deepEqual(cloneAfter,cloneBefore);
  await fs.writeFile(sqlite(cloned),"不是 SQLite 数据库");
  const brokenBefore=await inspect(cloned);
  sidB=await open(reader,cloned,"Reader");
  await attempt(reader,"index_status",{sessionId:sidB},"INDEX_UNAVAILABLE");
  await select(reader,"正文一");
  await expectText(reader,"写入检查");
  await close(reader);
  const brokenAfter=await inspect(cloned);
  assert.deepEqual(brokenAfter,brokenBefore);
  await json("reader-invalid-index.json",{before:brokenBefore,after:brokenAfter});
  await pass("V06-01 跨路径同身份互斥与进程数据",{aLock,bLock,ports:[writer.port,reader.port]});
  const before=await inspect(root);
  sidB=await open(reader,root,"Reader");
  await select(reader,"正文一");
  await expectText(reader,"写入检查");
  const roleScreenshots=["writer.png","reader.png"];
  await writer.page.screenshot({path:path.join(evidence,roleScreenshots[0])});
  await reader.page.screenshot({path:path.join(evidence,roleScreenshots[1])});
  assert.equal(await visible(reader,"rich-content").getAttribute("contenteditable"),"false");
  assert.equal(await visible(reader,"create-topic").isDisabled(),true);
  assert.equal(await visible(reader,"resource-import-attachment").isDisabled(),true);
  const existing=await invoke(reader,"index_status",{sessionId:sidB});
  assert.deepEqual(existing,{nodeCount:2,resourceCount:1,readOnly:true,queryOnly:true,busyTimeoutMs:1000});
  const resource=await invoke(reader,"resource_resolve",{sessionId:sidB,nodeId:one,resourceId:rid});
  assert.equal(resource.sha256,hash(await fs.readFile(source)));
  const documentDto=await invoke(reader,"document_load",{sessionId:sidB,nodeId:one});
  for(const id of ["layout-mindmap","layout-tree"]){
    await visible(reader,id).click();
  }
  await reader.page.keyboard.press("Control+s");
  const denials=[];
  for(const [cmd,args] of [
    ["node_create",{parentId:null,name:"拒绝节点",nodeKind:"topic"}],
    ["node_rename",{nodeId:one,name:"拒绝重命名"}],
    ["document_save",{nodeId:one,loadedFingerprint:documentDto.fingerprint,editRevision:1,content:documentDto.content}],
    ["resource_import",{nodeId:one,sourcePath:source,resourceType:"attachment"}],
    ["index_refresh",{}],["document_conflict_protect",{nodeId:one,base:documentDto,
      local:{content:documentDto.content,editRevision:1,markdown:null,markdownValid:true}}],
  ])denials.push(await attempt(reader,cmd,{sessionId:sidB,...args},"READ_ONLY"));
  await visible(reader,"scan").click();
  await close(reader);
  const after=await inspect(root);
  assert.deepEqual(after,before);
  await json("reader-inventory.json",{before,after,cloneBefore,cloneAfter});
  await json("reader-denials.json",denials);
  await pass("V06-02/03 Reader 零写入、后台待登记、后端拒写",{entries:before.length,cloneEntries:cloneBefore.length,denials:denials.map(d=>d.cmd),roleScreenshots});

  sidB=await open(reader,root,"Reader");
  await select(reader,"正文一");
  const started=now();
  await edit(writer,"首次计时");
  await sleep(4400);
  await edit(writer,"最后编辑后空闲");
  const last=now();
  await sleep(Math.max(0,started+30700-now()));
  assert.equal(await disk(),"写入检查","首次编辑 30 秒时不应提前保存");
  const checkedBefore=now()-last;
  await until(async()=>await disk()==="最后编辑后空闲","未在最后编辑 30 秒后保存",10000);
  const savedAfter=now()-last;
  assert(savedAfter>=29800&&savedAfter<35000,{savedAfter});
  await expectText(reader,"最后编辑后空闲");
  await pass("V06-04 真实 30 秒和连续编辑重置",{firstToLastMs:last-started,checkedBeforeMs:checkedBefore,savedAfterMs:savedAfter});

  await edit(writer,"节点切换保存");
  await select(writer,"正文二");
  assert.equal(await disk(),"节点切换保存");
  await edit(writer,"立即手动保存");
  const manualAt=now();
  await save(writer);
  assert.equal(await disk("正文二"),"立即手动保存");
  const manualMs=now()-manualAt;
  await select(writer,"正文一");
  await external("Clean 有效外改");
  await expectText(writer,"Clean 有效外改");
  await edit(writer,"三版本本地");
  await external("三版本外部");
  const conflict=visible(writer,"document-conflict");
  await conflict.waitFor();
  const file=await draftPath(one);
  const draft=JSON.parse(await fs.readFile(file,"utf8"));
  assert.equal(textOf(draft.base.content),"Clean 有效外改");
  assert.equal(textOf(draft.local.content),"三版本本地");
  assert.equal(textOf(draft.external.content),"三版本外部");
  assert.equal(draft.external.fingerprint.sha256,hash(await fs.readFile(body("正文一"))));
  assert.match(draft.localSha256,/^[a-f0-9]{64}$/);
  await json("three-versions.json",draft);
  await conflict.screenshot({path:path.join(evidence,"conflict.png")});
  await writer.page.keyboard.press("Control+s");
  await visible(writer,"node-正文二").click();
  assert.equal(await visible(writer,"document-panel").getAttribute("data-node-id"),one);
  assert.equal(await disk(),"三版本外部");
  await visible(writer,"conflict-external").click();
  await conflict.waitFor({state:"detached"});
  assert.equal(await disk(),"三版本外部");
  await fs.access(file).then(()=>assert.fail("未清理冲突"),()=>{});
  await edit(writer,"保留本地结果");
  await external("被拒绝的外部版本");
  await conflict.waitFor();
  const stale=JSON.parse(await fs.readFile(file,"utf8"));
  await external("再次外部更新");
  const rejected=await attempt(writer,"document_conflict_resolve",{
    sessionId:sidA,nodeId:one,conflictId:stale.conflictId,generation:stale.generation,choice:"local",
  },"CONFLICT_STALE");
  assert.equal(await disk(),"再次外部更新");
  await until(async()=>Number(await conflict.getAttribute("data-generation"))>stale.generation,"新冲突代次未显示");
  await visible(writer,"conflict-local").click();
  await conflict.waitFor({state:"detached"});
  assert.equal(await disk(),"保留本地结果");
  await edit(writer,"手动处理本地");
  await external("手动处理外部");
  await conflict.waitFor();
  await visible(writer,"conflict-manual").click();
  await visible(writer,"conflict-manual-content").fill(JSON.stringify(document("手动处理结果")));
  await visible(writer,"conflict-manual-save").click();
  await conflict.waitFor({state:"detached"});
  assert.equal(await disk(),"手动处理结果");
  await fs.access(file).then(()=>assert.fail("未清理冲突"),()=>{});
  await pass("V06-05 Clean 重载、三版本、三种处理、过期确认拒绝",{rejected,conflictId:draft.conflictId});

  const freshPath=path.join(root,"外部待登记");
  await fs.mkdir(freshPath);
  await visible(reader,"node-外部待登记").waitFor();
  const scanA=await invoke(writer,"sync_current",{sessionId:sidA});
  const scanB=await invoke(reader,"sync_current",{sessionId:sidB});
  assert.equal(scanA.nodes.find(n=>n.title==="外部待登记").nodeId,scanB.nodes.find(n=>n.title==="外部待登记").nodeId);
  await select(writer,"正文二");
  await visible(writer,"rename-name").fill("改名的正文二");
  await visible(writer,"rename-node").click();
  await visible(reader,"node-改名的正文二").waitFor();
  await until(async()=>!(await invoke(reader,"sync_current",{sessionId:sidB})).issues.some(i=>i.code==="MANAGED_EXTERNAL"),"Reader 错将 Writer 提交视为外改");
  const secondRid=(await invoke(writer,"resource_import",{sessionId:sidA,nodeId:two,sourcePath:source,resourceType:"attachment"})).resourceId;
  await until(async()=>(await invoke(reader,"resource_list",{sessionId:sidB,nodeId:two})).manifest.resources.some(r=>r.resourceId===secondRid),"Reader 未观察到 Writer 的合法清单");
  const index=await invoke(reader,"index_status",{sessionId:sidB});
  assert.equal(index.nodeCount,3);assert.equal(index.resourceCount,2);
  const db=new DatabaseSync(sqlite(root));
  let busy;
  try{
    const journal=db.prepare("PRAGMA journal_mode").get().journal_mode;
    assert.equal(journal,"delete");
    db.exec("BEGIN IMMEDIATE");
    assert.equal((await invoke(reader,"index_status",{sessionId:sidB})).resourceCount,2);
    db.exec("ROLLBACK; BEGIN EXCLUSIVE");
    const begin=now();
    const denial=await attempt(reader,"index_status",{sessionId:sidB},"INDEX_BUSY");
    busy={elapsedMs:now()-begin,denial,journal};
    assert(busy.elapsedMs>=900&&busy.elapsedMs<4500);
    db.exec("ROLLBACK; BEGIN IMMEDIATE");
    const row=db.prepare("INSERT INTO resources_index (node_id,resource_id,resource_type,display_name,availability) VALUES (?,?,?,?,?)");
    row.run(two,rid,"attachment","同 ID 不同节点","available");
    assert.throws(()=>row.run(one,rid,"attachment","同节点重复","available"),/UNIQUE constraint failed/);
    db.exec("ROLLBACK");
  }finally{db.close();}
  assert.equal((await invoke(reader,"index_status",{sessionId:sidB})).resourceCount,2);
  await json("sqlite-concurrency.json",{index,busy,jointConstraint:true});
  await pass("V06-06 SQLite 真只读、联合键、忙等待及恢复",{index,busy});

  await edit(writer,"切库前自动提交");
  const sidNew=await open(writer,alternate,"Writer",true);
  assert.notEqual(sidA,sidNew);
  assert.equal(await disk("改名的正文二"),"切库前自动提交");
  assert.equal(await role(reader),"Reader");
  await attempt(writer,"node_create",{sessionId:sidA,parentId:null,name:"过期请求",nodeKind:"topic"},"SESSION_EXPIRED");
  await fs.mkdir(path.join(root,"切走后旧任务"));
  await sleep(750);
  await fs.access(path.join(root,"切走后旧任务",".kg-node.json")).then(()=>assert.fail("旧任务继续登记"),()=>{});
  const sidBack=await open(writer,root,"Writer");
  await select(writer,"正文一");
  await edit(writer,"异常重开的本地版本");
  await external("异常重开的外部版本");
  await conflict.waitFor();
  const beforeCrash=JSON.parse(await fs.readFile(file,"utf8"));
  await forceExit(writer);
  assert.equal(await role(reader),"Reader");
  await attempt(reader,"workspace_open",{rootPath:root},"REOPEN_REQUIRED");
  await close(reader);
  sidB=await open(reader,root,"Writer");
  await select(reader,"正文一");
  await visible(reader,"document-conflict").waitFor();
  assert.equal((await fs.readFile(file,"utf8")).includes(beforeCrash.conflictId),true);
  await visible(reader,"conflict-local").click();
  await visible(reader,"document-conflict").waitFor({state:"detached"});
  assert.equal(await disk(),"异常重开的本地版本");
  await fs.access(file).then(()=>assert.fail("恢复解决后未清理"),()=>{});
  await pass("V06-07 V05 协作、停旧任务、拒绝旧会话，V06-01/05 异常退出和恢复",{sidA,sidBack,sidNew,conflict:beforeCrash.conflictId});

  await fs.chmod(body("正文一"),0o444);
  try{
    await edit(reader,"只读目标保留输入");
    await visible(reader,"document-save").click();
    await until(async()=>await visible(reader,"document-dirty").textContent()==="保存失败","未显示失败");
    assert.equal(await visible(reader,"document-panel").getAttribute("data-dirty"),"true");
    assert.equal(await disk(),"异常重开的本地版本");
    await visible(reader,"node-改名的正文二").click();
    assert.equal(await visible(reader,"document-panel").getAttribute("data-node-id"),one);
  }finally{await fs.chmod(body("正文一"),0o666);}
  await save(reader);
  const observer=await start("C");
  await open(observer,root,"Reader");
  await edit(reader,"正常关窗保存");
  await normalExit(reader);
  assert.equal(await disk(),"正常关窗保存");
  assert.equal(await role(observer),"Reader");
  await close(observer);
  await open(observer,root,"Writer");
  await normalExit(observer);
  await pass("V06-01/04 正常关窗释放、保存失败仍 Dirty、节点和库切换保存",{manualMs,normalClose:true});
  assert.deepEqual(errors,[]);
}
async function isolated(){
  const barrier=path.join(testRoot,"replace-barrier");
  await fs.mkdir(barrier);
  const writer=await start("V06 isolated",{
    KG_V06_TEST_SAVE_RESPONSE_MS:"1300",
    KG_V06_TEST_REPLACE_BARRIER:barrier,
  });
  const sid=await open(writer,root,"Writer",true);
  const id=await createNode(writer,"正文一");
  await select(writer,"正文一");
  await edit(writer,"提交修订 r");
  const panel=visible(writer,"document-panel");
  const r=Number(await panel.getAttribute("data-edit-revision"));
  await writer.page.keyboard.press("Control+s");
  await until(async()=>await visible(writer,"document-dirty").textContent()==="正在保存","没有进入保存中");
  await until(async()=>await disk()==="提交修订 r","旧修订尚未真实落盘");
  await edit(writer,"保存中新增 r+1");
  const r1=Number(await panel.getAttribute("data-edit-revision"));
  assert(r1>r);
  await until(async()=>await panel.getAttribute("data-saved-revision")===String(r),"旧修订未返回");
  assert.equal(await panel.getAttribute("data-dirty"),"true");
  assert.equal(await disk(),"提交修订 r");
  await expectText(writer,"保存中新增 r+1");
  const beforeNext={r,r1,saved:Number(await panel.getAttribute("data-saved-revision")),dirty:true};
  await save(writer);
  assert.equal(await disk(),"保存中新增 r+1");
  await pass("V06-04 隔离回包延时验证保存中继续编辑",beforeNext);

  await edit(writer,"替换竞争的本地版本");
  await fs.writeFile(path.join(barrier,"arm"),"arm");
  await writer.page.keyboard.press("Control+s");
  await until(()=>fs.access(path.join(barrier,"ready")).then(()=>true,()=>false),"未到达 ReplaceFileW 前屏障");
  await external("替换竞争的外部版本");
  const externalHash=hash(await fs.readFile(body("正文一")));
  await fs.writeFile(path.join(barrier,"release"),"release");
  const conflict=visible(writer,"document-conflict");
  await conflict.waitFor();
  const conflictFile=await draftPath(id);
  const draft=JSON.parse(await fs.readFile(conflictFile,"utf8"));
  assert.equal(textOf(draft.base.content),"保存中新增 r+1");
  assert.equal(textOf(draft.local.content),"替换竞争的本地版本");
  assert.equal(textOf(draft.external.content),"替换竞争的外部版本");
  assert.equal(draft.external.fingerprint.sha256,externalHash);
  assert.equal(await disk(),"替换竞争的本地版本");
  const backup=path.join(root,".kg","drafts","save-"+draft.replacedOperations[0],"replaced.json");
  assert.equal(hash(await fs.readFile(backup)),externalHash);
  assert.equal(await panel.getAttribute("data-dirty"),"true");
  await json("replace-race.json",{draft,externalHash,actualBackupHash:hash(await fs.readFile(backup))});
  await visible(writer,"conflict-external").click();
  await conflict.waitFor({state:"detached"});
  assert.equal(await disk(),"替换竞争的外部版本");
  await assert.rejects(fs.access(backup));
  await assert.rejects(fs.access(conflictFile));

  const drafts=path.join(root,".kg","drafts");
  await fs.rename(drafts,drafts+"-original");
  await fs.writeFile(drafts,"故障夹具阻止访问冲突目录");
  await edit(writer,"保护失败仍保留本地");
  await external("保护失败保留外部");
  await visible(writer,"conflict-retry").waitFor();
  assert.equal(await panel.getAttribute("data-dirty"),"true");
  await expectText(writer,"保护失败仍保留本地");
  assert.equal(await disk(),"保护失败保留外部");
  await until(async()=>(await visible(writer,"document-error").textContent()).includes("保护失败"),"未说明保护失败");
  await fs.unlink(drafts);
  await fs.rename(drafts+"-original",drafts);
  await visible(writer,"conflict-retry").click();
  await conflict.waitFor();
  await visible(writer,"conflict-external").click();
  await conflict.waitFor({state:"detached"});
  await pass("V06-05 真实 ReplaceFileW 窗口、实际旧版与保护失败恢复",{sid,externalHash});
  await normalExit(writer);
  assert.deepEqual(errors,[]);
}
await fs.mkdir(evidence,{recursive:true});
try{
  if(process.argv[4]==="isolated")await isolated();else await standard();
  await json("desktop-final.json",{testRoot,results,errors,passed:true});
}catch(error){
  await json("desktop-failure.json",{error:String(error),cause:error?.cause,stack:error?.stack,results,errors,testRoot});
  console.error(error);
  process.exitCode=1;
}finally{
  for(const child of processes)if(child.exitCode===null&&child.signalCode===null)child.kill();
  // Close CDP sockets after the real processes close.
  setTimeout(()=>process.exit(process.exitCode??0),300).unref();
}
