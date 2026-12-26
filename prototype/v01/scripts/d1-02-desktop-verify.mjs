import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const project = fileURLToPath(new URL("../", import.meta.url));
const evidenceDir = path.resolve(process.argv[2] ?? path.join(project, "../../docs/V1.0/阶段一/evidence-d1-02"));
const executable = path.resolve(process.argv[3] ?? path.join(project, "src-tauri/target/debug/knowledge-tree-v01.exe"));
const mode = process.argv[4] ?? "standard";
assert(["standard", "isolated", "baseline"].includes(mode));
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d1-02-"));
const results = [];
const processes = [];
const errors = [];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const buildHash = sha256(await fs.readFile(executable));
const json = (name, data) => fs.writeFile(path.join(evidenceDir, name), JSON.stringify(data, null, 2) + "\n");

async function inventory(workspace) {
  const result = [];
  async function visit(relative) {
    const full = relative ? path.join(workspace, relative) : workspace;
    const stat = await fs.lstat(full, {bigint: true});
    const entry = {path: relative || ".", mtimeNs: String(stat.mtimeNs)};
    if (stat.isDirectory()) {
      result.push({...entry, kind: "directory"});
      for (const name of (await fs.readdir(full)).sort()) {
        await visit(path.join(relative, name));
      }
    } else if (stat.isSymbolicLink()) {
      result.push({...entry, kind: "link", target: await fs.readlink(full)});
    } else {
      result.push({...entry, kind: "file", size: String(stat.size), sha256: sha256(await fs.readFile(full))});
    }
  }
  await visit("");
  return result;
}

async function absence(full) {
  await assert.rejects(fs.lstat(full), error => error.code === "ENOENT");
}

async function unchanged(name, workspace, before) {
  const after = await inventory(workspace);
  await json(name, {workspace, before, after});
  assert.deepEqual(after, before, name);
}

async function until(fn, message, timeout = 18000) {
  const end = performance.now() + timeout;
  let cause;
  do {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      cause = error;
    }
    await sleep(60);
  } while (performance.now() < end);
  throw new Error(message, {cause});
}

async function steady(workspace) {
  return until(async () => {
    const first = await inventory(workspace);
    await sleep(500);
    const next = await inventory(workspace);
    return JSON.stringify(first) === JSON.stringify(next) && next;
  }, "工作区清单没有稳定");
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).on("error", reject));
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function start(label, env = {}) {
  const port = await availablePort();
  const cache = await fs.mkdtemp(path.join(testRoot, "webview-"));
  const remote = "http://127.0.0.1:" + port;
  const child = spawn(executable, [], {cwd: path.dirname(executable), windowsHide: true, stdio: "ignore", env: {
    ...process.env,
    KG_V05_FIXTURES: "",
    KG_V05_TEST_INTERVAL_MS: "",
    KG_V06_TEST_REPLACE_BARRIER: "",
    KG_V06_TEST_SAVE_RESPONSE_MS: "",
    KG_D1_01_TEST_INIT_BARRIER: "",
    ...env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
    WEBVIEW2_USER_DATA_FOLDER: cache,
  }});
  processes.push(child);
  child.on("error", error => errors.push(label + ": " + error.message));
  await until(async () => {
    const response = await fetch(remote + "/json/list", {signal: AbortSignal.timeout(1200)});
    return (await response.json()).some(target => target.type === "page");
  }, label + " WebView2 调试页不可用", 24000);
  const browser = await chromium.connectOverCDP(remote);
  const page = browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => errors.push(label + ": " + error.message));
  const app = {label, child, browser, page, pid: child.pid, port};
  await element(app, "open-workspace").waitFor();
  return app;
}

function element(app, id) {
  return app.page.getByTestId(id);
}

async function invoke(app, cmd, args = {}) {
  const response = await app.page.evaluate(async ({cmd, args}) => {
    try {
      return {value: await window.__TAURI_INTERNALS__.invoke(cmd, args)};
    } catch (error) {
      return {error};
    }
  }, {cmd, args});
  if ("error" in response) throw response.error;
  return response.value;
}

async function reject(app, command, args, codes) {
  try {
    await invoke(app, command, args);
  } catch (error) {
    assert([codes].flat().includes(error.code), command + " " + JSON.stringify(error));
    return {command, request: args, code: error.code, path: error.path ?? null, details: error.details ?? null};
  }
  assert.fail(command + " 意外成功 " + JSON.stringify(args));
}

function current(app, sessionId) {
  return invoke(app, "sync_current", {sessionId});
}

async function lock(app, sessionId) {
  const value = (await invoke(app, "sync_status", {sessionId})).lock;
  assert.equal(value.processId, app.pid);
  return value;
}

async function active(app) {
  return await element(app, "workspace-info").count()
    ? element(app, "workspace-info").getAttribute("data-session-id")
    : null;
}

async function open(app, workspace, role, create = false, phase = "Ready") {
  const previous = await active(app);
  await element(app, "root-path").fill(workspace);
  if (create) await element(app, "workspace-name").fill("D1 测试库");
  await element(app, create ? "create-workspace" : "open-workspace").click();
  const currentId = await until(async () => {
    const id = await active(app);
    return id && id !== previous && id;
  }, app.label + " 未进入预期会话 " + workspace);
  const info = await current(app, currentId);
  assert.equal(info.role, role);
  assert.equal(info.phase, phase);
  return info;
}

async function close(app) {
  await element(app, "close-workspace").click();
  await element(app, "workspace-info").waitFor({state: "detached"});
}

async function exit(app, force = false) {
  if (force) {
    assert(app.child.kill(), app.label);
  } else {
    await invoke(app, "plugin:window|close", {label: "main"}).catch(() => {});
  }
  await until(() => app.child.exitCode !== null || app.child.signalCode !== null, app.label + " 未退出");
  if (!force) assert.equal(app.child.exitCode, 0);
}

async function pass(id, details) {
  results.push({id, status: "passed", details});
  const completed = {mode, testRoot, executable, buildHash, results, errors};
  await json("desktop-" + mode + "-progress.json", completed);
  console.log("PASS", id);
}


const stateFile = workspace => path.join(workspace, ".kg", "logs", "managed-state.json");
const journalFile = workspace => path.join(workspace, ".kg", "operation-journal.json");
const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
const node = (snap, name) => snap.nodes.find(item => item.title === name);
const has = (snap, code) => snap.issues.some(issue => issue.code === code);
const binding = (state, id) => state.entries[id + "/.kg-node.json"];
const meta = (workspace, relative) => path.join(workspace, relative, ".kg-node.json");
const changedId = "57409ff5-dc26-4d35-a1fe-aa40246bcbb7";
const fixture = name => path.join(testRoot, name);
const request = (id, name, parentId = null, nodeKind = "topic") => ({sessionId: id, parentId, name, nodeKind});
const createNode = (app, ...args) => invoke(app, "node_create", request(...args));
const settle = (app, id, predicate, message) => until(async () => {
  const snapshot = await current(app, id);
  return predicate(snapshot) && snapshot;
}, message);
const changeId = async (workspace, relative) => {
  const file = meta(workspace, relative);
  const before = await fs.readFile(file);
  const original = JSON.parse(before);
  const after = Buffer.from(JSON.stringify({...original, nodeId: changedId}, null, 2) + "\n");
  await fs.writeFile(file, after);
  return {before, after, id: original.nodeId};
};

async function offline(old) {
  const workspace = fixture(old ? "old-control" : "offline");
  const writer = await start("offline Writer");
  let session = await open(writer, workspace, "Writer", true);
  await createNode(writer, session.sessionId, "原节点");
  await close(writer);
  const evidence = await changeId(workspace, "原节点");
  const prior = await read(stateFile(workspace));
  const protectedBefore = (await inventory(workspace)).filter(entry => entry.path.startsWith("原节点"));
  session = await open(writer, workspace, "Writer");
  const after = await read(stateFile(workspace));
  const protectedAfter = (await inventory(workspace)).filter(entry => entry.path.startsWith("原节点"));
  assert.deepEqual(protectedAfter, protectedBefore);
  if (old) {
    assert.equal(node(session, "原节点")?.nodeId, changedId);
  } else {
    assert(!session.nodes.some(item => item.nodeId === changedId));
    assert(has(session, "MANAGED_EXTERNAL"));
    assert.deepEqual(binding(after, evidence.id), binding(prior, evidence.id));
    await reject(writer, "node_rename", {sessionId: session.sessionId, nodeId: changedId, name: "不得重命名"}, ["NOT_FOUND_CONFIRMED", "NODE_UNAVAILABLE"]);
    await writer.page.screenshot({path: path.join(evidenceDir, "offline-identity.png")});
  }
  await json("offline-" + mode + ".json", {original: JSON.parse(evidence.before), altered: JSON.parse(evidence.after),
    hashes: {original: sha256(evidence.before), altered: sha256(evidence.after)}, beforeLedger: prior, afterLedger: after,
    observed: session.nodes, issues: session.issues, protectedBefore, protectedAfter});
  await close(writer);
  await exit(writer);
  await pass(old ? "D1-02-01-old-control" : "D1-02-01", {originalId: evidence.id, alteredId: changedId});
}

async function normal() {
  await offline(false);
  const workspace = fixture("operations");
  const sentinel = fixture("standard-must-ignore");
  await fs.mkdir(sentinel);
  await fs.writeFile(path.join(sentinel, "arm"), "nodeCreate:prepared");
  const writer = await start("operations Writer", {KG_D1_02_TEST_OPERATION_BARRIER: sentinel});
  const reader = await start("operations Reader");
  let s = await open(writer, workspace, "Writer", true);
  let w = s.sessionId;
  s = await createNode(writer, w, "目录甲", null, "category");
  const a = node(s, "目录甲").nodeId;
  s = await createNode(writer, w, "目录乙", null, "category");
  const b = node(s, "目录乙").nodeId;
  s = await createNode(writer, w, "主题", a);
  const id = node(s, "主题").nodeId;
  await absence(path.join(sentinel, "ready"));
  assert.equal(await fs.readFile(path.join(sentinel, "arm"), "utf8"), "nodeCreate:prepared");
  const initialState = await read(stateFile(workspace));
  assert.equal(binding(initialState, id).relativePath, "目录甲/主题/.kg-node.json");
  const sBeforeRename = await invoke(writer, "node_rename", {sessionId: w, nodeId: id, name: "应用改名"});
  assert.equal(node(sBeforeRename, "应用改名").nodeId, id);
  await close(writer);
  s = await open(writer, workspace, "Writer");
  w = s.sessionId;
  assert.equal(node(s, "应用改名")?.nodeId, id);
  assert(!has(s, "MANAGED_EXTERNAL"));
  await createNode(writer, w, "CaseExample");
  const mixed = await current(writer, w);
  const caseId = node(mixed, "CaseExample").nodeId;
  const lower = await invoke(writer, "node_rename", {sessionId: w, nodeId: caseId, name: "caseexample"});
  assert.equal(node(lower, "caseexample")?.nodeId, caseId);
  const renamedState = await read(stateFile(workspace));
  assert.equal(binding(renamedState, caseId).relativePath, "caseexample/.kg-node.json");
  assert.equal(binding(renamedState, id).relativePath, "目录甲/应用改名/.kg-node.json");
  await pass("D1-02-02", {id, before: binding(initialState, id), after: binding(renamedState, id)});

  await fs.rename(path.join(workspace, "目录甲", "应用改名"), path.join(workspace, "目录甲", "外部更名"));
  await settle(writer, w, value => node(value, "外部更名")?.nodeId === id, "外部更名未观察到");
  await fs.rename(path.join(workspace, "目录甲", "外部更名"), path.join(workspace, "目录乙", "外部更名"));
  s = await settle(writer, w, value => node(value, "外部更名")?.parentId === b, "同库移动未观察到");
  assert.equal(node(s, "外部更名").nodeId, id);
  assert(!has(s, "MANAGED_EXTERNAL"));
  const movedState = await read(stateFile(workspace));
  assert.equal(binding(movedState, id).relativePath, "目录乙/外部更名/.kg-node.json");
  await fs.rename(path.join(workspace, "目录甲"), path.join(workspace, "目录乙", "外部更名", "目录甲"));
  const illegal = await settle(writer, w, value => has(value, "INVALID_HIERARCHY"), "非法层级未报告");
  assert.equal(node(illegal, "目录甲").nodeId, a);
  await fs.rename(path.join(workspace, "目录乙", "外部更名", "目录甲"), path.join(workspace, "目录甲"));
  await settle(writer, w, value => node(value, "目录甲")?.relativePath === "目录甲", "目录未返回根层级");
  await pass("D1-02-03", {id, parentId: b, binding: binding(movedState, id), illegal: illegal.issues});

  const relative = "目录乙/外部更名";
  const file = meta(workspace, relative);
  const original = await fs.readFile(file);
  const business = ["content.json", ".kg-resources.json"];
  const hashes = async () => Promise.all(business.map(name => fs.readFile(path.join(workspace, relative, name)).then(sha256)));
  const originalBusiness = await hashes();
  const defects = [];
  for (const [kind, bytes] of [
    ["missing", null],
    ["malformed", Buffer.from("{broken")],
    ["identity", Buffer.from(JSON.stringify({...JSON.parse(original), nodeId: changedId}))],
  ]) {
    if (bytes) await fs.writeFile(file, bytes);
    else await fs.unlink(file);
    s = await settle(writer, w, value => value.issues.some(issue => issue.path.endsWith(".kg-node.json") && issue.path.includes("外部更名")), "损坏文件未报告 " + kind);
    assert(!s.nodes.some(item => item.nodeId === changedId));
    await reject(writer, "node_rename", {sessionId: w, nodeId: id, name: "不可写"}, ["NODE_UNAVAILABLE", "NOT_FOUND_CONFIRMED", "MANAGED_EXTERNAL"]);
    if (bytes) assert.deepEqual(await fs.readFile(file), bytes);
    else await absence(file);
    assert.deepEqual(await hashes(), originalBusiness);
    assert.equal(binding(await read(stateFile(workspace)), id).sha256, sha256(original));
    defects.push({kind, issues: s.issues, businessHashes: originalBusiness});
    await fs.writeFile(file, original);
    await settle(writer, w, value => node(value, "外部更名")?.availability === "available", "原件恢复后未恢复可读");
  }
  const directory = path.join(workspace, relative);
  const acl = fixture("saved-acl.txt");
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const ps = script => execFileSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], {windowsHide: true});
  const aclPrefix = "$ErrorActionPreference='Stop';$p=" + quote(directory) + ";";
  ps(aclPrefix + "$a=Get-Acl -LiteralPath $p;$a.Sddl | Set-Content -LiteralPath " + quote(acl) +
    ";$rights=[System.Security.AccessControl.FileSystemRights]::ListDirectory -bor [System.Security.AccessControl.FileSystemRights]::ReadAttributes;" +
    "$rule=New-Object System.Security.AccessControl.FileSystemAccessRule([System.Security.Principal.WindowsIdentity]::GetCurrent().User,$rights,[System.Security.AccessControl.AccessControlType]::Deny);$a.AddAccessRule($rule);Set-Acl -LiteralPath $p -AclObject $a");
  let inaccessible;
  try {
    inaccessible = await invoke(writer, "scanner_refresh", {sessionId: w});
    assert.equal(node(inaccessible, "外部更名").nodeId, id);
    assert.equal(node(inaccessible, "外部更名").availability, "inaccessible");
    await reject(writer, "node_rename", {sessionId: w, nodeId: id, name: "不可写"}, ["NODE_UNAVAILABLE", "MANAGED_EXTERNAL"]);
  } finally {
    ps(aclPrefix + "$a=Get-Acl -LiteralPath $p;$a.SetSecurityDescriptorSddlForm((Get-Content -LiteralPath " +
      quote(acl) + " -Raw).Trim());Set-Acl -LiteralPath $p -AclObject $a");
  }
  await invoke(writer, "scanner_refresh", {sessionId: w});
  assert.deepEqual(await hashes(), originalBusiness);
  assert.deepEqual(await fs.readFile(file), original);
  await pass("D1-02-04", {defects, inaccessible: inaccessible.issues, temporarilyInaccessible: node(inaccessible, "外部更名")});

  const stable = await steady(workspace);
  let r = await open(reader, workspace, "Reader");
  const rId = r.sessionId;
  assert.equal(node(r, "外部更名").nodeId, id);
  const denied = await reject(reader, "node_create", request(rId, "越权"), "READ_ONLY");
  await close(reader);
  await unchanged("reader-zero-writes.json", workspace, stable);
  r = await open(reader, workspace, "Reader");
  const source = fixture("attachment.txt");
  await fs.writeFile(source, "verified document for operation journal");
  const imported = await invoke(writer, "resource_import", {sessionId: w, nodeId: id, sourcePath: source, resourceType: "attachment"});
  const finalState = await read(stateFile(workspace));
  const empty = await read(journalFile(workspace));
  assert.equal(finalState.pending ?? null, null);
  assert.deepEqual(empty.pending, []);
  assert(finalState.generation > initialState.generation);
  const manifestFile = path.join(workspace, relative, ".kg-resources.json");
  const manifest = await fs.readFile(manifestFile);
  assert.equal(finalState.entries[id + "/.kg-resources.json"].sha256, sha256(manifest));
  await json("managed-state-sample.json", finalState);
  await json("operation-journal-completed-sample.json", empty);
  const newDir = path.join(workspace, "外部自动登记");
  await fs.mkdir(newDir);
  const ws = await settle(writer, w, value => node(value, "外部自动登记")?.availability === "available", "Writer 未自动登记");
  const rs = await settle(reader, r.sessionId, value => node(value, "外部自动登记")?.availability === "available"
    && !has(value, "MANAGED_EXTERNAL"), "Reader 未观察到 Writer 登记");
  assert.equal(node(ws, "外部自动登记").nodeId, node(rs, "外部自动登记").nodeId);
  const readItems = await invoke(reader, "resource_list", {sessionId: r.sessionId, nodeId: id});
  assert(JSON.stringify(readItems).includes(imported.resourceId));
  const writerLock = await lock(writer, w);
  const readerLock = await lock(reader, r.sessionId);
  await writer.page.screenshot({path: path.join(evidenceDir, "writer.png")});
  await reader.page.screenshot({path: path.join(evidenceDir, "reader.png")});
  await exit(writer, true);
  assert.equal((await current(reader, r.sessionId)).role, "Reader");
  await pass("D1-02-07", {writerLock, readerLock, denied, readerObserved: rs.nodes, inventory: "reader-zero-writes.json", forcedTermination: true});

  const reviewer = await start("management integrity");
  s = await open(reviewer, workspace, "Writer");
  w = s.sessionId;
  const stateBytes = await fs.readFile(stateFile(workspace));
  await fs.writeFile(stateFile(workspace), "{damaged-ledger");
  await reject(reviewer, "node_create", request(w, "禁止管理更新"), "MANAGED_EXTERNAL");
  await absence(path.join(workspace, "禁止管理更新"));
  assert.equal(await fs.readFile(stateFile(workspace), "utf8"), "{damaged-ledger");
  await close(reviewer);
  s = await open(reviewer, workspace, "Writer", false, "Restricted");
  assert(has(s, "MANAGED_EXTERNAL"));
  assert.equal(s.nodes.length, 0);
  await close(reviewer);
  await fs.writeFile(stateFile(workspace), stateBytes);
  s = await open(reviewer, workspace, "Writer");
  w = s.sessionId;
  const oldManifest = await fs.readFile(manifestFile);
  await fs.writeFile(manifestFile, JSON.stringify({...JSON.parse(oldManifest), resources: []}));
  const mismatched = await settle(reviewer, w, value => has(value, "MANAGED_EXTERNAL"), "未报告资源指纹变更");
  assert.equal(node(mismatched, "外部更名")?.availability, "metadata_invalid");
  await fs.writeFile(manifestFile, oldManifest);
  await settle(reviewer, w, value => node(value, "外部更名")?.availability === "available", "未恢复预期指纹状态");
  await pass("D1-02-05", {damagedState: true, mismatched: mismatched.issues, writerGeneration: finalState.generation});
  await pass("D1-02-06", {createdId: id, renamedId: node(sBeforeRename, "应用改名").nodeId, imported, journal: empty});

  const beforeQuiet = await until(async () => {
    const before = await invoke(reviewer, "sync_status", {sessionId: w});
    await sleep(700);
    const after = await invoke(reviewer, "sync_status", {sessionId: w});
    return after.rawEvents === before.rawEvents && after;
  }, "文件监控未收敛");
  await sleep(1800);
  const afterQuiet = await invoke(reviewer, "sync_status", {sessionId: w});
  assert.equal(beforeQuiet.rawEvents, afterQuiet.rawEvents, "操作日志形成持续事件循环");
  await close(reviewer);
  const inactive = path.join(workspace, "关闭后不登记");
  await fs.mkdir(inactive);
  const closed = await inventory(workspace);
  await close(reader);
  await sleep(800);
  await absence(path.join(inactive, ".kg-node.json"));
  await unchanged("closed-workspace.json", workspace, closed);
  await exit(reader);
  await exit(reviewer);
  await pass("D1-02-08", {beforeQuiet, afterQuiet, inactive, exactlyOneRegistration: ws.nodes.filter(n => n.title === "外部自动登记").length});
}

async function interrupted(kind, stage, expected, change = null) {
  const workspace = fixture(expected + (change ? "-changed" : ""));
  const barrier = fixture(expected + "-barrier");
  await fs.mkdir(barrier);
  const writer = await start("barrier-" + expected, {KG_D1_02_TEST_OPERATION_BARRIER: barrier});
  const s = await open(writer, workspace, "Writer", true);
  const id = s.sessionId;
  const setup = await createNode(writer, id, "原名");
  const nodeId = node(setup, "原名").nodeId;
  await fs.writeFile(path.join(barrier, "arm"), kind + ":" + stage);
  const inflight = (kind === "nodeCreate"
    ? createNode(writer, id, "未完成")
    : invoke(writer, "node_rename", {sessionId: id, nodeId, name: "已替换"})).catch(() => {});
  const ready = await until(() => read(path.join(barrier, "ready")), "未到达隔离断点");
  assert.equal(ready.stage, stage);
  const journal = await read(journalFile(workspace));
  const state = await read(stateFile(workspace));
  assert.equal(journal.pending[0].operationId, ready.operationId);
  assert.equal(state.pending.operationId, ready.operationId);
  if (stage === "prepared") {
    const beforeReader = await steady(workspace);
    const observer = await start("reader during pending");
    const observation = await open(observer, workspace, "Reader");
    assert(has(observation, "JOURNAL_NOT_STARTED"));
    assert(!node(observation, "未完成"));
    await reject(observer, "node_create", request(observation.sessionId, "不得替代待完成操作"), "READ_ONLY");
    await close(observer);
    await exit(observer);
    await unchanged("pending-reader-zero-writes.json", workspace, beforeReader);
  }
  await exit(writer, true);
  await inflight;
  if (change) await change(workspace, ready);
  const before = await steady(workspace);
  const reopen = await start("reopen-" + expected);
  const recovered = await open(reopen, workspace, "Writer");
  assert(has(recovered, expected), JSON.stringify(recovered.issues));
  const after = await inventory(workspace);
  const dataOnly = entries => entries.filter(entry => !entry.path.startsWith(".kg") && entry.path !== ".");
  assert.deepEqual(dataOnly(after), dataOnly(before));
  const newJournal = await read(journalFile(workspace));
  const newState = await read(stateFile(workspace));
  if (expected === "JOURNAL_UNCERTAIN") {
    assert.deepEqual(newJournal, journal);
    assert.deepEqual(newState, state);
    await reject(reopen, "node_create", request(recovered.sessionId, "不得继续写"), "JOURNAL_UNCERTAIN");
    assert(!recovered.nodes.some(n => n.nodeId === changedId));
  } else {
    assert.deepEqual(newJournal.pending, []);
    assert.equal(newState.pending ?? null, null);
    if (kind === "nodeCreate") await absence(path.join(workspace, "未完成"));
    else assert.equal(node(recovered, "已替换").nodeId, nodeId);
  }
  await close(reopen);
  await exit(reopen);
  await json(expected + ".json", {ready, journal, state, before, after, recovered, newJournal, newState});
}

async function isolated() {
  await interrupted("nodeCreate", "prepared", "JOURNAL_NOT_STARTED");
  await interrupted("nodeRename", "filesApplied", "JOURNAL_COMPLETED");
  await interrupted("nodeRename", "filesApplied", "JOURNAL_UNCERTAIN", async workspace => {
    await changeId(workspace, "已替换");
  });
  await pass("D1-02-09", {diagnostics: ["JOURNAL_NOT_STARTED", "JOURNAL_COMPLETED", "JOURNAL_UNCERTAIN"]});

  const workspace = fixture("incomplete-pending-link");
  const barrier = fixture("incomplete-pending-barrier");
  await fs.mkdir(barrier);
  const writer = await start("incomplete Pending", {KG_D1_02_TEST_OPERATION_BARRIER: barrier});
  const first = await open(writer, workspace, "Writer", true);
  await fs.writeFile(path.join(barrier, "arm"), "nodeCreate:prepared");
  const activeWrite = createNode(writer, first.sessionId, "等待核实").catch(() => {});
  await until(() => read(path.join(barrier, "ready")), "未到达凭据关联断点");
  await exit(writer, true);
  await activeWrite;
  const ledger = await read(stateFile(workspace));
  const log = await read(journalFile(workspace));
  assert(ledger.pending && log.pending.length === 1);
  // Valid JSON and valid hash form, but no longer consistent with the logged write.
  const key = Object.keys(ledger.pending.newFingerprints)[0];
  ledger.pending.newFingerprints[key] = "1".repeat(64);
  await fs.writeFile(stateFile(workspace), JSON.stringify(ledger, null, 2));
  const before = await steady(workspace);
  const reopened = await start("unlinked Pending restart");
  const restricted = await open(reopened, workspace, "Writer", false, "Restricted");
  assert(has(restricted, "JOURNAL_UNCERTAIN"));
  const denied = await reject(reopened, "node_create", request(restricted.sessionId, "禁止创建"), "MANAGED_EXTERNAL");
  await close(reopened);
  await exit(reopened);
  await absence(path.join(workspace, "等待核实"));
  await unchanged("pending-link-unchanged.json", workspace, before);
  await json("pending-link.json", {ledger, log, restricted, denied});
}

await fs.mkdir(evidenceDir, {recursive: true});
try {
  if (mode === "baseline") await offline(true);
  else if (mode === "isolated") await isolated();
  else await normal();
  assert.deepEqual(errors, []);
  await json("desktop-" + mode + ".json", {passed: true, executable, buildHash, testRoot, results, errors});
} catch (error) {
  console.error(error);
  await json("desktop-" + mode + "-failure.json", {
    passed: false, executable, buildHash, testRoot, results, errors,
    failure: {message: error.message ?? String(error), stack: error.stack, cause: error.cause},
  });
  process.exitCode = 1;
} finally {
  for (const child of processes) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
}
