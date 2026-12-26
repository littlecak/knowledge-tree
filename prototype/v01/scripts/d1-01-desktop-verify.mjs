import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const project = fileURLToPath(new URL("../", import.meta.url));
const evidence = path.resolve(process.argv[2] ?? path.join(project, "../../docs/V1.0/阶段一/evidence-d1-01"));
const executable = path.resolve(process.argv[3] ?? path.join(project, "src-tauri/target/debug/knowledge-tree-v01.exe"));
const mode = process.argv[4] ?? "standard";
assert(["standard", "isolated"].includes(mode));
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d1-01-"));
const root = path.join(testRoot, "D1 Fixture Workspace");
const alternate = path.join(testRoot, "D1 Fixture Workspace-independent");
const clone = path.join(testRoot, "D1 Identity Copy");
const results = [];
const processes = [];
const errors = [];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const buildHash = sha256(await fs.readFile(executable));
const json = (name, data) => fs.writeFile(path.join(evidence, name), JSON.stringify(data, null, 2) + "\n");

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

async function open(app, workspace, role, create = false) {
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
  assert.match(info.phase, /^Ready/i);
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

async function rejectedCreation(app, target, code, expectedSession) {
  const request = await reject(app, "workspace_create", {rootPath: target, workspaceName: "禁止新库"}, code);
  if (expectedSession) {
    const after = await current(app, expectedSession.sessionId);
    assert.equal(after.workspace.workspaceId, expectedSession.workspace.workspaceId);
    assert.equal(after.role, expectedSession.role);
    assert.equal(await active(app), expectedSession.sessionId);
  }
  return request;
}

function createTopic(app, sessionId, name) {
  return invoke(app, "node_create", {sessionId, parentId: null, name, nodeKind: "topic"});
}

function watchPending(snapshot, directory) {
  return snapshot.issues.some(issue => issue.code === "REGISTRATION_PENDING" && issue.path.endsWith(directory));
}

async function standard() {
  const barrier = path.join(testRoot, "standard-init-sentinel");
  await fs.mkdir(barrier);
  await fs.writeFile(path.join(barrier, "arm"), "standard build must ignore the test feature");
  const writer = await start("A", {KG_D1_01_TEST_INIT_BARRIER: barrier});
  const a = await open(writer, root, "Writer", true);
  await absence(path.join(barrier, "ready"));
  assert.equal(await fs.readFile(path.join(barrier, "arm"), "utf8"), "standard build must ignore the test feature");
  const aId = a.sessionId;
  await invoke(writer, "node_create", {sessionId: aId, parentId: null, name: "分类", nodeKind: "category"});
  const created = await createTopic(writer, aId, "主题");
  const topic = created.nodes.find(node => node.title === "主题").nodeId;
  const source = path.join(testRoot, "示例附件.txt");
  await fs.writeFile(source, "D1 independent fixture", "utf8");
  await invoke(writer, "resource_import", {sessionId: aId, nodeId: topic, sourcePath: source, resourceType: "attachment"});
  const base = await invoke(writer, "document_load", {sessionId: aId, nodeId: topic});
  const content = {...base.content, document: {type: "doc", content: [{type: "paragraph", content: [{type: "text", text: "Writer 正常正文"}]}]}};
  const saved = await invoke(writer, "document_save", {sessionId: aId, nodeId: topic, loadedFingerprint: base.fingerprint, editRevision: 1, content, base});
  assert.equal(saved.content.document.content[0].content[0].text, "Writer 正常正文");

  const before = await steady(root);
  const reader = await start("B");
  let b = await open(reader, root, "Reader");
  const firstReader = b;
  const writerLock = await lock(writer, aId);
  const readerLock = await lock(reader, b.sessionId);
  assert.notEqual(writerLock.processId, readerLock.processId);
  assert.equal(writerLock.name, readerLock.name);
  assert.equal(writerLock.waitResult, 0);
  assert.equal(readerLock.waitResult, 258);
  assert.equal(readerLock.ownerThreadId, null);
  assert.equal(await element(reader, "create-topic").isDisabled(), true);
  const loaded = await invoke(reader, "document_load", {sessionId: b.sessionId, nodeId: topic});
  assert.equal(loaded.fingerprint.sha256, saved.fingerprint.sha256);
  const denials = [];
  for (const [command, args] of [
    ["node_create", {parentId: null, name: "Reader forbidden", nodeKind: "topic"}],
    ["node_rename", {nodeId: topic, name: "Reader forbidden"}],
    ["document_save", {nodeId: topic, loadedFingerprint: loaded.fingerprint, editRevision: 2, content}],
    ["resource_import", {nodeId: topic, sourcePath: source, resourceType: "attachment"}],
    ["document_conflict_protect", {nodeId: topic, base: loaded, local: {content, editRevision: 2, markdown: null, markdownValid: true}}],
    ["document_conflict_resolve", {nodeId: topic, conflictId: "9ec05205-b20d-4904-b0bc-37b0789c84cc", generation: 1, choice: "external"}],
    ["index_refresh", {}],
  ]) {
    denials.push(await reject(reader, command, {sessionId: b.sessionId, ...args}, "READ_ONLY"));
  }
  assert.equal((await invoke(reader, "index_status", {sessionId: b.sessionId})).readOnly, true);
  await invoke(reader, "scanner_refresh", {sessionId: b.sessionId});
  await writer.page.screenshot({path: path.join(evidence, "d1-01-writer.png")});
  await reader.page.screenshot({path: path.join(evidence, "d1-01-reader.png")});
  await unchanged("d1-01-01-reader-inventory.json", root, before);
  await pass("D1-01-01", {writerLock, readerLock, denials, initialReaderSession: b.sessionId, filesAndDirectories: before.length, standardIgnoredTestBarrier: true});

  const nested = path.join(root, ".kg", "drafts", "测试子知识库");
  const regression = await rejectedCreation(reader, nested, "WORKSPACE_NESTED", b);
  await absence(nested);
  await unchanged("d1-01-02-nested-inventory.json", root, before);
  await pass("D1-01-02", {regression, stillReader: await current(reader, b.sessionId), filesAndDirectories: before.length});

  const blockedNodes = [];
  for (const name of ["分类", "主题"]) {
    const target = path.join(root, name, "禁止子库");
    blockedNodes.push(await rejectedCreation(reader, target, "WORKSPACE_NESTED", b));
    await absence(target);
  }
  blockedNodes.push(await rejectedCreation(writer, path.join(root, "禁止直属子库"), "WORKSPACE_NESTED", a));
  await close(reader);
  blockedNodes.push(await rejectedCreation(reader, path.join(root, "分类", "无活动库的子库"), "WORKSPACE_NESTED", null));
  assert.equal(await active(reader), null);
  b = await open(reader, root, "Reader");
  await unchanged("d1-01-03-node-inventory.json", root, before);
  await pass("D1-01-03", {blockedNodes, oldReaderSession: firstReader.sessionId, activeReaderSession: b.sessionId});

  const aliases = [];
  const expectedParent = await fs.realpath(path.join(root, ".kg", "drafts"));
  const pathCases = [
    {name: "case-folded", parent: path.join(root.toUpperCase(), ".KG", "DRAFTS"), code: "WORKSPACE_NESTED"},
    {name: "verbatim", parent: path.toNamespacedPath(path.join(root, ".kg", "drafts")), code: "WORKSPACE_NESTED"},
    {name: "dot", parent: root + "\\.\\.kg\\drafts", code: "WORKSPACE_NESTED"},
    {name: "dot-dot", parent: root + "\\分类\\..\\.kg\\drafts", code: "WORKSPACE_NESTED"},
  ];
  const junction = path.join(testRoot, "Alias Junction");
  await fs.symlink(root, junction, "junction");
  assert.equal((await fs.lstat(junction)).isSymbolicLink(), true);
  const linkedErrors = "REPARSE_PATH";
  pathCases.push({name: "junction", parent: path.join(junction, ".kg", "drafts"), code: linkedErrors});
  const symlink = path.join(testRoot, "Alias Symbolic Link");
  try {
    await fs.symlink(root, symlink, "dir");
    assert.equal((await fs.lstat(symlink)).isSymbolicLink(), true);
    pathCases.push({name: "symbolic-link", parent: path.join(symlink, ".kg", "drafts"), code: linkedErrors});
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS"].includes(error.code)) throw error;
    aliases.push({name: "symbolic-link", status: "unverified", reason: error.code});
  }
  for (const item of pathCases) {
    const actualParent = await fs.realpath(item.parent);
    assert.equal(actualParent.toLowerCase(), expectedParent.toLowerCase());
    const target = item.parent + "\\D1 Alias Target " + item.name;
    const rejected = await rejectedCreation(reader, target, item.code, b);
    await absence(path.join(expectedParent, "D1 Alias Target " + item.name));
    aliases.push({name: item.name, status: "passed", actualParent, rejected});
  }
  const invalid = [];
  invalid.push(await rejectedCreation(reader, path.join(testRoot, "缺失父目录", "禁止新库"), "NOT_FOUND_CONFIRMED", b));
  invalid.push(await rejectedCreation(reader, path.join(testRoot, "NUL"), ["NAME_RESERVED", "VALIDATION_FAILED"], b));
  const bad = path.join(testRoot, "损坏的独立库");
  await fs.mkdir(bad);
  await fs.writeFile(path.join(bad, "workspace.json"), "invalid workspace", "utf8");
  const existingFolder = path.join(testRoot, "Existing outside directory");
  await fs.mkdir(existingFolder);
  const fileParent = path.join(testRoot, "file-parent.txt");
  await fs.writeFile(fileParent, "not a directory");
  invalid.push(await rejectedCreation(reader, existingFolder, "NAME_EXISTS", b));
  invalid.push(await rejectedCreation(reader, path.join(fileParent, "拒绝创建"), "VALIDATION_FAILED", b));
  invalid.push(await rejectedCreation(reader, "relative" + path.sep + "拒绝创建", "VALIDATION_FAILED", b));
  const detachedNode = path.join(testRoot, "Detached node marker");
  await fs.mkdir(detachedNode);
  await fs.copyFile(path.join(root, "分类", ".kg-node.json"), path.join(detachedNode, ".kg-node.json"));
  invalid.push(await rejectedCreation(reader, path.join(detachedNode, "拒绝创建"), "WORKSPACE_NESTED", b));
  const outside = path.join(testRoot, "Unrelated independent directory");
  await fs.mkdir(outside);
  const outsideJunction = path.join(testRoot, "Unrelated junction");
  await fs.symlink(outside, outsideJunction, "junction");
  invalid.push(await rejectedCreation(reader, path.join(outsideJunction, "拒绝创建"), "REPARSE_PATH", b));
  await absence(path.join(outside, "拒绝创建"));
  invalid.push(await rejectedCreation(reader, path.join(bad, "拒绝创建"), "WORKSPACE_NESTED", b));
  const badBefore = await inventory(bad);
  const restricted = await reject(reader, "workspace_open", {rootPath: bad}, "FORMAT_INVALID");
  assert.equal(restricted.details?.phase, "Restricted");
  invalid.push(restricted);
  await unchanged("d1-01-05-invalid-open-inventory.json", bad, badBefore);
  assert.equal((await current(reader, b.sessionId)).role, "Reader");
  await unchanged("d1-01-05-alias-inventory.json", root, before);
  await pass("D1-01-05", {aliases, invalid, filesAndDirectories: before.length});

  const newWorkspace = await open(reader, alternate, "Writer", true);
  assert.notEqual(newWorkspace.workspace.workspaceId, a.workspace.workspaceId);
  assert.match(newWorkspace.workspace.workspaceId, /^[0-9a-f-]{36}$/i);
  const newLock = await lock(reader, newWorkspace.sessionId);
  assert.notEqual(newLock.name, readerLock.name);
  assert(newLock.ownerThreadId);
  const expired = await reject(reader, "node_create", {sessionId: b.sessionId, parentId: null, name: "Expired request", nodeKind: "topic"}, "SESSION_EXPIRED");
  await unchanged("d1-01-04-original-inventory.json", root, before);
  await pass("D1-01-04", {newWorkspace: newWorkspace.workspace.workspaceId, newLock, expired, aliasLikeIndependentSibling: alternate});

  await close(reader);
  b = await open(reader, root, "Reader");
  const externalFolder = path.join(root, "外部合法新目录");
  await fs.mkdir(externalFolder);
  const observed = await until(async () => {
    const w = (await current(writer, aId)).nodes.find(node => node.title === "外部合法新目录");
    const r = (await current(reader, b.sessionId)).nodes.find(node => node.title === "外部合法新目录");
    return w && r && w.nodeId === r.nodeId && w;
  }, "Writer 登记后 Reader 未观察到");
  await invoke(writer, "node_rename", {sessionId: aId, nodeId: observed.nodeId, name: "Writer 提交的改名"});
  await until(async () => (await current(reader, b.sessionId)).nodes.some(node => node.nodeId === observed.nodeId && node.title === "Writer 提交的改名"), "Reader 未观察到 Writer 合法改名");
  await steady(root);
  await fs.cp(root, clone, {recursive: true});
  const pending = path.join(clone, "Reader 待登记");
  await fs.mkdir(pending);
  await close(reader);
  const cloneBefore = await inventory(clone);
  const copied = await open(reader, clone, "Reader");
  assert.equal(copied.workspace.workspaceId, a.workspace.workspaceId);
  assert.equal((await lock(reader, copied.sessionId)).name, writerLock.name);
  assert(watchPending(copied, "Reader 待登记"));
  assert(watchPending(await invoke(reader, "scanner_refresh", {sessionId: copied.sessionId}), "Reader 待登记"));
  await absence(path.join(pending, ".kg-node.json"));
  await unchanged("d1-01-07-reader-copy-inventory.json", clone, cloneBefore);
  await close(reader);
  b = await open(reader, root, "Reader");

  const switched = await open(writer, alternate, "Writer");
  const oldWrite = await reject(writer, "node_create", {sessionId: aId, parentId: null, name: "Old request", nodeKind: "topic"}, "SESSION_EXPIRED");
  const ghost = path.join(root, "旧监控停用后新目录");
  await fs.mkdir(ghost);
  await until(async () => watchPending(await current(reader, b.sessionId), "旧监控停用后新目录"), "Reader 未收到切换后的父库变化");
  const ghostBefore = await inventory(root);
  await sleep(730);
  await absence(path.join(ghost, ".kg-node.json"));
  await unchanged("d1-01-07-no-stale-monitor-write.json", root, ghostBefore);
  await pass("D1-01-07", {observedNode: observed.nodeId, sharedCopyWorkspace: copied.workspace.workspaceId,
    operation: "Writer 自动登记及合法改名，Reader 观察。旧后台停用后 Reader 仅报告待登记",
    oldWrite, formerReaderStillReader: (await current(reader, b.sessionId)).role});

  await close(reader);
  b = await open(reader, alternate, "Reader");
  const normalWriterLock = await lock(writer, switched.sessionId);
  await exit(writer);
  assert.equal((await current(reader, b.sessionId)).role, "Reader");
  const reopenNeeded = await reject(reader, "workspace_open", {rootPath: alternate}, "REOPEN_REQUIRED");
  await close(reader);
  const promoted = await open(reader, alternate, "Writer");
  assert.equal(promoted.workspace.workspaceId, newWorkspace.workspace.workspaceId);
  const promotedLock = await lock(reader, promoted.sessionId);

  const observer = await start("C");
  const c = await open(observer, alternate, "Reader");
  const observerLock = await lock(observer, c.sessionId);
  await exit(reader, true);
  assert.equal((await current(observer, c.sessionId)).role, "Reader");
  await close(observer);
  const recovered = await open(observer, alternate, "Writer");
  const recoveredLock = await lock(observer, recovered.sessionId);
  assert.equal(recoveredLock.name, normalWriterLock.name);
  assert.equal(recovered.role, "Writer");
  const finalInventory = await steady(alternate);
  await exit(observer);
  await unchanged("d1-01-06-exit-inventory.json", alternate, finalInventory);
  await pass("D1-01-06-standard", {normalWriterLock, promotedLock, observerLock, recoveredLock,
    reopenNeeded, abnormalTermination: {exitCode: reader.child.exitCode, signalCode: reader.child.signalCode}, switchingOldSession: oldWrite,
    normalExit: [writer.child.exitCode, observer.child.exitCode]});
}

async function waitAtBarrier(barrier, app, target, create = false) {
  const readyPath = path.join(barrier, "ready");
  await fs.rm(readyPath, {force: true});
  await fs.writeFile(path.join(barrier, "arm"), "D1 scan test");
  const promise = invoke(app, create ? "workspace_create" : "workspace_open", {
    rootPath: target, ...(create ? {workspaceName: "初始化测试库"} : {}),
  }).then(value => ({value}), error => ({error}));
  const ready = await until(async () => JSON.parse(await fs.readFile(readyPath, "utf8")), "未到达扫描屏障");
  assert.equal(ready.phase, "Scanning");
  assert.match(ready.sessionId, /^[0-9a-f-]{36}$/i);
  return {ready, promise};
}

async function isolated() {
  const barrier = path.join(testRoot, "isolated-init-barrier");
  await fs.mkdir(barrier);
  const first = await start("Isolated A", {KG_D1_01_TEST_INIT_BARRIER: barrier});
  const original = await open(first, root, "Writer", true);
  const staging = await start("Isolated B");
  const existing = await open(staging, alternate, "Writer", true);
  await close(staging);
  const existingBefore = await steady(alternate);
  const originalBefore = await steady(root);
  const openAttempt = await waitAtBarrier(barrier, first, alternate);
  const blocked = [];
  for (const sessionId of [original.sessionId, openAttempt.ready.sessionId]) {
    blocked.push(await reject(first, "node_create", {sessionId, parentId: null, name: "扫描阶段写请求", nodeKind: "topic"}, "PHASE_BLOCKED"));
    blocked.push(await reject(first, "index_refresh", {sessionId}, "PHASE_BLOCKED"));
  }
  const observer = await open(staging, alternate, "Reader");
  const observedLock = await lock(staging, observer.sessionId);
  assert.equal(observedLock.waitResult, 258);
  await unchanged("d1-01-06-scan-target-inventory.json", alternate, existingBefore);
  await unchanged("d1-01-06-scan-original-inventory.json", root, originalBefore);
  await fs.writeFile(path.join(barrier, "release"), "ok");
  const completed = (await openAttempt.promise).value;
  assert.equal(completed.sessionId, openAttempt.ready.sessionId);
  assert.equal(completed.workspace.workspaceId, existing.workspace.workspaceId);
  assert.equal(completed.role, "Writer");
  await reject(first, "node_create", {sessionId: original.sessionId, parentId: null, name: "过期", nodeKind: "topic"}, "SESSION_EXPIRED");

  const failedTarget = path.join(testRoot, "初始化失败库");
  const failAttempt = await waitAtBarrier(barrier, first, failedTarget, true);
  const failedBlocked = await reject(first, "index_refresh", {sessionId: failAttempt.ready.sessionId}, "PHASE_BLOCKED");
  await fs.writeFile(path.join(barrier, "release"), "fail");
  const failed = (await failAttempt.promise).error;
  assert.equal(failed.code, "D1_TEST_INIT_FAILED");
  const retained = await current(first, completed.sessionId);
  assert.equal(retained.role, "Writer");
  assert.equal(retained.workspace.workspaceId, existing.workspace.workspaceId);
  await reject(first, "node_create", {sessionId: failAttempt.ready.sessionId, parentId: null, name: "失败会话", nodeKind: "topic"}, "SESSION_EXPIRED");
  const external = path.join(alternate, "失败后原监控仍有效");
  await fs.mkdir(external);
  await until(async () => (await current(first, completed.sessionId)).nodes.some(node => node.title === "失败后原监控仍有效"), "失败后原会话监控没有继续");
  await absence(path.join(failedTarget, ".kg", "index.sqlite"));
  await absence(path.join(failedTarget, ".kg", "logs", "managed-state.json"));
  const failedTargetBefore = await inventory(failedTarget);
  const inactive = path.join(failedTarget, "拟初始化失败库不登记");
  await fs.mkdir(inactive);
  await sleep(730);
  await absence(path.join(inactive, ".kg-node.json"));
  await close(staging);
  const recovered = await open(staging, failedTarget, "Writer");
  assert.notEqual(recovered.workspace.workspaceId, existing.workspace.workspaceId);
  assert((await lock(staging, recovered.sessionId)).ownerThreadId);
  assert(recovered.nodes.some(node => node.title === "拟初始化失败库不登记"));
  await json("d1-01-06-init-failure-files.json", {beforeReopen: failedTargetBefore, afterReopen: await inventory(failedTarget)});

  // Direct IPC established a new backend session without updating this test window's form.
  await invoke(first, "workspace_close", {sessionId: completed.sessionId});
  await first.page.reload();
  await element(first, "open-workspace").waitFor();
  await exit(first);
  await exit(staging);
  await pass("D1-01-06-isolated", {openBarrier: openAttempt.ready, blocked, observedLock,
    successfulSession: completed.sessionId, failedBarrier: failAttempt.ready,
    failedBlocked, failed, retainedSession: retained.sessionId, recoveredSession: recovered.sessionId});
}

await fs.mkdir(evidence, {recursive: true});
try {
  if (mode === "isolated") await isolated();
  else await standard();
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
