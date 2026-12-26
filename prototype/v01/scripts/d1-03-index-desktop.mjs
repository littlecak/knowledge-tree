import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const project = fileURLToPath(new URL("../", import.meta.url));
const evidence = path.resolve(process.argv[2] ?? path.join(project, "../../docs/V1.0/阶段一/evidence-d1-03"));
const executable = path.resolve(process.argv[3] ?? path.join(project, "src-tauri/target/debug/knowledge-tree-v01.exe"));
const python = process.argv[4] ?? "python";
const indexVersion = Number(process.argv[5] ?? 1);
assert([1, 2].includes(indexVersion), "预期索引版本必须为 1 或 2");
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d1-03-index-"));
const workspace = path.join(temporary, "知识索引 # 100% + ABI");
const databasePath = root => path.join(root, ".kg", "index.sqlite");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const applicationId = Buffer.from("KGT1").readInt32BE();
const processes = [];
const errors = [];
const results = {};
const buildSha256 = sha256(await fs.readFile(executable));

async function writeJson(file, data) {
  await fs.writeFile(path.join(evidence, file), JSON.stringify(data, null, 2) + "\n");
}

async function record(name, result) {
  results[name] = result;
  await writeJson("sqlite-desktop-" + name + ".json", result);
  console.log("PASS", name);
}

async function inventory(root) {
  const entries = [];
  async function visit(relative) {
    const full = path.join(root, relative);
    const stat = await fs.lstat(full, {bigint: true});
    const item = {path: relative, size: String(stat.size), mtimeNs: String(stat.mtimeNs)};
    if (stat.isDirectory()) {
      entries.push({kind: "directory", ...item});
      for (const name of (await fs.readdir(full)).sort()) {
        await visit(path.posix.join(relative, name));
      }
    } else {
      assert(stat.isFile());
      entries.push({kind: "file", ...item, sha256: sha256(await fs.readFile(full))});
    }
  }
  await visit(".");
  return entries;
}

function header(db) {
  return {
    applicationId: db.prepare("PRAGMA application_id").get().application_id,
    userVersion: db.prepare("PRAGMA user_version").get().user_version,
    journalMode: db.prepare("PRAGMA journal_mode").get().journal_mode,
  };
}

function verifyStageOneLayout(root) {
  const db = new DatabaseSync(databasePath(root), {readOnly: true});
  try {
    const tables = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const appTables = tables.filter(table => !table.name.startsWith("search_fts_"));
    assert.deepEqual(appTables.map(table => table.name),
      ["node_tags", "nodes_index", "recent_items", "resources_index", "search_fts", "tags"]);
    const virtual = appTables.find(table => table.name === "search_fts");
    assert.match(virtual.sql, /USING fts5/);
    assert.match(virtual.sql, /tokenize='unicode61'/);
    const shadow = tables.filter(table => table.name.startsWith("search_fts_")).map(table => table.name);
    assert.deepEqual(shadow, ["search_fts_config", "search_fts_content", "search_fts_data", "search_fts_docsize", "search_fts_idx"]);
    const rowCounts = Object.fromEntries(["tags", "node_tags", "search_fts", "recent_items"].map(table =>
      [table, db.prepare("SELECT count(*) AS count FROM " + table).get().count]));
    assert.deepEqual(rowCounts, {tags: 0, node_tags: 0, search_fts: 0, recent_items: 0});
    const nodeTagsForeignKeys = db.prepare("PRAGMA foreign_key_list(node_tags)").all();
    assert.deepEqual(nodeTagsForeignKeys.map(row => row.table).sort(), ["nodes_index", "tags"]);
    assert(nodeTagsForeignKeys.every(row => row.on_delete === "CASCADE"));
    const recentForeignKey = db.prepare("PRAGMA foreign_key_list(recent_items)").get();
    assert.equal(recentForeignKey.table, "nodes_index");
    assert.equal(recentForeignKey.on_delete, "CASCADE");
    const resourcePrimaryKey = db.prepare("PRAGMA table_info(resources_index)").all()
      .filter(column => column.pk > 0).map(column => [column.name, column.pk]);
    assert.deepEqual(resourcePrimaryKey, [["node_id", 1], ["resource_id", 2]]);
    assert.equal(db.prepare("SELECT count(*) AS count FROM pragma_foreign_key_check").get().count, 0);
    return {tables, rowCounts, nodeTagsForeignKeys, recentForeignKey, resourcePrimaryKey, foreignKeyErrors: 0};
  } finally {
    db.close();
  }
}

function editFixtureIndex(root, sql) {
  const db = new DatabaseSync(databasePath(root));
  try {
    if (sql) db.exec(sql);
    return header(db);
  } finally {
    db.close();
  }
}

async function until(callback, message, timeout = 18000) {
  const deadline = performance.now() + timeout;
  let lastError;
  do {
    try {
      const value = await callback();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(60);
  } while (performance.now() < deadline);
  throw new Error(message, {cause: lastError});
}

async function steady(root) {
  return until(async () => {
    const before = await inventory(root);
    await delay(500);
    const after = await inventory(root);
    return JSON.stringify(before) === JSON.stringify(after) && after;
  }, "测试资料未稳定");
}

async function listenPort() {
  const endpoint = net.createServer();
  await new Promise((resolve, reject) => endpoint.listen(0, "127.0.0.1", resolve).on("error", reject));
  const port = endpoint.address().port;
  await new Promise(resolve => endpoint.close(resolve));
  return port;
}

async function app(name) {
  const port = await listenPort();
  const cache = await fs.mkdtemp(path.join(temporary, "webview-"));
  const child = spawn(executable, [], {cwd: path.dirname(executable), windowsHide: true, stdio: "ignore", env: {
    ...process.env,
    KG_V05_FIXTURES: "",
    KG_V05_TEST_INTERVAL_MS: "",
    KG_V06_TEST_REPLACE_BARRIER: "",
    KG_V06_TEST_SAVE_RESPONSE_MS: "",
    KG_D1_01_TEST_INIT_BARRIER: "",
    KG_D1_02_TEST_OPERATION_BARRIER: "",
    KG_LOCAL_CONFIG_DIR: path.join(temporary, "local-config"),
    WEBVIEW2_USER_DATA_FOLDER: cache,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
  }});
  processes.push(child);
  child.on("error", error => errors.push({app: name, error: error.message}));
  const address = "http://127.0.0.1:" + port;
  await until(async () => {
    const response = await fetch(address + "/json/list", {signal: AbortSignal.timeout(1200)});
    return (await response.json()).some(target => target.type === "page");
  }, "WebView2 调试页未就绪 " + name, 24000);
  const browser = await chromium.connectOverCDP(address);
  const page = browser.contexts()[0].pages()[0];
  page.on("pageerror", error => errors.push({app: name, error: error.message}));
  page.setDefaultTimeout(15000);
  await page.getByTestId("open-workspace").waitFor();
  return {name, child, browser, page, pid: child.pid, port};
}

async function invoke(app, command, args = {}) {
  const response = await app.page.evaluate(async ({command, args}) => {
    try {
      return {result: await window.__TAURI_INTERNALS__.invoke(command, args)};
    } catch (error) {
      return {error};
    }
  }, {command, args});
  if ("error" in response) throw response.error;
  return response.result;
}

async function reject(app, command, args, code) {
  try {
    await invoke(app, command, args);
  } catch (error) {
    assert.equal(error.code, code, command + " " + JSON.stringify(error));
    return error;
  }
  assert.fail(command + " 意外成功");
}

async function open(app, root, role, create = false) {
  const page = app.page;
  await page.getByTestId("root-path").fill(root);
  if (create) await page.getByTestId("workspace-name").fill("D1-03 索引临时库");
  await page.getByTestId(create ? "create-workspace" : "open-workspace").click();
  const id = await until(async () => {
    const info = page.getByTestId("workspace-info");
    return await info.count() === 1 && await info.getAttribute("data-session-id");
  }, app.name + " 打开知识库失败");
  const session = await invoke(app, "sync_current", {sessionId: id});
  assert.equal(session.role, role);
  assert.equal(session.phase, "Ready");
  return session;
}

async function close(app) {
  await app.page.getByTestId("close-workspace").click();
  await app.page.getByTestId("workspace-info").waitFor({state: "detached"});
}

async function exit(app) {
  await invoke(app, "plugin:window|close", {label: "main"}).catch(() => {});
  await until(() => app.child.exitCode !== null || app.child.signalCode !== null, app.name + " 未正常退出");
  assert.equal(app.child.exitCode, 0);
}

async function loadedModule(app) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "foreach ($module in [Diagnostics.Process]::GetProcessById(" + app.pid + ").Modules) { " +
      "if ($module.ModuleName -ieq 'winsqlite3.dll') { " +
      "[Console]::WriteLine($module.FileName); [Console]::WriteLine($module.FileVersionInfo.FileVersion) } }",
  ].join(";");
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], {encoding: "utf8", windowsHide: true, timeout: 10000}).trim();
  const [modulePath, fileVersion] = output.split(/\r?\n/);
  assert.equal(path.normalize(modulePath).toLowerCase(),
    path.join(process.env.SystemRoot, "System32", "winsqlite3.dll").toLowerCase());
  return {path: modulePath, fileVersion, sha256: sha256(await fs.readFile(modulePath))};
}

async function duplicate(label) {
  const replica = path.join(temporary, label);
  await fs.cp(workspace, replica, {recursive: true});
  return replica;
}

async function observe(reader, root, verify) {
  const before = await steady(root);
  const readSession = await open(reader, root, "Reader");
  const readerId = readSession.sessionId;
  let check;
  try {
    check = await verify(readerId);
    const refreshError = await reject(reader, "index_refresh", {sessionId: readerId}, "READ_ONLY");
    const scanned = await invoke(reader, "scanner_refresh", {sessionId: readerId});
    assert.equal(scanned.role, "Reader");
    assert(scanned.nodes.some(node => node.title === "索引主题"));
    check.refreshError = refreshError;
    check.authoritativeNodesReadable = true;
  } finally {
    await close(reader);
  }
  const after = await inventory(root);
  assert.deepEqual(after, before);
  return {root, readSession: readerId, role: readSession.role, check, before, after};
}

function status(app, sessionId) {
  return invoke(app, "index_status", {sessionId});
}

function healthy(index) {
  assert.equal(index.nodeCount, 1);
  assert.equal(index.resourceCount, 1);
  assert.equal(index.readOnly, true);
  assert.equal(index.queryOnly, true);
  assert.equal(index.busyTimeoutMs, 1000);
  return index;
}

async function main() {
  const writer = await app("Writer");
  const reader = await app("Reader");
  assert.notEqual(writer.pid, reader.pid);
  const session = await open(writer, workspace, "Writer", true);
  const writerId = session.sessionId;
  const nodes = await invoke(writer, "node_create", {
    sessionId: writerId, parentId: null, name: "索引主题", nodeKind: "topic",
  });
  const nodeId = nodes.nodes.find(node => node.title === "索引主题").nodeId;
  const source = path.join(temporary, "独立测试附件.txt");
  await fs.writeFile(source, "D1-03 SQLite index fixture");
  const resource = await invoke(writer, "resource_import", {
    sessionId: writerId, nodeId, sourcePath: source, resourceType: "attachment",
  });
  await invoke(writer, "index_refresh", {sessionId: writerId});
  const writerLock = (await invoke(writer, "sync_status", {sessionId: writerId})).lock;
  assert.equal(writerLock.processId, writer.pid);
  assert.equal(writerLock.waitResult, 0);
  const currentHeader = editFixtureIndex(workspace);
  assert.deepEqual(currentHeader, {applicationId, userVersion: indexVersion, journalMode: "delete"});
  if (indexVersion === 2) await record("stage-one-schema", verifyStageOneLayout(workspace));

  const ordinary = await observe(reader, workspace, async readerId => {
    const index = healthy(await status(reader, readerId));
    const readerLock = (await invoke(reader, "sync_status", {sessionId: readerId})).lock;
    assert.equal(readerLock.processId, reader.pid);
    assert.equal(readerLock.waitResult, 258);
    assert.equal(readerLock.name, writerLock.name);
    const databaseModules = {writer: await loadedModule(writer), reader: await loadedModule(reader)};
    assert.equal(databaseModules.writer.sha256, databaseModules.reader.sha256);
    await writer.page.screenshot({path: path.join(evidence, "sqlite-desktop-writer.png")});
    await reader.page.screenshot({path: path.join(evidence, "sqlite-desktop-reader.png")});
    return {index, writerLock, readerLock, databaseModules, currentHeader, nodeId, resourceId: resource.resourceId};
  });
  await record("healthy", ordinary);

  const anomalyFixtures = [
    ["missing", async root => fs.unlink(databasePath(root))],
    ["corrupt", async root => fs.writeFile(databasePath(root), "独立测试损坏索引")],
    ["future-version", async root => editFixtureIndex(root, "PRAGMA user_version=99")],
    ["foreign-application", async root => editFixtureIndex(root, "PRAGMA application_id=506097522")],
    ["foreign-schema", async root => editFixtureIndex(root, "PRAGMA user_version=0; PRAGMA application_id=0; CREATE TABLE unrelated(id)")],
    ["wal-guard", async root => {
      const dbHeader = editFixtureIndex(root, "PRAGMA journal_mode=WAL");
      assert.equal(dbHeader.journalMode, "wal");
    }],
  ];
  if (indexVersion === 2) {
    anomalyFixtures.push(["unknown-shadow", async root => editFixtureIndex(root, "CREATE TABLE search_fts_extra(value)")]);
  }
  for (const [name, prepare] of anomalyFixtures) {
    const root = await duplicate(name);
    const mutation = await prepare(root);
    const result = await observe(reader, root, async readerId => {
      const error = await reject(reader, "index_status", {sessionId: readerId}, "INDEX_UNAVAILABLE");
      const document = await invoke(reader, "document_load", {sessionId: readerId, nodeId});
      assert(document.content);
      return {error, authoritativeDocumentReadable: true};
    });
    await record(name, {fixtureMutation: mutation ?? null, ...result});
  }

  const journalCase = await duplicate("hot-journal");
  const journalDb = databasePath(journalCase);
  await fs.unlink(journalDb);
  execFileSync(python, [path.join(project, "scripts", "d1-03-sqlite-runtime.py"), "--crash-fixture", journalDb],
    {windowsHide: true, timeout: 30000});
  const journalHeader = (await fs.readFile(journalDb + "-journal")).subarray(0, 8).toString("hex");
  assert.equal(journalHeader, "d9d505f920a163d7");
  const hot = await observe(reader, journalCase, async readerId => {
    const error = await reject(reader, "index_status", {sessionId: readerId}, "INDEX_UNAVAILABLE");
    assert.equal(error.details.sqliteExtendedCode, 776);
    return {error, journalHeader};
  });
  await record("hot-journal", hot);

  const competing = new DatabaseSync(databasePath(workspace));
  let exclusive;
  try {
    competing.exec("BEGIN IMMEDIATE; DELETE FROM resources_index;");
    const immediateSession = await open(reader, workspace, "Reader");
    const visible = healthy(await status(reader, immediateSession.sessionId));
    await close(reader);
    competing.exec("ROLLBACK; BEGIN EXCLUSIVE");
    exclusive = await observe(reader, workspace, async readerId => {
      const start = performance.now();
      const error = await reject(reader, "index_status", {sessionId: readerId}, "INDEX_BUSY");
      const elapsedMs = Math.round(performance.now() - start);
      assert(elapsedMs >= 850 && elapsedMs <= 5000, elapsedMs);
      assert.equal(error.retryable, true);
      return {error, elapsedMs, immediateUncommittedNotVisible: visible};
    });
    competing.exec("ROLLBACK");
    const after = await open(reader, workspace, "Reader");
    exclusive.restoredAfterRelease = healthy(await status(reader, after.sessionId));
    await close(reader);
  } finally {
    competing.close();
  }
  await record("lock-competition", exclusive);

  const incompatibleWriterHeader = editFixtureIndex(workspace, "PRAGMA user_version=99");
  const badBefore = await steady(workspace);
  const writerRejected = await reject(writer, "index_refresh", {sessionId: writerId}, "INDEX_UNAVAILABLE");
  const badAfter = await inventory(workspace);
  assert.deepEqual(badAfter, badBefore);
  await record("incompatible-writer", {incompatibleWriterHeader, writerRejected, before: badBefore, after: badAfter});

  const oldVersions = [{name: "legacy-stamping", id: 0, version: 0}];
  if (indexVersion === 2) oldVersions.push({name: "legacy-d1-03-extension", id: applicationId, version: 1});
  for (const old of oldVersions) {
    // Reconstruct the exact two-table fixture produced by the old executable.
    const removeStageOne = indexVersion === 2
      ? "DROP TABLE search_fts; DROP TABLE node_tags; DROP TABLE tags; DROP TABLE recent_items;"
      : "";
    const legacyHeader = editFixtureIndex(workspace,
      removeStageOne + "PRAGMA user_version=" + old.version + "; PRAGMA application_id=" + old.id);
    assert.deepEqual(legacyHeader, {applicationId: old.id, userVersion: old.version, journalMode: "delete"});
    const legacy = await observe(reader, workspace, async readerId => ({index: healthy(await status(reader, readerId))}));
    assert.deepEqual(editFixtureIndex(workspace), legacyHeader);
    await invoke(writer, "index_refresh", {sessionId: writerId});
    assert.deepEqual(editFixtureIndex(workspace), currentHeader);
    const migrated = await open(reader, workspace, "Reader");
    const migratedIndex = healthy(await status(reader, migrated.sessionId));
    await close(reader);
    const schema = indexVersion === 2 ? verifyStageOneLayout(workspace) : null;
    await record(old.name, {legacyHeader, readerZeroWrite: legacy, stampedHeader: currentHeader, migratedIndex, schema});
  }

  await close(writer);
  await exit(reader);
  await exit(writer);
  assert.deepEqual(errors, []);
  return {writerPid: writer.pid, readerPid: reader.pid, writerPort: writer.port, readerPort: reader.port};
}

await fs.mkdir(evidence, {recursive: true});
try {
  const processDetails = await main();
  await writeJson("sqlite-desktop.json", {
    passed: true, executable, buildSha256, temporary, indexVersion, processDetails, tests: Object.keys(results), errors,
  });
} catch (error) {
  console.error(error);
  await writeJson("sqlite-desktop-failure.json", {
    passed: false, executable, buildSha256, temporary, tests: Object.keys(results), errors,
    failure: {message: error.message, stack: error.stack, cause: error.cause, details: error.details},
  });
  process.exitCode = 1;
} finally {
  for (const child of processes) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 250).unref();
}
