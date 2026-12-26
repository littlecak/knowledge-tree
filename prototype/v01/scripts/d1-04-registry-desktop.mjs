import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {chromium} from "playwright-core";

assert(process.argv[2], "Provide a new evidence directory and optional standard Tauri executable");
const evidence = path.resolve(process.argv[2]);
const executable = path.resolve(process.argv[3] ?? "src-tauri/target/debug/knowledge-tree-v01.exe");
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d1-04-registry-"));
const profile = path.join(fixture, "app-local-profile");
const firstRoot = path.join(fixture, "Knowledge A");
const secondRoot = path.join(fixture, "Knowledge B");
const copyParent = path.join(fixture, "Explorer destination");
const copyRoot = path.join(copyParent, path.basename(firstRoot));
const processes = [];

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const registry = () => fs.readFile(path.join(profile, "workspace-registry.json"), "utf8").then(JSON.parse);

async function save(file, record) {
  await fs.writeFile(path.join(evidence, file), JSON.stringify(record, null, 2) + "\n");
}

async function until(check, message, timeout = 24000) {
  const deadline = performance.now() + timeout;
  let problem;
  while (performance.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      problem = error;
    }
    await sleep(70);
  }
  throw new Error(message, {cause: problem});
}

async function portNumber() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, "127.0.0.1", resolve).on("error", reject));
  const {port} = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function start(label) {
  const cache = await fs.mkdtemp(path.join(fixture, "webview-"));
  const port = await portNumber();
  const remote = "http://127.0.0.1:" + port;
  const child = spawn(executable, [], {
    cwd: path.dirname(executable),
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      KG_LOCAL_CONFIG_DIR: profile,
      KG_D1_01_TEST_INIT_BARRIER: "",
      KG_D1_02_TEST_OPERATION_BARRIER: "",
      KG_D1_04_TEST_OPERATION_BARRIER: "",
      KG_V05_FIXTURES: "",
      KG_V06_TEST_REPLACE_BARRIER: "",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
      WEBVIEW2_USER_DATA_FOLDER: cache,
    },
  });
  processes.push(child);
  await until(async () => {
    const targets = await fetch(remote + "/json/list").then(response => response.json());
    return targets.some(target => target.type === "page");
  }, label + " CDP failed to load");
  const browser = await chromium.connectOverCDP(remote);
  const page = browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(12000);
  await page.getByTestId("open-workspace").waitFor();
  return {label, child, browser, page};
}

async function invoke(app, command, args = {}) {
  const result = await app.page.evaluate(async ({command,args}) => {
    try {
      return {ok: await window.__TAURI_INTERNALS__.invoke(command,args)};
    } catch (error) {
      return {error};
    }
  }, {command,args});
  if ("error" in result) throw result.error;
  return result.ok;
}

const active = app => app.page.getByTestId("workspace-info").getAttribute("data-session-id");
const snapshot = (app, sessionId) => invoke(app, "sync_current", {sessionId});

async function open(app, root, {create = false, name, previous} = {}) {
  await app.page.getByTestId("root-path").fill(root);
  if (create) await app.page.getByTestId("workspace-name").fill(name);
  await app.page.getByTestId(create ? "create-workspace" : "open-workspace").click();
  const id = await until(async () => {
    const id = await active(app);
    return id && id !== previous && id;
  }, "Workspace not active: " + root);
  return snapshot(app,id);
}

async function close(app) {
  await app.page.getByTestId("close-workspace").click();
  await app.page.getByTestId("workspace-info").waitFor({state: "detached"});
}

async function exit(app) {
  await invoke(app, "plugin:window|close", {label: "main"}).catch(() => {});
  await until(() => app.child.exitCode !== null || app.child.signalCode !== null, app.label + " did not exit");
  assert.equal(app.child.exitCode, 0);
}

async function reveal(app) {
  const details = app.page.getByTestId("workspace-registry");
  if (await details.getAttribute("open") === null) await details.locator("summary").click();
}

async function inventory(root) {
  const files = [];
  async function visit(relative) {
    const file = path.join(root, relative);
    const stat = await fs.lstat(file, {bigint:true});
    const entry = {relative, size: String(stat.size), mtimeNs: String(stat.mtimeNs)};
    if (stat.isDirectory()) {
      files.push({...entry, kind: "directory"});
      for (const child of (await fs.readdir(file)).sort()) {
        await visit(path.posix.join(relative, child));
      }
    } else {
      files.push({...entry, kind: "file", sha256: sha256(await fs.readFile(file))});
    }
  }
  await visit(".");
  return files;
}

const copiedBytes = entries => entries.map(({size, mtimeNs, ...entry}) => entry);

async function shellCopy(source, destination) {
  const quote = text => "'" + text.replaceAll("'", "''") + "'";
  const script = "$ErrorActionPreference='Stop'; $shell=New-Object -ComObject Shell.Application; " +
    "$to=$shell.NameSpace(" + quote(destination) + "); if($null -eq $to){throw 'Invalid CopyHere destination'}; " +
    "$to.CopyHere(" + quote(source) + ",20)";
  execFileSync("powershell.exe", ["-NoProfile","-NonInteractive","-EncodedCommand",
    Buffer.from(script,"utf16le").toString("base64")], {windowsHide:true});
}

async function registryRow(app, suffix) {
  const rows = app.page.getByTestId("workspace-registration");
  const count = await rows.count();
  for (let index=0; index<count; index++) {
    const row=rows.nth(index);
    if ((await row.getAttribute("data-root-path"))?.endsWith(suffix)) return row;
  }
  return null;
}

async function seed(writer, sessionId) {
  const category = (await invoke(writer,"node_create",{sessionId,parentId:null,name:"资料",nodeKind:"category"}))
    .nodes.find(node => node.title === "资料");
  const topic = (await invoke(writer,"node_create",{sessionId,parentId:category.nodeId,name:"主题",nodeKind:"topic"}))
    .nodes.find(node => node.title === "主题");
  const fixtureFile = path.join(fixture,"附件.txt");
  await fs.writeFile(fixtureFile,"registry and migration fixture\n");
  const resource = await invoke(writer,"resource_import",{sessionId,nodeId:topic.nodeId,
    sourcePath:fixtureFile,resourceType:"attachment"});
  const baseline = await invoke(writer,"document_load",{sessionId,nodeId:topic.nodeId});
  const edited = {...baseline.content, document:{type:"doc",content:[{type:"paragraph",
    content:[{type:"text",text:"迁移后保留这段正文。"}]}]}};
  await invoke(writer,"document_save",{sessionId,nodeId:topic.nodeId,content:edited,editRevision:1,
    loadedFingerprint:baseline.fingerprint,base:baseline});
  return {categoryId:category.nodeId,topicId:topic.nodeId,resourceId:resource.resourceId};
}

await fs.mkdir(evidence, {recursive:true});
try {
  const writer = await start("writer");
  const original = await open(writer,firstRoot,{create:true,name:"知识库 A"});
  assert.equal(original.role,"Writer");
  const identities = await seed(writer,original.sessionId);
  const entries = await invoke(writer,"workspace_registry_list");
  assert.equal(entries[0].workspaceId,original.workspace.workspaceId);
  assert(entries[0].lastOpenedAt);

  const second = await open(writer,secondRoot,{create:true,name:"知识库 B",previous:original.sessionId});
  await assert.rejects(invoke(writer,"node_create",{sessionId:original.sessionId,parentId:null,
    name:"旧会话",nodeKind:"topic"}),error=>error.code==="SESSION_EXPIRED");
  assert.equal((await invoke(writer,"workspace_registry_list"))[0].workspaceId,second.workspace.workspaceId);

  await reveal(writer);
  const firstRow = await until(()=>registryRow(writer,"Knowledge A"),"First registration not displayed");
  await firstRow.getByTestId("open-registered-workspace").click();
  await until(async()=>await active(writer)!==second.sessionId,"Switch via registry did not occur");
  const reopened = await snapshot(writer,await active(writer));
  assert.equal(reopened.workspace.workspaceId,original.workspace.workspaceId);
  const recent = await invoke(writer,"workspace_registry_list");
  assert.equal(recent[0].workspaceId,original.workspace.workspaceId);
  await close(writer);

  const originalBefore = await inventory(firstRoot);
  await fs.mkdir(copyParent);
  await shellCopy(firstRoot,copyParent);
  const destinationBefore = await until(async()=>{
    const actual = await inventory(copyRoot);
    return JSON.stringify(copiedBytes(actual))===JSON.stringify(copiedBytes(originalBefore)) && actual;
  },"Windows Shell CopyHere did not reproduce the closed Workspace directory");

  await writer.page.getByTestId("root-path").fill(copyRoot);
  await reveal(writer);
  await writer.page.getByTestId("register-workspace").click();
  await until(async()=>{
    const items=await invoke(writer,"workspace_registry_list");
    return items.filter(entry=>entry.workspaceId===original.workspace.workspaceId).length===2;
  },"Same identity should retain both canonical paths");
  await writer.page.getByTestId("workspace-duplicate-path").first().waitFor();
  await writer.page.screenshot({path:path.join(evidence,"same-identity-locations.png")});
  const choices=await invoke(writer,"workspace_registry_list");
  const copyRegistration=choices.find(entry=>entry.rootPath.includes("Explorer destination"));
  assert(copyRegistration && !copyRegistration.lastOpenedAt);
  const row=writer.page.getByTestId("workspace-registration").filter({hasText:"Explorer destination"});
  await row.getByTestId("open-registered-workspace").click();
  const migrated=await snapshot(writer,await active(writer));
  assert.equal(migrated.workspace.workspaceId,original.workspace.workspaceId);
  assert.equal(migrated.role,"Writer");
  assert.equal(migrated.nodes.find(node=>node.nodeId===identities.topicId)?.parentId,identities.categoryId);
  const body=await invoke(writer,"document_load",{sessionId:migrated.sessionId,nodeId:identities.topicId});
  assert(JSON.stringify(body.content).includes("迁移后保留这段正文"));
  const resource=await invoke(writer,"resource_resolve",{sessionId:migrated.sessionId,
    nodeId:identities.topicId,resourceId:identities.resourceId});
  assert.equal(resource.sha256,sha256(await fs.readFile(path.join(fixture,"附件.txt"))));

  const reader=await start("reader");
  const observed=await open(reader,firstRoot,{});
  assert.equal(observed.role,"Reader");
  assert.equal(observed.workspace.workspaceId,migrated.workspace.workspaceId);
  const locks={
    writer:(await invoke(writer,"sync_status",{sessionId:migrated.sessionId})).lock,
    reader:(await invoke(reader,"sync_status",{sessionId:observed.sessionId})).lock,
  };
  assert.equal(locks.writer.name,locks.reader.name);
  assert.notEqual(locks.writer.processId,locks.reader.processId);
  await close(reader);
  const originalAfter=await inventory(firstRoot);
  assert.deepEqual(originalAfter,originalBefore);

  await reveal(writer);
  const sourceEntry=writer.page.getByTestId("workspace-registration").filter({hasText:"Knowledge B"});
  const beforeRemoval=await inventory(secondRoot);
  await sourceEntry.getByTestId("remove-registered-workspace").click();
  await until(async()=>!(await invoke(writer,"workspace_registry_list"))
    .some(entry=>entry.workspaceId===second.workspace.workspaceId),"Registration removal not persisted");
  assert.deepEqual(await inventory(secondRoot),beforeRemoval);
  await writer.page.getByTestId("root-path").fill(secondRoot);
  await writer.page.getByTestId("register-workspace").click();
  await until(async()=>(await invoke(writer,"workspace_registry_list"))
    .some(entry=>entry.workspaceId===second.workspace.workspaceId),"Existing Workspace registration failed");
  await fs.rename(secondRoot,path.join(fixture,"Knowledge B moved"));
  await writer.page.getByTestId("refresh-workspace-registry").click();
  const stale=writer.page.getByTestId("workspace-registration").filter({hasText:"Knowledge B"});
  await until(async()=>await stale.getAttribute("data-availability")==="missing","Missing path not indicated");
  assert(await stale.getByTestId("open-registered-workspace").isDisabled());

  // Put another valid Workspace at the registered path without refreshing the UI.
  await fs.cp(firstRoot,secondRoot,{recursive:true});
  const replacementBefore=await inventory(secondRoot);
  await assert.rejects(invoke(writer,"workspace_open",{
    rootPath:secondRoot,expectedWorkspaceId:second.workspace.workspaceId,
  }),error=>error.code==="REGISTRY_IDENTITY_CHANGED");
  assert.equal(await active(writer),migrated.sessionId);
  assert.deepEqual(await inventory(secondRoot),replacementBefore);
  await writer.page.getByTestId("refresh-workspace-registry").click();
  await until(async()=>await stale.getAttribute("data-availability")==="identityChanged",
    "Changed identity not indicated");
  await close(writer);
  await exit(writer);
  await exit(reader);
  const persisted=await registry();
  assert.equal(persisted.registrations.length,3);
  const reopenedProfile=await start("fresh profile process");
  const loadedOnRestart=await invoke(reopenedProfile,"workspace_registry_list");
  assert.equal(loadedOnRestart.length,3);
  assert(loadedOnRestart.some(entry=>entry.availability==="identityChanged"));
  await exit(reopenedProfile);
  assert(!originalAfter.some(entry=>entry.relative.includes("workspace-registry")));
  assert.deepEqual(await inventory(firstRoot),originalBefore);
  await save("registry-desktop.json",{
    passed:true,executable,buildSha256:sha256(await fs.readFile(executable)),fixture,profile,
    source:"Windows Shell.Application NameSpace.CopyHere",identities,locks,
    original:originalBefore,copiedBeforeOpen:destinationBefore,readerZeroWrites:originalAfter,
    explicitChoices:choices,persistedRegistry:persisted,loadedOnRestart,
    missingPathConfirmed:true,changedIdentityRejected:true,
  });
  console.log("PASS D1-04 Registry, recent opens, switch/close, path selection, Shell copy and cross-process role");
} catch (error) {
  console.error(error);
  await save("registry-desktop-failure.json",{
    passed:false,executable,fixture,
    error:{message:error?.message??String(error),stack:error?.stack,cause:error?.cause},
  });
  process.exitCode=1;
} finally {
  for (const child of processes) if (child.exitCode===null && child.signalCode===null) child.kill();
  setTimeout(()=>process.exit(process.exitCode??0),250).unref();
}
