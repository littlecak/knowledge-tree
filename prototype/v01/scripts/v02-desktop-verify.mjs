import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
const evidence=path.resolve("../../docs/MVP-01/evidence-v02");
await fs.mkdir(evidence,{recursive:true});
const mode=process.argv[2]||"exercise";
const browser=await chromium.connectOverCDP("http://127.0.0.1:9222");
const page=browser.contexts()[0].pages()[0];
page.setDefaultTimeout(18000);
const consoleErrors=[];
page.on("pageerror",e=>consoleErrors.push(e.message));
page.on("console",m=>{if(m.type()==="error")consoleErrors.push(m.text());});
const log=[];
function pass(name,details){log.push({name,status:"passed",details});console.log("PASS",name,JSON.stringify(details));}
const clickOk=async(id,command)=>{await page.getByTestId(id).click();await page.getByTestId("status").filter({hasText:command+" 成功"}).waitFor();};
const waitLayout=async(mode="tree",direction="TB")=>{
 await page.waitForFunction(expected=>{
  const state=document.querySelector('[data-testid="graph-state"]');
  return state?.getAttribute("data-ready")==="true" && state.getAttribute("data-mode")===expected.mode &&
   state.getAttribute("data-direction")===expected.direction &&
   state.getAttribute("data-algorithm")===(expected.mode==="tree"?"dagre":"d3-hierarchy");
 },{mode,direction});
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
};
async function snapshot(){
 const sid=await page.getByTestId("workspace-info").getAttribute("data-session-id");
 assert.ok(sid);
 return await page.evaluate(sid=>window.__TAURI_INTERNALS__.invoke("scanner_refresh",{sessionId:sid}),sid);
}
async function fingerprint(root){
 const files={},directories=[];
 async function walk(p){
  for(const item of await fs.readdir(p,{withFileTypes:true})){
   const full=path.join(p,item.name),rel=path.relative(root,full).split(path.sep).join("/");
   if(item.isDirectory()){directories.push(rel);await walk(full);}
   else if(item.isFile())files[rel]=crypto.createHash("sha256").update(await fs.readFile(full)).digest("hex");
  }
 }
 await walk(root);return {directories:directories.sort(),files:Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b)))};
}
const identity=s=>s.nodes.map(n=>({nodeId:n.nodeId,parentId:n.parentId,nodeKind:n.nodeKind,relativePath:n.relativePath,sortOrder:n.sortOrder,style:n.style})).sort((a,b)=>a.nodeId.localeCompare(b.nodeId));
async function graphState(){
 return await page.evaluate(()=>{
  const nodes=[...document.querySelectorAll(".react-flow__node")].map(wrapper=>{
   const card=wrapper.querySelector(".knowledge-card"),r=wrapper.getBoundingClientRect(),style=getComputedStyle(card);
   return {id:wrapper.getAttribute("data-id"),parentId:card.dataset.parentId||null,relativePath:card.dataset.relativePath,kind:card.dataset.kind,
    x:r.x,y:r.y,width:r.width,height:r.height,cssWidth:parseFloat(style.width),cssHeight:parseFloat(style.height),
    background:style.backgroundColor,border:style.borderColor,selected:card.classList.contains("is-selected")};
  });
  const edges=[...document.querySelectorAll(".react-flow__edge")].map(e=>JSON.parse(e.getAttribute("data-id")));
  const state=document.querySelector('[data-testid="graph-state"]');
  return {nodes,edges,zoom:Number(state.dataset.zoom),vx:Number(state.dataset.viewportX),vy:Number(state.dataset.viewportY),algorithm:state.dataset.algorithm,direction:state.dataset.direction};
 });
}
function checkGraph(graph,snapshot){
 assert.equal(graph.nodes.length,snapshot.nodes.length);
 assert.deepEqual(graph.nodes.map(n=>n.id).sort(),snapshot.nodes.map(n=>n.nodeId).sort());
 const expected=snapshot.nodes.filter(n=>n.parentId&&snapshot.nodes.some(p=>p.nodeId===n.parentId)).map(n=>[n.parentId,n.nodeId]);
 assert.deepEqual(graph.edges.map(JSON.stringify).sort(),expected.map(JSON.stringify).sort());
 for(const node of graph.nodes){
  const dto=snapshot.nodes.find(n=>n.nodeId===node.id);
  assert.equal(node.parentId,dto.parentId);assert.equal(node.kind,dto.nodeKind);
 }
 for(const node of graph.nodes){
  if(graph.algorithm!=="dagre"||!node.parentId)continue;
  const parent=graph.nodes.find(n=>n.id===node.parentId);if(!parent)continue;
  if(graph.direction==="TB")assert.ok(parent.y+parent.height<=node.y+.6,"TB parent-child direction");
  else assert.ok(parent.x+parent.width<=node.x+.6,"LR parent-child direction");
 }
 for(let i=0;i<graph.nodes.length;i++)for(let j=i+1;j<graph.nodes.length;j++){
  const a=graph.nodes[i],b=graph.nodes[j];
  assert.ok(!(a.x<b.x+b.width-.6&&a.x+a.width>b.x+.6&&a.y<b.y+b.height-.6&&a.y+a.height>b.y+.6),"overlap: "+a.id+" "+b.id);
 }
}
const rgb=hex=>"rgb("+[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)).join(", ")+")";
try{
 if(mode==="reopen"){
  const prior=JSON.parse(await fs.readFile(path.join(evidence,"desktop-exercise.json"),"utf8"));
  await page.getByTestId("root-path").fill(prior.root);await clickOk("open-workspace","workspace_open");await waitLayout();
  const actual=await snapshot();assert.equal(actual.workspace.workspaceId,prior.workspaceId);
  assert.deepEqual(identity(actual),prior.identity);assert.deepEqual(await fingerprint(prior.root),prior.before);
  checkGraph(await graphState(),actual);
  await page.getByTestId("layout-mindmap").click();await waitLayout("mindmap");checkGraph(await graphState(),actual);
  await page.screenshot({path:path.join(evidence,"desktop-reopened.png"),fullPage:true});
  pass("V02-04 实际进程重启后身份/父级/文件哈希保持",{workspaceId:actual.workspace.workspaceId,nodeCount:actual.nodes.length});
  await fs.writeFile(path.join(evidence,"desktop-reopen.json"),JSON.stringify({results:log,consoleErrors},null,2));
 }else{
  const prior=JSON.parse(await fs.readFile(path.resolve("../../docs/MVP-01/evidence/desktop-exercise.json"),"utf8"));
  const originalBefore=await fingerprint(prior.root);
  const runDir=path.join(evidence,"test-data","run-"+Date.now());await fs.mkdir(runDir,{recursive:true});
  const root=path.join(runDir,"双布局测试库");
  await fs.cp(prior.root,root,{recursive:true,force:false,errorOnExist:true});
  const styles={
   "汽车工程":{backgroundColor:"#DDEEFF",borderColor:"#145A86",textColor:"#163956",width:260,height:110,fontSize:16},
   "汽车工程/智能底盘技术":{backgroundColor:"#FDECC8",borderColor:"#B06C11",width:240,height:125,fontWeight:"bold"},
   "汽车工程/电机控制":{backgroundColor:"#E0F0E3",borderColor:"#388052",width:190,height:95},
   "计算机科学":{backgroundColor:"#EADFF9",borderColor:"#7548A8",width:230,height:105,shape:"rounded"},
  };
  for(const[relative,style]of Object.entries(styles)){
   const p=path.join(root,relative,".kg-node.json");const meta=JSON.parse(await fs.readFile(p,"utf8"));meta.style=style;await fs.writeFile(p,JSON.stringify(meta,null,2)+"\n");
  }
  await page.getByTestId("root-path").fill(root);await clickOk("open-workspace","workspace_open");await waitLayout();
  let actual=await snapshot();checkGraph(await graphState(),actual);
  pass("V02-01 V01真实测试库一一映射",{source:prior.root,nodeCount:actual.nodes.length,edgeCount:(await graphState()).edges.length});
  const car=actual.nodes.find(n=>n.relativePath==="汽车工程").nodeId;
  const computer=actual.nodes.find(n=>n.relativePath==="计算机科学").nodeId;
  const branches=[];
  for(let i=0;i<24;i++){
   const parent=i<4?(i%2?computer:car):branches[i%4];
   const name=i<4?"验证分支"+i:i===8?"这是一个用于验证较长中文节点标题自动换行及实际测量尺寸的知识主题":"技术样例"+String(i).padStart(2,"0");
   await page.getByTestId("parent").selectOption(parent);await page.getByTestId("node-name").fill(name);
   await clickOk(i<4?"create-category":"create-topic","node_create");
   if(i<4){actual=await snapshot();branches.push(actual.nodes.find(n=>n.title===name).nodeId);}
  }
  await waitLayout();actual=await snapshot();assert.equal(actual.nodes.length,30);
  const before=await fingerprint(root),ids=identity(actual);
  let tree=await graphState();checkGraph(tree,actual);assert.equal(tree.algorithm,"dagre");
  await page.screenshot({path:path.join(evidence,"tree-layout.png"),fullPage:true});
  await page.getByTestId("tree-direction").selectOption("LR");await waitLayout("tree","LR");checkGraph(await graphState(),actual);
  await page.getByTestId("tree-direction").selectOption("TB");await waitLayout();
  pass("V02-02 Dagre双方向/多层多兄弟/长标题实际无重叠",{nodes:30,edges:tree.edges.length});
  await page.getByTestId("layout-mindmap").click();await waitLayout("mindmap");
  const mindmap=await graphState();checkGraph(mindmap,actual);assert.equal(mindmap.algorithm,"d3-hierarchy");
  assert.notDeepEqual(mindmap.nodes.map(n=>[n.id,n.x,n.y]),tree.nodes.map(n=>[n.id,n.x,n.y]));
  await page.screenshot({path:path.join(evidence,"mindmap-layout.png"),fullPage:true});
  pass("V02-03 d3-hierarchy左右分支实际无重叠",{nodes:30,edges:mindmap.edges.length});
  const switches=[];
  await page.getByTestId("layout-tree").click();await waitLayout();
  for(let i=0;i<20;i++){
   const target=i%2===0?"mindmap":"tree";
   await page.getByTestId("layout-"+target).click();await waitLayout(target);
   const graph=await graphState();checkGraph(graph,actual);
   switches.push({index:i+1,mode:target,algorithm:graph.algorithm,nodeCount:graph.nodes.length,edgeCount:graph.edges.length});
  }
  assert.deepEqual(identity(await snapshot()),ids);assert.deepEqual(await fingerprint(root),before);
  pass("V02-04 二十次实际切换身份和全部文件/目录保持",{switches:20,files:Object.keys(before.files).length,directories:before.directories.length});
  const styleRecords=[];
  for(const layout of ["tree","mindmap"]){
   await page.getByTestId("layout-"+layout).click();await waitLayout(layout);
   const graph=await graphState();
   for(const[relative,expected]of Object.entries(styles)){
    const dto=actual.nodes.find(n=>n.relativePath===relative),view=graph.nodes.find(n=>n.id===dto.nodeId);
    assert.equal(view.background,rgb(expected.backgroundColor));assert.equal(view.border,rgb(expected.borderColor));
    assert.ok(Math.abs(view.cssWidth-expected.width)<1);assert.ok(Math.abs(view.cssHeight-expected.height)<1);
    styleRecords.push({layout,relative,expected,actual:view});
   }
  }
  pass("V02-05 相同Style在两布局中实际生效",{checks:styleRecords.length});
  let viewport=await graphState();await page.getByTestId("zoom-in").click();
  await page.waitForFunction(z=>Number(document.querySelector('[data-testid="graph-state"]').dataset.zoom)>z,viewport.zoom);
  viewport=await graphState();await page.getByTestId("zoom-out").click();
  await page.waitForFunction(z=>Number(document.querySelector('[data-testid="graph-state"]').dataset.zoom)<z,viewport.zoom);
  const surface=await page.getByTestId("flow-surface").boundingBox();
  viewport=await graphState();await page.mouse.move(surface.x+35,surface.y+35);await page.mouse.down();await page.mouse.move(surface.x+115,surface.y+80,{steps:5});await page.mouse.up();
  await page.waitForFunction(v=>{const e=document.querySelector('[data-testid="graph-state"]');return Math.abs(Number(e.dataset.viewportX)-v.vx)>5||Math.abs(Number(e.dataset.viewportY)-v.vy)>5;},viewport);
  await page.getByTestId("fit-all").click();
  const target=actual.nodes.find(n=>n.relativePath==="汽车工程");
  await page.getByTestId("node-"+target.relativePath).click();await page.getByTestId("locate-selected").click();
  const card=page.locator('.knowledge-card[data-node-id="'+target.nodeId+'"]');
  await page.waitForFunction(id=>document.querySelector('.knowledge-card[data-node-id="'+id+'"]')?.classList.contains("is-selected"),target.nodeId);
  const rect=await card.boundingBox();assert.ok(rect.x+rect.width/2>=surface.x&&rect.x+rect.width/2<=surface.x+surface.width);
  assert.ok(rect.y+rect.height/2>=surface.y&&rect.y+rect.height/2<=surface.y+surface.height);
  assert.equal(JSON.parse(await page.getByTestId("node-info").innerText()).nodeId,target.nodeId);
  const other=actual.nodes.find(n=>n.nodeId!==target.nodeId);
  await page.getByTestId("node-"+other.relativePath).click();
  assert.equal(JSON.parse(await page.getByTestId("node-info").innerText()).nodeId,other.nodeId);
  await card.click();
  assert.equal(JSON.parse(await page.getByTestId("node-info").innerText()).nodeId,target.nodeId);
  assert.equal(JSON.parse(await page.getByTestId("node-info").innerText()).parentId,target.parentId);
  await page.screenshot({path:path.join(evidence,"node-styles.png"),fullPage:true});
  await page.getByTestId("fit-all").click();
  await page.getByTestId("layout-tree").click();await waitLayout();
  const fit=await graphState();const fitted=await page.getByTestId("flow-surface").boundingBox();
  for(const n of fit.nodes){assert.ok(n.x>=fitted.x-2&&n.y>=fitted.y-2&&n.x+n.width<=fitted.x+fitted.width+2&&n.y+n.height<=fitted.y+fitted.height+2,"fit all bounds");}
  pass("V02-06 缩放/平移/适配/画布选择/NodeId定位",{selected:target.nodeId,zoom:fit.zoom});
  assert.deepEqual(await fingerprint(root),before);assert.deepEqual(identity(await snapshot()),ids);
  assert.deepEqual(await fingerprint(prior.root),originalBefore);
  await fs.writeFile(path.join(evidence,"desktop-exercise.json"),JSON.stringify({root,workspaceId:actual.workspace.workspaceId,identity:ids,before,tree,mindmap,switches,styleRecords,results:log,consoleErrors},null,2));
  assert.deepEqual(consoleErrors,[]);
 }
 console.log("V02_DESKTOP_COMPLETE",mode);process.exit(0);
}catch(error){
 console.error(error);
 await page.screenshot({path:path.join(evidence,"failure.png"),fullPage:true}).catch(()=>{});
 await fs.writeFile(path.join(evidence,"failure.json"),JSON.stringify({error:String(error),stack:error.stack,results:log,consoleErrors},null,2));process.exit(1);
}