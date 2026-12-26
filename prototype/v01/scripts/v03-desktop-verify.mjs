import {chromium} from "playwright-core";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import {basic,complex,styled,resourceId} from "../tests/fixtures/documentCases.ts";
import {canonical,equivalent} from "../src/editor/documentModel.ts";
import {toMarkdown} from "../src/editor/markdownAdapter.ts";
const evidence=path.resolve("../../docs/MVP-01/evidence-v03");await fs.mkdir(evidence,{recursive:true});
const mode=process.argv[2]??"exercise";
const browser=await chromium.connectOverCDP("http://127.0.0.1:9222");
const page=browser.contexts()[0].pages()[0];page.setDefaultTimeout(18000);
const results=[],errors=[],dialogs=[];let dialogChoice="dismiss";
page.on("pageerror",e=>errors.push(e.message));page.on("console",m=>{if(m.type()==="error")errors.push(m.text());});
page.on("dialog",async dialog=>{dialogs.push({message:dialog.message(),action:dialogChoice});await dialog[dialogChoice]();});
const pass=(name,details)=>{results.push({name,status:"passed",details});console.log("PASS",name,JSON.stringify(details));};
const click=async(id,success)=>{await page.getByTestId(id).click();if(success)await page.getByTestId("status").filter({hasText:success+" 成功"}).waitFor();};
const invoke=async(command,args)=>page.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const sid=()=>page.getByTestId("workspace-info").getAttribute("data-session-id");
const snapshot=async()=>invoke("scanner_refresh",{sessionId:await sid()});
const wrap=document=>({schemaVersion:1,document,updatedAt:"2026-11-19T00:00:00Z"});
const hash=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
const fileHash=async p=>hash(await fs.readFile(p));
const panel=page.getByTestId("document-panel"),rich=page.getByTestId("rich-content");
async function node(name,id,valid=true){
 await click("node-"+name);await page.waitForFunction(id=>document.querySelector('[data-testid="document-panel"]')?.getAttribute("data-node-id")===id,id);
 if(valid)await page.waitForFunction(()=>document.querySelector('[data-testid="document-panel"]')?.getAttribute("data-loaded")==="true");
 else await page.getByTestId("document-error").waitFor();
}
async function replaceLine(locator,value){await locator.click();await page.keyboard.press("Home");await page.keyboard.press("Shift+End");await page.keyboard.insertText(value);}
async function save(){await page.keyboard.press("Control+s");await page.waitForFunction(()=>{const p=document.querySelector(' [data-testid="document-panel"]');return document.querySelector('[data-testid="document-error"]')||p?.getAttribute("data-dirty")==="false"&&document.querySelector('[data-testid="document-status"]')?.textContent.includes("正文保存成功");});const errors=await page.getByTestId("document-error").allTextContents();assert.deepEqual(errors,[]);assert.equal(await panel.getAttribute("data-dirty"),"false");}
async function mdSource(){return page.getByTestId("markdown-content").evaluate(n=>(n.cmTile?.view??n.cmView?.view).state.doc.toString());}
async function renderChecks(){
 assert.equal(await rich.locator(".katex").count(),4);assert.equal(await rich.locator("table tr").count(),2);
 assert.equal(await rich.locator("table tr").first().locator("th,td").count(),3);
 await page.waitForFunction(()=>{const img=document.querySelector('[data-testid="rich-content"] .resource-image img');return img?.complete&&img.naturalWidth>0;});
 assert.equal(await rich.locator("figure").getAttribute("data-resource-id"),resourceId);
}
async function inventory(root){
 const files={},directories=[];
 async function walk(dir){for(const e of await fs.readdir(dir,{withFileTypes:true})){const p=path.join(dir,e.name),rel=path.relative(root,p).split(path.sep).join("/");
 if(e.isDirectory()){directories.push(rel);await walk(p);}else if(e.isFile()&&!rel.endsWith("content.json"))files[rel]=await fileHash(p);
 }}
 await walk(root);return {files,directories:directories.sort()};
}
try{
 if(mode==="insertions"){
  const prior=JSON.parse(await fs.readFile(path.join(evidence,"desktop-exercise.json"),"utf8"));
  await fs.writeFile(path.join(prior.root,"普通主题/content.json"),JSON.stringify(wrap({type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"独立插入测试"}]}]})));
  await page.getByTestId("root-path").fill(prior.root);await click("open-workspace","workspace_open");
  await node("普通主题",prior.ids["普通主题"]);
  await rich.click();await page.keyboard.press("Control+a");await page.keyboard.insertText("V03 工具栏插入验证");
  await page.getByTestId("math-latex").fill("E=mc^2");await click("insert-inline-math");
  await page.getByTestId("math-latex").fill("\\int_0^1 x^2\\,dx=\\frac{1}{3}");await click("insert-block-math");
  assert.equal(await rich.locator(".katex").count(),2);await page.keyboard.press("Enter");await click("insert-table");assert.equal(await rich.locator(".blockMath").count(),1);
  assert.equal(await rich.locator("table tr").count(),2);assert.equal(await rich.locator("table tr").first().locator("th").count(),3);
  await replaceLine(rich.locator("table tr").nth(1).locator("td").first(),"新增单元格");
  await save();
  const data=await invoke("document_load",{sessionId:await sid(),nodeId:prior.ids["普通主题"]});
  const all=n=>[n,...(n.content??[]).flatMap(all)],nodes=all(data.content.document);
  assert.deepEqual(nodes.filter(n=>n.type==="inlineMath").map(n=>n.attrs.latex),["E=mc^2"]);
  assert.deepEqual(nodes.filter(n=>n.type==="blockMath").map(n=>n.attrs.latex),["\\int_0^1 x^2\\,dx=\\frac{1}{3}"]);
  assert.equal(nodes.filter(n=>n.type==="table").length,1);assert.ok(nodes.some(n=>n.type==="text"&&n.text==="新增单元格"));
  assert.deepEqual(await inventory(prior.root),prior.inventory);assert.deepEqual(errors,[]);
  await panel.screenshot({path:path.join(evidence,"formula-table-inserted.png")});
  pass("V03-04 工具栏实际插入两类公式与2×3表格并持久化",{nodeId:data.nodeId,sha256:data.fingerprint.sha256});
  await fs.writeFile(path.join(evidence,"toolbar-insertions.json"),JSON.stringify({results,errors,document:data.content},null,2));
 }else if(mode==="reopen"){
  const prior=JSON.parse(await fs.readFile(path.join(evidence,"desktop-exercise.json"),"utf8"));
  await page.getByTestId("root-path").fill(prior.root);await click("open-workspace","workspace_open");
  await node("基础正文",prior.ids["基础正文"]);await renderChecks();
  const loaded=await invoke("document_load",{sessionId:await sid(),nodeId:prior.ids["基础正文"]});
  assert.deepEqual(loaded.content,prior.expected);assert.equal(loaded.fingerprint.sha256,prior.savedHash);
  assert.deepEqual(await inventory(prior.root),prior.inventory);
  await panel.screenshot({path:path.join(evidence,"document-reopened.png")});
  pass("V03-05 新Tauri进程正文/公式/图片/表格完整重开",{nodeId:loaded.nodeId,sha256:loaded.fingerprint.sha256});
  assert.deepEqual(errors,[]);await fs.writeFile(path.join(evidence,"desktop-reopen.json"),JSON.stringify({results,errors,dialogs},null,2));
 }else{
  const run=path.join(evidence,"test-data","run-"+Date.now());await fs.mkdir(run,{recursive:true});
  const root=path.join(run,"正文测试库");
  await page.getByTestId("root-path").fill(root);await page.getByTestId("workspace-name").fill("V03 正文验证");
  await click("create-workspace","workspace_create");
  const names=["基础正文","复杂表格","下划线样例","损坏正文","丢失正文","只读保存","外部冲突","普通主题"];
  for(const name of names){await page.getByTestId("parent").selectOption("");await page.getByTestId("node-name").fill(name);await click("create-topic","node_create");}
  const snap=await snapshot(),ids=Object.fromEntries(snap.nodes.map(n=>[n.title,n.nodeId]));
  const body=name=>path.join(root,name,"content.json");
  const plain=label=>({type:"doc",content:[{type:"paragraph",content:[{type:"text",text:label}]}]});
  for(const name of names)await fs.writeFile(body(name),JSON.stringify(wrap(name==="基础正文"?basic:name==="复杂表格"?complex:name==="下划线样例"?styled:plain(name)),null,2)+"\n");
  await fs.writeFile(body("损坏正文"),"{broken");await fs.unlink(body("丢失正文"));
  const imagePath="__kg_resources/images/系统示意 图#1.png";
  await fs.copyFile(path.resolve("src-tauri/icons/icon.png"),path.join(root,"基础正文",imagePath));
  await fs.writeFile(path.join(root,"基础正文/.kg-resources.json"),JSON.stringify({schemaVersion:1,resources:[{resourceId,resourceType:"image",displayName:"系统示意图",relativePath:imagePath}]}));
  const originalInventory=await inventory(root);
  await node("基础正文",ids["基础正文"]);assert.equal(await panel.getAttribute("data-dirty"),"false");await renderChecks();
  const initial=await invoke("document_load",{sessionId:await sid(),nodeId:ids["基础正文"]});assert.ok(equivalent(initial.content.document,basic));
  await panel.screenshot({path:path.join(evidence,"rich-editor.png")});
  await rich.locator(".blockMath").first().screenshot({path:path.join(evidence,"formula.png")});
  pass("V03-01 真实NodeId加载与Schema/原始JSON对应",{nodeId:ids["基础正文"],fingerprint:initial.fingerprint});
  const expected=structuredClone(basic);expected.content[0].content[0].text="V03 可视化编辑";
  await replaceLine(rich.locator("h1"),"V03 可视化编辑");
  await page.keyboard.press("Control+z");assert.equal(await rich.locator("h1").innerText(),"V03 技术验证");
  await page.keyboard.press("Control+y");assert.equal(await rich.locator("h1").innerText(),"V03 可视化编辑");
  await page.keyboard.press("Home");await page.keyboard.press("Shift+End");
  for(const level of [3,2,1]){await click("format-h"+level);assert.equal(await rich.locator("h"+level).first().innerText(),"V03 可视化编辑");}
  for(const [button,tag] of [["format-bold","strong"],["format-italic","em"],["format-underline","u"]]){
   await click(button);assert.equal(await rich.locator("h1 "+tag).count(),1);await click(button);
  }
  await replaceLine(rich.locator("table tr").nth(1).locator("td").nth(1),"单位修改");
  expected.content.at(-1).content[1].content[1].content[0].content[0].text="单位修改";
  assert.equal(await panel.getAttribute("data-dirty"),"true");await save();
  const richSaved=JSON.parse(await fs.readFile(body("基础正文"),"utf8"));assert.ok(equivalent(richSaved.document,expected));
  pass("V03-02 可视化编辑/标题/格式/撤销重做/单元格修改",{dirtyCleared:true});
  const beforeModes=await fileHash(body("基础正文"));
  const roundTrips=[];
  for(let i=0;i<10;i++){
   await click("mode-markdown");assert.equal(await panel.getAttribute("data-mode"),"markdown");
   assert.equal(await mdSource(),toMarkdown(expected).source);
   if(i===0)await panel.screenshot({path:path.join(evidence,"markdown-editor.png")});
   await click("mode-rich");assert.equal(await panel.getAttribute("data-mode"),"rich");roundTrips.push(i+1);
  }
  assert.equal(await fileHash(body("基础正文")),beforeModes);
  await click("mode-markdown");
  const changed=toMarkdown(expected).source.replace("V03 可视化编辑","V03 源码修改");
  await page.getByTestId("markdown-content").click();await page.keyboard.press("Control+a");await page.keyboard.insertText(changed);
  const withExtra=changed+"\n\n临时文字";await page.keyboard.press("Control+End");await page.keyboard.insertText("\n\n临时文字");await page.keyboard.press("Control+z");
  assert.equal(await mdSource(),changed);
  expected.content[0].content[0].text="V03 源码修改";await save();await click("mode-rich");assert.equal(await rich.locator("h1").innerText(),"V03 源码修改");assert.equal(await panel.getAttribute("data-dirty"),"false");
  assert.ok(equivalent(JSON.parse(await fs.readFile(body("基础正文"),"utf8")).document,expected));
  pass("V03-03 十次UI往返/CodeMirror修改及撤销/JSON提交",{roundTrips:roundTrips.length});
  await click("mode-read");assert.equal(await page.getByTestId("editor-toolbar").count(),0);assert.equal(await rich.getAttribute("contenteditable"),"false");await renderChecks();
  await panel.screenshot({path:path.join(evidence,"image-table-reading.png")});
  await click("mode-rich");assert.equal(await panel.getAttribute("data-dirty"),"false");
  pass("V03-04 公式/图片/2×3表格/阅读模式",{mathNodes:4,resourceId,tableRows:2,tableColumns:3});
  for(const name of ["复杂表格","下划线样例"]){
   await node(name,ids[name]);const before=await fileHash(body(name));await click("mode-markdown");
   await page.getByTestId("document-error").waitFor();assert.equal(await panel.getAttribute("data-mode"),"rich");assert.equal(await fileHash(body(name)),before);
   await panel.screenshot({path:path.join(evidence,name==="复杂表格"?"unsafe-conversion-blocked.png":"underline-conversion-blocked.png")});
  }
  await node("基础正文",ids["基础正文"]);const safeHash=await fileHash(body("基础正文"));await click("mode-markdown");
  const invalid=toMarkdown(expected).source+"\n\n<div>无法安全转换</div>";
  await page.getByTestId("markdown-content").click();await page.keyboard.press("Control+a");await page.keyboard.insertText(invalid);
  await click("document-save");await page.getByTestId("document-error").waitFor();
  await click("mode-rich");assert.equal(await panel.getAttribute("data-mode"),"markdown");assert.equal(await mdSource(),invalid);assert.equal(await fileHash(body("基础正文")),safeHash);
  dialogChoice="accept";await click("markdown-discard");dialogChoice="dismiss";assert.equal(await panel.getAttribute("data-mode"),"rich");
  dialogChoice="accept";await click("document-reload");dialogChoice="dismiss";await page.getByTestId("document-status").filter({hasText:"正文已加载"}).waitFor();
  pass("V03-06 有损转换/无效源码阻断并保留双方输入",{complexTable:true,underline:true,sourceRetained:true});
  for(const name of ["损坏正文","丢失正文"]){
   const before=name==="损坏正文"?await fs.readFile(body(name),"utf8"):null;
   await node(name,ids[name],false);assert.equal(await panel.getAttribute("data-loaded"),"false");
   if(before!==null)assert.equal(await fs.readFile(body(name),"utf8"),before);else await assert.rejects(fs.access(body(name)));
  }
  pass("V03-06 损坏和丢失正文不补空白不覆盖",{corruptPreserved:true,missingStillMissing:true});
  await node("普通主题",ids["普通主题"]);await replaceLine(rich.locator("p").first(),"尚未保存的本地输入");
  await click("node-基础正文");assert.equal(await panel.getAttribute("data-node-id"),ids["普通主题"]);assert.ok((await rich.innerText()).includes("尚未保存的本地输入"));
  const oldSession=await sid();await page.getByTestId("root-path").fill(root);await click("open-workspace");assert.equal(await sid(),oldSession);assert.equal(await panel.getAttribute("data-dirty"),"true");
  const closePrompt=page.waitForEvent("dialog");await invoke("plugin:window|close",{label:"main"});await closePrompt;assert.equal(await panel.getAttribute("data-dirty"),"true");
  await save();await node("只读保存",ids["只读保存"]);await replaceLine(rich.locator("p").first(),"只读时仍保留的输入");
  const readOnlyBefore=await fileHash(body("只读保存"));await fs.chmod(body("只读保存"),0o444);
  try{await click("document-save");await page.getByTestId("document-status").filter({hasText:"保存失败"}).waitFor();assert.equal(await panel.getAttribute("data-dirty"),"true");assert.ok((await rich.innerText()).includes("只读时仍保留的输入"));assert.equal(await fileHash(body("只读保存")),readOnlyBefore);}
  finally{await fs.chmod(body("只读保存"),0o666);}
  dialogChoice="accept";await node("外部冲突",ids["外部冲突"]);dialogChoice="dismiss";
  await replaceLine(rich.locator("p").first(),"本地编辑内容");const external=wrap(plain("外部程序新版本"));const externalBytes=JSON.stringify(external);
  await fs.writeFile(body("外部冲突"),externalBytes);await click("document-save");await page.getByTestId("document-error").filter({hasText:"CONFLICT_EXTERNAL"}).waitFor();
  assert.equal(await panel.getAttribute("data-dirty"),"true");assert.ok((await rich.innerText()).includes("本地编辑内容"));assert.equal(await fs.readFile(body("外部冲突"),"utf8"),externalBytes);
  await panel.screenshot({path:path.join(evidence,"external-conflict.png")});
  dialogChoice="accept";await node("基础正文",ids["基础正文"]);dialogChoice="dismiss";
  pass("V03-06 未保存导航/Workspace切换/只读保存失败/外部变化拒写",{dialogs,dirtyKept:true});
  const old=await invoke("document_load",{sessionId:await sid(),nodeId:ids["基础正文"]});const formerSession=await sid();
  const secondRoot=path.join(run,"会话隔离库");await page.getByTestId("root-path").fill(secondRoot);await click("create-workspace","workspace_create");
  const stale=await page.evaluate(async args=>{try{await window.__TAURI_INTERNALS__.invoke("document_save",args);return {code:"UNEXPECTED_SUCCESS"};}catch(e){return e;}},{sessionId:formerSession,nodeId:ids["基础正文"],loadedFingerprint:old.fingerprint,editRevision:99,content:old.content});assert.equal(stale.code,"SESSION_EXPIRED");
  await page.getByTestId("root-path").fill(root);await click("open-workspace","workspace_open");await node("基础正文",ids["基础正文"]);await renderChecks();
  assert.deepEqual(await inventory(root),originalInventory);
  const expectedFinal=JSON.parse(await fs.readFile(body("基础正文"),"utf8"));
  assert.ok(equivalent(expectedFinal.document,expected));assert.deepEqual(errors,[]);
  pass("V03-05 实际content.json保存及旧会话拒写",{sha256:await fileHash(body("基础正文")),staleCode:stale.code});
  await fs.writeFile(path.join(evidence,"desktop-exercise.json"),JSON.stringify({root,ids,workspaceId:snap.workspace.workspaceId,expected:expectedFinal,savedHash:await fileHash(body("基础正文")),inventory:originalInventory,roundTrips,results,errors,dialogs,staleSession:stale},null,2));

 }
 console.log("V03_DESKTOP_COMPLETE",mode);process.exit(0);
}catch(error){
 console.error(error);const suffix=Date.now();
 await page.screenshot({path:path.join(evidence,"failure-"+suffix+".png"),fullPage:true}).catch(()=>{});
 await fs.writeFile(path.join(evidence,"failure-"+suffix+".json"),JSON.stringify({error:String(error),stack:error.stack,results,errors,dialogs},null,2));process.exit(1);
}
