import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {chromium} from "playwright-core";

const [output, binary, mode="standard", ...scope]=process.argv.slice(2);
assert(output&&binary&&["standard","isolated","performance"].includes(mode));
const evidence=path.resolve(output);
const executable=path.resolve(binary);
const temporary=await fs.mkdtemp(path.join(os.tmpdir(),"kg-d1-04-"));
const config=path.join(temporary,"app-config");
const children=[];
const results=[];
const errors=[];
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const buildSha256=sha(await fs.readFile(executable));
const writeJson=(file,value)=>fs.writeFile(file,JSON.stringify(value,null,2)+"\n");
const record=(name,value)=>writeJson(path.join(evidence,name),value);
const readJson=async file=>JSON.parse(await fs.readFile(file,"utf8"));
const managedFile=root=>path.join(root,".kg/logs/managed-state.json");
const journalFile=root=>path.join(root,".kg/operation-journal.json");

async function until(check,message,limit=20000){
  const deadline=performance.now()+limit;
  let cause;
  while(performance.now()<deadline){
    try{const result=await check();if(result)return result;}catch(error){cause=error;}
    await sleep(65);
  }
  throw new Error(message,{cause});
}

async function inventory(root){
  const result=[];
  async function visit(relative){
    const target=path.join(root,relative);
    const stat=await fs.lstat(target,{bigint:true});
    const entry={path:relative,mtimeNs:String(stat.mtimeNs),size:String(stat.size)};
    if(stat.isDirectory()){
      result.push({...entry,kind:"directory"});
      for(const name of (await fs.readdir(target)).sort())await visit(path.posix.join(relative,name));
    }else{
      assert(stat.isFile(),target);
      result.push({...entry,kind:"file",sha256:sha(await fs.readFile(target))});
    }
  }
  await visit(".");
  return result;
}

async function steady(root){
  return until(async()=>{
    const before=await inventory(root);
    await sleep(600);
    const after=await inventory(root);
    return JSON.stringify(before)===JSON.stringify(after)&&after;
  },"workspace did not settle");
}

const business=async(root,metadata=true)=>(await inventory(root))
  .filter(item=>item.kind==="file"&&(metadata||!item.path.endsWith(".kg-node.json")))
  .map(({path,sha256})=>({path,sha256}));
const absence=file=>assert.rejects(fs.lstat(file),error=>error.code==="ENOENT");
const ui=(app,id)=>app.page.getByTestId(id);
const byPath=(snapshot,relativePath)=>snapshot.nodes.find(node=>node.relativePath===relativePath);

async function start(label,env={}){
  const server=net.createServer();
  await new Promise((resolve,reject)=>server.listen(0,"127.0.0.1",resolve).on("error",reject));
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));
  const browserUrl="http://127.0.0.1:"+port;
  const cache=await fs.mkdtemp(path.join(temporary,"webview-"));
  const spawnedAt=performance.now();
  const child=spawn(executable,[],{cwd:path.dirname(executable),windowsHide:true,stdio:"ignore",env:{
    ...process.env,
    KG_LOCAL_CONFIG_DIR:config,
    KG_D1_02_TEST_OPERATION_BARRIER:"",
    KG_D1_01_TEST_INIT_BARRIER:"",
    KG_V05_FIXTURES:"",KG_V05_TEST_INTERVAL_MS:"",
    KG_V06_TEST_REPLACE_BARRIER:"",KG_V06_TEST_SAVE_RESPONSE_MS:"",
    ...env,
    WEBVIEW2_USER_DATA_FOLDER:cache,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+port,
  }});
  children.push(child);
  child.on("error",error=>errors.push(label+": "+error.message));
  await until(async()=>{
    const response=await fetch(browserUrl+"/json/list",{signal:AbortSignal.timeout(1200)});
    return (await response.json()).some(tab=>tab.type==="page");
  },label+" WebView2 not available",35000);
  const browser=await chromium.connectOverCDP(browserUrl);
  const page=browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(25000);
  page.on("pageerror",error=>errors.push(label+": "+error.message));
  const app={label,child,page,pid:child.pid,port};
  await ui(app,"open-workspace").waitFor();
  app.startupMs=performance.now()-spawnedAt;
  return app;
}

async function invoke(app,command,args={}){
  const response=await app.page.evaluate(async({command,args})=>{
    try{return {ok:true,value:await window.__TAURI_INTERNALS__.invoke(command,args)};}
    catch(error){return {ok:false,error};}
  },{command,args});
  if(!response.ok)throw response.error;
  return response.value;
}

async function reject(app,command,args,codes){
  try{await invoke(app,command,args);}
  catch(error){
    assert([codes].flat().includes(error.code),command+": "+JSON.stringify(error));
    return {command,args,error};
  }
  assert.fail(command+" succeeded unexpectedly");
}

function nodeRequest(sessionId,nodeId,more={}){
  return {sessionId,nodeId,...more};
}
function current(app,sessionId){return invoke(app,"sync_current",{sessionId});}
async function open(app,root,role,create=false,timeout=30000){
  const before=await ui(app,"workspace-info").getAttribute("data-session-id",{timeout:200}).catch(()=>null);
  await ui(app,"root-path").fill(root);
  if(create)await ui(app,"workspace-name").fill("阶段一独立测试库");
  await ui(app,create?"create-workspace":"open-workspace").click();
  const sessionId=await until(async()=>{
    const after=await ui(app,"workspace-info").getAttribute("data-session-id",{timeout:500}).catch(()=>null);
    return after&&after!==before&&after;
  },app.label+" did not open "+root,timeout);
  const snapshot=await current(app,sessionId);
  assert.equal(snapshot.role,role);
  return snapshot;
}

async function close(app){
  await ui(app,"close-workspace").click();
  await ui(app,"workspace-info").waitFor({state:"detached"});
}

async function exit(app,force=false){
  if(force)assert(app.child.kill(),app.label);
  else await invoke(app,"plugin:window|close",{label:"main"}).catch(()=>{});
  await until(()=>app.child.exitCode!==null||app.child.signalCode!==null,app.label+" did not exit");
  if(!force)assert.equal(app.child.exitCode,0);
}

async function create(app,sessionId,name,parentId=null,nodeKind="topic"){
  return invoke(app,"node_create",{sessionId,name,parentId,nodeKind});
}
async function pass(id,value){
  results.push({...value,id,status:"passed"});
  await record("desktop-"+mode+"-progress.json",{results,errors,buildSha256,temporary});
  console.log("PASS",id);
}

async function standard(){
  const root=path.join(temporary,"operation-fixture");
  const sentinel=path.join(temporary,"standard-barrier");
  await fs.mkdir(sentinel);
  const arm=path.join(sentinel,"arm");
  await fs.writeFile(arm,"nodeMove:prepared");
  const writer=await start("Writer",{KG_D1_02_TEST_OPERATION_BARRIER:sentinel});
  const reader=await start("Reader");
  let snapshot=await open(writer,root,"Writer",true);
  const sid=snapshot.sessionId;
  const a=byPath(await create(writer,sid,"车辆",null,"category"),"车辆").nodeId;
  const b=byPath(await create(writer,sid,"控制",null,"category"),"控制").nodeId;
  const c=byPath(await create(writer,sid,"车辆子分类",a,"category"),"车辆/车辆子分类").nodeId;
  const topic=byPath(await create(writer,sid,"智能制动",a),"车辆/智能制动").nodeId;
  const child=byPath(await create(writer,sid,"算法",topic),"车辆/智能制动/算法").nodeId;
  const source=path.join(temporary,"fixture.txt");
  await fs.writeFile(source,"D1-04 independent attachment");
  const resource=await invoke(writer,"resource_import",nodeRequest(sid,topic,{sourcePath:source,resourceType:"attachment"}));
  const loaded=await invoke(writer,"document_load",nodeRequest(sid,topic));
  const content={...loaded.content,document:{type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"独立正文"}]}]}};
  await invoke(writer,"document_save",nodeRequest(sid,topic,{loadedFingerprint:loaded.fingerprint,editRevision:1,content,base:loaded}));

  const original=path.join(root,"车辆","智能制动");
  const originalBusiness=await business(original);
  const rejected=[];
  rejected.push(await reject(writer,"node_move",nodeRequest(sid,topic,{parentId:child}),"NODE_CYCLE"));
  rejected.push(await reject(writer,"node_change_kind",nodeRequest(sid,a,{nodeKind:"topic"}),"INVALID_HIERARCHY"));
  rejected.push(await reject(writer,"node_change_kind",nodeRequest(sid,child,{nodeKind:"category"}),"INVALID_HIERARCHY"));
  rejected.push(await reject(writer,"node_move",nodeRequest(sid,c,{parentId:topic}),"INVALID_HIERARCHY"));
  snapshot=await invoke(writer,"node_move",nodeRequest(sid,topic,{parentId:b}));
  assert.equal(byPath(snapshot,"控制/智能制动").nodeId,topic);
  assert.equal(byPath(snapshot,"控制/智能制动/算法").nodeId,child);
  const moved=path.join(root,"控制","智能制动");
  await absence(original);
  assert.deepEqual(await business(moved),originalBusiness);
  await absence(path.join(sentinel,"ready"));
  assert.equal(await fs.readFile(arm,"utf8"),"nodeMove:prepared");
  const movingLedger=await readJson(managedFile(root));
  assert.equal(movingLedger.entries[child+"/.kg-node.json"].relativePath,"控制/智能制动/算法/.kg-node.json");
  snapshot=await invoke(writer,"node_change_kind",nodeRequest(sid,topic,{nodeKind:"category"}));
  assert.equal(byPath(snapshot,"控制/智能制动").nodeKind,"category");
  assert.equal(byPath(snapshot,"控制/智能制动").nodeId,topic);
  assert.deepEqual(await business(moved,false),originalBusiness.filter(item=>!item.path.endsWith(".kg-node.json")));
  const changed=await business(moved);
  await pass("D1-04-05",{original:originalBusiness,moved:changed,rejected,ids:{topic,child,resource:resource.resourceId},ledger:movingLedger});

  snapshot=await invoke(writer,"node_trash",nodeRequest(sid,topic));
  assert(!snapshot.nodes.some(node=>node.nodeId===topic||node.nodeId===child));
  assert.equal((await invoke(writer,"index_status",{sessionId:sid})).nodeCount,3);
  await absence(moved);
  const entries=await invoke(writer,"node_trash_list",{sessionId:sid});
  assert.equal(entries.length,1);
  assert.equal(entries[0].originalNodeId,topic);
  assert.equal(entries[0].originalParentId,b);
  assert.equal(entries[0].originalRelativePath,"控制/智能制动");
  const trashed=path.join(root,".kg","trash",entries[0].trashId,"payload");
  assert.deepEqual(await business(trashed),changed);
  await fs.mkdir(moved);
  // A deliberately invalid managed marker prevents V05 from auto-registering the occupant.
  await fs.writeFile(path.join(moved,".kg-node.json"),"{broken");
  const occupancy=await reject(writer,"node_restore",{sessionId:sid,trashId:entries[0].trashId},["NAME_DUPLICATE","NAME_CONFLICT","ALREADY_EXISTS","PATH_EXISTS","NAME_EXISTS"]);
  assert.equal(await fs.readFile(path.join(moved,".kg-node.json"),"utf8"),"{broken");
  await fs.unlink(path.join(moved,".kg-node.json"));
  await fs.rmdir(moved);
  snapshot=await invoke(writer,"node_restore",{sessionId:sid,trashId:entries[0].trashId});
  assert.equal(byPath(snapshot,"控制/智能制动").nodeId,topic);
  assert.equal(byPath(snapshot,"控制/智能制动/算法").nodeId,child);
  assert.deepEqual(await business(moved),changed);
  assert.equal((await invoke(writer,"index_status",{sessionId:sid})).nodeCount,5);
  assert.deepEqual((await readJson(journalFile(root))).pending,[]);
  await pass("D1-04-06",{entries,occupancy,restored:await business(moved),managed:await readJson(managedFile(root))});

  const copy=path.join(root,"控制","制动副本");
  await fs.cp(moved,copy,{recursive:true});
  const isolated=await until(async()=>{
    const s=await current(writer,sid);
    return s.issues.some(issue=>issue.code==="ID_DUPLICATE")&&s;
  },"duplicate not reported");
  assert(!isolated.nodes.some(node=>node.nodeId===topic||node.nodeId===child));
  assert.deepEqual(await business(copy),await business(moved));
  const candidates=await invoke(writer,"node_duplicate_candidates",{sessionId:sid});
  assert(candidates.some(item=>item.relativePath==="控制/智能制动"));
  const candidate=candidates.find(item=>item.relativePath==="控制/制动副本");
  assert(candidate&&candidate.paths.length===2,JSON.stringify(candidates));
  const badScope=await reject(writer,"node_regenerate_ids",{sessionId:sid,handle:candidate.handle,confirmedPaths:["控制"]},
    ["SCOPE_CHANGED","CONFIRMATION_REQUIRED","REVISION_MISMATCH","VALIDATION_FAILED","CONFIRMATION_MISMATCH"]);
  const response=await invoke(writer,"node_regenerate_ids",{sessionId:sid,handle:candidate.handle,confirmedPaths:candidate.paths});
  assert.equal(response.failure??null,null,JSON.stringify(response));
  assert.equal(response.completed.length,2);
  assert.equal(byPath(response.snapshot,"控制/智能制动").nodeId,topic);
  assert.equal(byPath(response.snapshot,"控制/智能制动/算法").nodeId,child);
  assert.notEqual(byPath(response.snapshot,"控制/制动副本").nodeId,topic);
  assert.notEqual(byPath(response.snapshot,"控制/制动副本/算法").nodeId,child);
  assert.deepEqual(await business(copy,false),await business(moved,false));
  for(const leaf of ["","算法"]){
    const left=await readJson(path.join(moved,leaf,".kg-node.json"));
    const right=await readJson(path.join(copy,leaf,".kg-node.json"));
    assert.deepEqual({...left,nodeId:right.nodeId},right);
  }
  assert.deepEqual(await business(moved),changed);
  assert.deepEqual((await readJson(journalFile(root))).pending,[]);
  await pass("D1-04-07",{beforeIssues:isolated.issues,candidate,candidates,badScope,completed:response.completed,
    source:await business(moved),copy:await business(copy),managed:await readJson(managedFile(root))});

  const before=await steady(root);
  const readerSnapshot=await open(reader,root,"Reader");
  const rid=readerSnapshot.sessionId;
  const cases=[
    ["node_move",nodeRequest(rid,topic,{parentId:a})],
    ["node_change_kind",nodeRequest(rid,topic,{nodeKind:"topic"})],
    ["node_trash",nodeRequest(rid,topic)],
    ["node_restore",{sessionId:rid,trashId:entries[0].trashId}],
    ["node_regenerate_ids",{sessionId:rid,handle:candidate.handle,confirmedPaths:candidate.paths}],
  ];
  const readerRejections=[];
  for(const [command,args] of cases)readerRejections.push(await reject(reader,command,args,"READ_ONLY"));
  const rlock=(await invoke(reader,"sync_status",{sessionId:rid})).lock;
  const wlock=(await invoke(writer,"sync_status",{sessionId:sid})).lock;
  assert.equal(rlock.name,wlock.name);
  assert.notEqual(rlock.processId,wlock.processId);
  await ui(reader,"workspace-statistics").getByText("就绪").waitFor();
  await reader.page.screenshot({path:path.join(evidence,"node-reader.png")});
  await close(reader);
  const after=await inventory(root);
  assert.deepEqual(after,before);
  await record("reader-zero-writes.json",{before,after,readerRejections,rlock,wlock});
  const metadata=path.join(moved,".kg-node.json");
  const authentic=await fs.readFile(metadata);
  const changedBytes=Buffer.from(JSON.stringify({...JSON.parse(authentic),tags:["外部改动"]}));
  await fs.writeFile(metadata,changedBytes);
  const invalid=await until(async()=>{
    const s=await current(writer,sid);
    return s.issues.some(issue=>issue.code==="MANAGED_EXTERNAL"&&issue.path.includes("智能制动"))&&s;
  },"managed anomaly not reported");
  const writerRejected=await reject(writer,"node_trash",nodeRequest(sid,topic),["MANAGED_EXTERNAL","NODE_UNAVAILABLE","NOT_FOUND_CONFIRMED"]);
  assert.deepEqual(await fs.readFile(metadata),changedBytes);
  await fs.writeFile(metadata,authentic);
  await until(async()=>byPath(await current(writer,sid),"控制/智能制动")?.availability==="available","original was not recognized");
  const next=await open(writer,path.join(temporary,"independent"),"Writer",true);
  const stale=[];
  for(const [command,args] of cases)stale.push(await reject(writer,command,{...args,sessionId:sid},"SESSION_EXPIRED"));
  assert.notEqual(next.sessionId,sid);
  await close(writer);
  await exit(reader);
  await exit(writer);
  await pass("D1-04-10-permissions",{readerRejections,stale,writerRejected,invalid:invalid.issues,standardBarrierIgnored:true});
}

async function waitBarrier(dir){
  return until(()=>readJson(path.join(dir,"ready")),"operation barrier not reached");
}

async function interrupt(label,arm,kind,classification,change){
  const folder=path.join(temporary,label);
  const root=path.join(folder,"workspace");
  const barrier=path.join(folder,"barrier");
  await fs.mkdir(barrier,{recursive:true});
  const writer=await start(label,{KG_D1_02_TEST_OPERATION_BARRIER:barrier});
  const setup=await open(writer,root,"Writer",true);
  const sid=setup.sessionId;
  const target=byPath(await create(writer,sid,"目标",null,"category"),"目标").nodeId;
  const branch=byPath(await create(writer,sid,"原节点"),"原节点").nodeId;
  const original=await business(path.join(root,"原节点"));
  await fs.writeFile(path.join(barrier,"arm"),arm);
  const pending=invoke(writer,kind==="move"?"node_move":"node_trash",
    nodeRequest(sid,branch,kind==="move"?{parentId:target}:{})).catch(()=>{});
  const ready=await waitBarrier(barrier);
  const log=await readJson(journalFile(root));
  const ledger=await readJson(managedFile(root));
  assert.equal(log.pending[0].operationId,ready.operationId);
  assert.equal(ledger.pending.operationId,ready.operationId);
  await exit(writer,true);
  await pending;
  if(change)await change(root,ready);
  const before=await inventory(root);
  const reopen=await start("reopen-"+label);
  const result=await open(reopen,root,"Writer");
  assert(result.issues.some(issue=>issue.code===classification),JSON.stringify(result.issues));
  if(classification==="JOURNAL_UNCERTAIN"){
    assert.deepEqual(await readJson(journalFile(root)),log);
    assert.deepEqual(await readJson(managedFile(root)),ledger);
  }else{
    assert.deepEqual((await readJson(journalFile(root))).pending,[]);
    assert.equal((await readJson(managedFile(root))).pending??null,null);
  }
  if(kind==="move"&&!change){
    assert.equal(byPath(result,"原节点").nodeId,branch);
    await absence(path.join(root,"目标","原节点"));
    assert.deepEqual(await business(path.join(root,"原节点")),original);
  }
  if(kind==="trash"){
    assert(!result.nodes.some(node=>node.nodeId===branch));
    assert.deepEqual(await business(path.join(root,ready.targetRelativePath)),original);
    const entries=await invoke(reopen,"node_trash_list",{sessionId:result.sessionId});
    assert.equal(entries[0].originalNodeId,branch);
  }
  if(change)assert.equal(await fs.readFile(path.join(root,ready.targetRelativePath,".kg-node.json"),"utf8"),"{changed)");
  await close(reopen);
  await exit(reopen);
  await record(label+".json",{ready,log,ledger,before,result,after:await inventory(root)});
}

async function isolated(){
  await interrupt("move-not-started","nodeMove:prepared","move","JOURNAL_NOT_STARTED");
  await interrupt("delete-files-applied","nodeDelete:filesApplied","trash","JOURNAL_COMPLETED");
  await interrupt("move-uncertain","nodeMove:filesApplied","move","JOURNAL_UNCERTAIN",async(root,ready)=>{
    await fs.writeFile(path.join(root,ready.targetRelativePath,".kg-node.json"),"{changed)");
  });

  const root=path.join(temporary,"live-session");
  const pending=path.join(temporary,"pending-open");
  const first=await start("scan-gate",{KG_D1_01_TEST_INIT_BARRIER:pending});
  await fs.mkdir(pending);
  const initial=await open(first,root,"Writer",true);
  const node=byPath(await create(first,initial.sessionId,"用于阶段检查"),"用于阶段检查").nodeId;
  const alternate=path.join(temporary,"alternate");
  await fs.writeFile(path.join(pending,"arm"),"1");
  const opening=invoke(first,"workspace_create",{rootPath:alternate,workspaceName:"新测试库"}).catch(error=>{throw error;});
  const ready=await waitBarrier(pending);
  const requests=[
    ["node_move",{nodeId:node,parentId:null}],
    ["node_change_kind",{nodeId:node,nodeKind:"category"}],
    ["node_trash",{nodeId:node}],
    ["node_restore",{trashId:randomUUID()}],
    ["node_regenerate_ids",{handle:"fixture",confirmedPaths:[]}],
  ];
  const rejected=[];
  try{
    for(const [command,args] of requests) {
      rejected.push(await reject(first,command,{...args,sessionId:initial.sessionId},"PHASE_BLOCKED"));
      rejected.push(await reject(first,command,{...args,sessionId:ready.sessionId},"PHASE_BLOCKED"));
    }
  }finally{await fs.writeFile(path.join(pending,"release"),"continue");}
  const opened=await opening;
  await invoke(first,"workspace_close",{sessionId:opened.sessionId});
  await first.page.reload();
  await exit(first);
  await pass("D1-04-10-interruption",{rejected,ready,scenarios:["move-not-started","delete-files-applied","move-uncertain"]});
}

async function subscribe(app){
  return app.page.evaluate(async()=>{
    window.__D104Progress=[];
    const api=window.__TAURI_INTERNALS__;
    return api.invoke("plugin:event|listen",{
      event:"sync-progress",target:{kind:"Any"},
      handler:api.transformCallback(event=>window.__D104Progress.push({...event.payload,receivedAt:performance.now()})),
    });
  });
}

async function performanceTest(){
  const seed=await start("perf-fixture-seed");
  const root=path.join(temporary,"seed");
  const s=await open(seed,root,"Writer",true);
  const sample=await create(seed,s.sessionId,"模板");
  assert.equal(sample.nodes.length,1);
  await close(seed);
  await exit(seed);
  const workspace=await readJson(path.join(root,"workspace.json"));
  const metadata=await readJson(path.join(root,"模板",".kg-node.json"));
  const content=await fs.readFile(path.join(root,"模板","content.json"));
  const manifest=await fs.readFile(path.join(root,"模板",".kg-resources.json"));
  const sizes=scope.length?scope.map(Number):[100,1000,10000];

  for(const count of sizes){
    const fixture=path.join(temporary,"perf-"+count);
    await fs.mkdir(fixture);
    await fs.cp(path.join(root,".kg"),path.join(fixture,".kg"),{recursive:true});
    await fs.unlink(managedFile(fixture));
    await fs.unlink(path.join(fixture,".kg/index.sqlite"));
    const workspaceId=randomUUID();
    await writeJson(path.join(fixture,"workspace.json"),{...workspace,workspaceId,workspaceName:"性能 "+count});
    await writeJson(journalFile(fixture),{schemaVersion:1,workspaceId,pending:[]});
    const startFixture=performance.now();
    const groups=Array.from({length:Math.ceil(count/100)},(_,i)=>path.join(fixture,"Category-"+i));
    await Promise.all(groups.map(group=>fs.mkdir(group)));
    async function prepare(index){
      const group=groups[Math.floor(index/100)];
      const category=index%100===0;
      const name=category?path.basename(group):"Topic-"+index;
      const dir=category?group:path.join(group,name);
      if(!category)await fs.mkdir(dir);
      await Promise.all([
        fs.mkdir(path.join(dir,"__kg_resources","images"),{recursive:true}),
        fs.mkdir(path.join(dir,"__kg_resources","attachments"),{recursive:true}),
        writeJson(path.join(dir,".kg-node.json"),{...metadata,nodeId:randomUUID(),nodeKind:category?"category":"topic",title:name}),
        fs.writeFile(path.join(dir,"content.json"),content),
        fs.writeFile(path.join(dir,".kg-resources.json"),manifest),
      ]);
    }
    for(let first=0;first<count;first+=50){
      await Promise.all(Array.from({length:Math.min(50,count-first)},(_,i)=>prepare(first+i)));
    }
    const generatedMs=performance.now()-startFixture;
    const app=await start("perf-"+count);
    const fcp=await app.page.evaluate(()=>performance.getEntriesByName("first-contentful-paint")[0]?.startTime??null);
    await subscribe(app);
    await ui(app,"root-path").fill(fixture);
    const started=performance.now();
    await ui(app,"open-workspace").click();
    const basicVisible=await ui(app,"sync-status").isVisible();
    const basicOpenUiMs=performance.now()-started;
    await ui(app,"workspace-info").waitFor({timeout:540000});
    const treePayloadMs=performance.now()-started;
    const sessionId=await ui(app,"workspace-info").getAttribute("data-session-id");
    const status=await invoke(app,"index_status",{sessionId});
    const events=await app.page.evaluate(()=>window.__D104Progress);
    const final=events.findLast(event=>event.phase==="Ready");
    const discovery=events.filter(event=>event.phase==="Scanning");
    assert(final&&discovery.some(event=>event.discoveredNodes>0),JSON.stringify(events.slice(0,4)));
    assert.equal(final.finalNodes,count);
    assert.equal(status.nodeCount,count);
    assert(basicVisible);
    const host={windowsBuild:os.release(),arch:os.arch(),cpu:os.cpus()[0].model,logicalCpus:os.cpus().length,physicalMemoryBytes:os.totalmem()};
    const timings={count,fixture,generatedMs,startupMs:app.startupMs,webViewFcpMs:fcp,basicOpenUiMs,treePayloadMs,
      readScanMs:final.readScanMs,scanAndInitializationMs:final.scanAndInitializationMs,indexMs:final.indexMs,
      backendOpenMs:final.elapsedMs,basicFiveSecondTarget:app.startupMs<5000&&basicOpenUiMs<5000,events,
      indexStatus:status,host,fixtureMedia:"local temporary NTFS",fixtureManagedFileCount:3*count,nodeDirectoryCount:count};
    await record("performance-"+count+".json",timings);
    await close(app);
    await exit(app);
    await pass("D1-04-11-"+count,{...timings,events:undefined});
  }
}

await fs.mkdir(evidence,{recursive:true});
try{
  if(mode==="standard")await standard();
  else if(mode==="isolated")await isolated();
  else await performanceTest();
  assert.deepEqual(errors,[]);
  await record("desktop-"+mode+".json",{passed:true,executable,buildSha256,temporary,results,errors});
}catch(error){
  console.error(error);
  await record("desktop-"+mode+"-failure.json",{passed:false,executable,buildSha256,temporary,results,errors,
    failure:{message:error.message??String(error),stack:error.stack,cause:error.cause,code:error.code}});
  process.exitCode=1;
}finally{
  for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill();
  setTimeout(()=>process.exit(process.exitCode??0),300).unref();
}
