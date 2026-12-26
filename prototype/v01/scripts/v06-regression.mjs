import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath,pathToFileURL} from "node:url";
import {chromium} from "playwright-core";

const project=fileURLToPath(new URL("../",import.meta.url));
const output=path.resolve(process.argv[2]??path.join(project,"../../docs/MVP-01/evidence-v06"));
const input=async name=>JSON.parse(await fs.readFile(path.join(output,name+"-executable.json"),"utf8"));
const binaries={standard:process.argv[3]??(await input("standard")).path,isolated:process.argv[4]??(await input("isolated")).path};
const mode=process.argv[5]??"all";
const run=await fs.mkdtemp(path.join(os.tmpdir(),"kg-v06-regression-"));
const cwd=path.join(run,"runner","cwd");
const legacyEvidence=path.join(run,"docs","MVP-01");
const archive=path.join(output,"regression");
const remote="http://127.0.0.1:9222";
const statusPath=path.join(archive,"regression-status.json");
const prior=mode==="all"?null:await fs.readFile(statusPath,"utf8").then(JSON.parse,()=>null);
const stages=prior?.stages??[];
const attempts=prior?.attempts??[];
const processes=[];
const source=name=>path.join(project,"scripts",name);
await fs.mkdir(path.join(cwd,"src-tauri","icons"),{recursive:true});
await fs.mkdir(path.join(cwd,"scripts"),{recursive:true});
await fs.mkdir(archive,{recursive:true});
await fs.copyFile(path.join(project,"src-tauri","icons","icon.png"),path.join(cwd,"src-tauri","icons","icon.png"));
await fs.copyFile(source("v04-fixtures.ps1"),path.join(cwd,"scripts","v04-fixtures.ps1"));

async function poll(fn,timeout=15000){
  const end=Date.now()+timeout;
  do{
    if(await fn().catch(()=>false))return;
    await sleep(80);
  }while(Date.now()<end);
  throw new Error("Timed out waiting for desktop process");
}
async function freePort(){
  const reachable=await fetch(remote+"/json/list").then(r=>r.ok,()=>false);
  if(reachable)throw new Error("CDP port 9222 is already in use");
}
async function app(kind,fixtures){
  await freePort();
  const cache=await fs.mkdtemp(path.join(run,"webview-"));
  const child=spawn(binaries[kind],[],{cwd:path.dirname(binaries[kind]),windowsHide:true,stdio:"ignore",env:{
    ...process.env,WEBVIEW2_USER_DATA_FOLDER:cache,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port=9222",
    KG_V05_TEST_INTERVAL_MS:"1000",KG_V05_FIXTURES:fixtures?"1":"0",
  }});
  child.on("error",error=>console.error(error));
  processes.push(child);
  try{
    await poll(async()=>{const response=await fetch(remote+"/json/list");return (await response.json()).some(p=>p.type==="page");},24000);
    // Let the regression process be the only CDP client while it handles dialogs.
    return child;
  }catch(error){child.kill();throw error;}
}
async function finish(child){
  const stopped=()=>child.exitCode!==null||child.signalCode!==null;
  if(stopped())return;
  try{
    const browser=await chromium.connectOverCDP(remote);
    const page=browser.contexts()[0].pages()[0];
    await page.evaluate(()=>window.__TAURI_INTERNALS__.invoke("plugin:window|close",{label:"main"}));
  }catch{/* The app may have closed during the final regression assertion. */}
  try{await poll(async()=>stopped(),3500);}
  catch{if(!stopped())child.kill();await poll(async()=>stopped());}
  await poll(()=>fetch(remote+"/json/list").then(()=>false,()=>true));
}
async function keepEvidence(stageDir,label){
  const directory=path.join(legacyEvidence,stageDir);
  for(const name of await fs.readdir(directory).catch(()=>[])){
    if(!name.endsWith(".json"))continue;
    if(!(await fs.stat(path.join(directory,name))).isFile())continue;
    await fs.copyFile(path.join(directory,name),path.join(archive,label+"-"+name));
  }
}
async function runStage({label,file,args=[],kind="isolated",fixtures=false,evidence}){
  const stage={label,kind,fixtures,status:"failed"};
  try{
    const desktop=await app(kind,fixtures);
    try{
      const log=await fs.open(path.join(archive,label+".log"),"w");
      try{
        const child=spawn(process.execPath,[file,...args],{cwd,windowsHide:true,stdio:["ignore",log.fd,log.fd],
          env:{...process.env,V01_APP_PID:String(desktop.pid),V04_APP_PID:String(desktop.pid)}});
        stage.pid=desktop.pid;
        const exitCode=await new Promise((resolve,reject)=>{
          child.once("error",reject);child.once("exit",resolve);
        });
        stage.exitCode=exitCode;
        if(exitCode===0)stage.status="passed";
      }finally{await log.close();}
      await keepEvidence(evidence,label);
    }finally{await finish(desktop);}
  }catch(error){stage.error=String(error);console.error(label,error);}
  const index=stages.findIndex(previous=>previous.label===label);
  if(index>=0)attempts.push(stages.splice(index,1,stage)[0]);
  else stages.push(stage);
  console.log(stage.status.toUpperCase(),label,stage.exitCode??"");
  await fs.writeFile(statusPath,JSON.stringify({run,stages,attempts},null,2));
  return stage.status==="passed";
}

// V03 was written before A06 and A04. Retain its original cases and run an isolated
// copy with the two intentionally changed interactions revised.
async function adaptedV03(){
  let script=await fs.readFile(source("v03-desktop-verify.mjs"),"utf8");
  const playwright=pathToFileURL(path.join(project,"node_modules","playwright-core","index.mjs")).href;
  const fixtures=pathToFileURL(path.join(project,"tests","fixtures","documentCases.ts")).href;
  script=script.replace('"playwright-core"',JSON.stringify(playwright))
    .replace('"../tests/fixtures/documentCases.ts"',JSON.stringify(fixtures));
  for(const filename of ["documentModel.ts","markdownAdapter.ts"]){
    script=script.replace(JSON.stringify("../src/editor/"+filename),
      JSON.stringify(pathToFileURL(path.join(project,"src","editor",filename)).href));
  }
  const from=script.indexOf('  await click("node-基础正文");assert.equal(await panel.getAttribute("data-node-id"),ids["普通主题"])');
  const to=script.indexOf('await node("只读保存",ids["只读保存"]);',from);
  assert(from>0&&to>from,"V03 leave guard anchors");
  script=script.slice(0,from)+
     '  await node("基础正文",ids["基础正文"]);assert.ok((await fs.readFile(body("普通主题"),"utf8")).includes("尚未保存的本地输入"));\n'+
     '  const oldSession=await sid();await page.getByTestId("root-path").fill(root);await click("open-workspace","workspace_open");assert.notEqual(await sid(),oldSession);\n  '+
     script.slice(to);
  script=script.replace('  dialogChoice="accept";await node("外部冲突",ids["外部冲突"]);dialogChoice="dismiss";',
    '  await save();await node("外部冲突",ids["外部冲突"]);');
  script=script.replace('await click("document-save");await page.getByTestId("document-error").filter({hasText:"CONFLICT_EXTERNAL"}).waitFor();',
    'await page.keyboard.press("Control+s");await page.getByTestId("document-conflict").waitFor();');
  script=script.replace('  dialogChoice="accept";await node("基础正文",ids["基础正文"]);dialogChoice="dismiss";',
    '  await click("conflict-external");await page.getByTestId("document-conflict").waitFor({state:"detached"});await node("基础正文",ids["基础正文"]);');
  const target=path.join(cwd,"v03-v06-adapted.mjs");
  await fs.writeFile(target,script);
  return target;
}
try{
  if(mode==="v03"||mode==="repair"){
    const v03=await adaptedV03();
    for(const argument of ["exercise","reopen","insertions"]){
      await runStage({label:"v03-"+argument,file:v03,args:[argument],evidence:"evidence-v03",fixtures:true});
    }
  }
  if(mode==="all"||mode==="legacy"){
    const v03=await adaptedV03();
    for(const [tag,file,evidence,args] of [
      ["v01",source("desktop-verify.mjs"),"evidence",["exercise","reopen"]],
      ["v02",source("v02-desktop-verify.mjs"),"evidence-v02",["exercise","reopen"]],
      ["v03",v03,"evidence-v03",["exercise","reopen","insertions"]],
      ["v04",source("v04-desktop-verify.mjs"),"evidence-v04",["exercise","reopen"]],
    ]){
      for(const argument of args){
        await runStage({label:tag+"-"+argument,file,args:[argument],evidence,fixtures:true});
      }
    }
    await runStage({label:"v04-acl",file:source("v04-unwritable-verify.mjs"),evidence:"evidence-v04",fixtures:true});
  }
  if(mode==="all"||mode==="native"||mode==="repair"){
    const descriptor=path.join(legacyEvidence,"evidence-v04","desktop-exercise.json");
    const savedDescriptor=path.join(archive,"v04-exercise-desktop-exercise.json");
    const dest=path.join(legacyEvidence,"evidence-v05","v04-regression","docs","MVP-01","evidence-v04");
    await fs.mkdir(dest,{recursive:true});
    const current=await fs.access(descriptor).then(()=>descriptor,()=>savedDescriptor);
    if(await fs.access(current).then(()=>true,()=>false))await fs.copyFile(current,path.join(dest,"desktop-exercise.json"));
    await runStage({label:"v05-exercise",file:source("v05-desktop-verify.mjs"),evidence:"evidence-v05"});
    await runStage({label:"v05-native",file:source("v05-native-regression.mjs"),evidence:"evidence-v05"});
    await runStage({label:"v05-standard",file:source("v05-default-smoke.mjs"),kind:"standard",evidence:"evidence-v05"});
  }
  if(stages.some(stage=>stage.status!=="passed"))process.exitCode=1;
}finally{
  for(const child of processes)if(child.exitCode===null&&child.signalCode===null)child.kill();
  setTimeout(()=>process.exit(process.exitCode??0),300).unref();
}
