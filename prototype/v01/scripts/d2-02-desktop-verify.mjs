import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

const [output, binary] = process.argv.slice(2);
assert(output && binary, "Usage: node scripts/d2-02-desktop-verify.mjs <evidenceDir> <executablePath>");

const evidence = path.resolve(output);
const executable = path.resolve(binary);
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d2-02-"));
const configDir = path.join(temporary, "app-local-config");
const children = [];
const results = [];
const errors = [];
const consoleNotices = [];

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const buildSha256 = sha(await fs.readFile(executable));
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + "\n");
const record = (name, value) => writeJson(path.join(evidence, name), value);
const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));
const rgb = hex => "rgb(" + [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(", ") + ")";

async function until(check, message, limit = 25000) {
  const deadline = performance.now() + limit;
  let cause;
  while (performance.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      cause = error;
    }
    await sleep(65);
  }
  throw new Error(message, { cause });
}

async function inventory(root) {
  const list = [];
  async function visit(relative) {
    const target = path.join(root, relative);
    const stat = await fs.lstat(target, { bigint: true });
    const entry = { path: relative, mtimeNs: String(stat.mtimeNs), size: String(stat.size) };
    if (stat.isDirectory()) {
      list.push({ ...entry, kind: "directory" });
      for (const name of (await fs.readdir(target)).sort()) {
        await visit(path.posix.join(relative, name));
      }
    } else {
      assert(stat.isFile(), target);
      list.push({ ...entry, kind: "file", sha256: sha(await fs.readFile(target)) });
    }
  }
  await visit(".");
  return list;
}

async function steady(root) {
  return until(async () => {
    const first = await inventory(root);
    await sleep(650);
    const next = await inventory(root);
    return JSON.stringify(first) === JSON.stringify(next) && next;
  }, "workspace filesystem did not settle");
}

async function structureSnapshot(root) {
  const items = await inventory(root);
  return {
    directories: items.filter(i => i.kind === "directory" && !i.path.startsWith(".kg")).map(i => i.path).sort(),
    files: items.filter(i => i.kind === "file" && !i.path.startsWith(".kg") && i.path !== "workspace.json").map(i => i.path).sort(),
  };
}

async function start(label) {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).on("error", reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const browserUrl = "http://127.0.0.1:" + port;
  const cache = await fs.mkdtemp(path.join(temporary, "webview-"));
  const child = spawn(executable, [], {
    cwd: path.dirname(executable),
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      KG_LOCAL_CONFIG_DIR: configDir,
      KG_D1_02_TEST_OPERATION_BARRIER: "",
      KG_D1_01_TEST_INIT_BARRIER: "",
      KG_V05_FIXTURES: "",
      KG_V05_TEST_INTERVAL_MS: "",
      KG_V06_TEST_REPLACE_BARRIER: "",
      KG_V06_TEST_SAVE_RESPONSE_MS: "",
      WEBVIEW2_USER_DATA_FOLDER: cache,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
    },
  });
  children.push(child);
  child.on("error", error => errors.push(label + ": " + error.message));
  await until(async () => {
    const response = await fetch(browserUrl + "/json/list", { signal: AbortSignal.timeout(1200) });
    return (await response.json()).some(tab => tab.type === "page");
  }, label + " WebView2 not available", 35000);
  const browser = await chromium.connectOverCDP(browserUrl);
  const page = browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(25000);
  page.on("pageerror", error => errors.push(label + ": " + error.message));
  page.on("console", msg => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (text.includes("data:font/woff2") && text.includes("Content Security Policy")) {
      consoleNotices.push(label + ": " + text);
    } else {
      errors.push(label + " console: " + text);
    }
  });
  const app = { label, child, page, pid: child.pid, port };
  await page.getByTestId("open-workspace").waitFor();
  return app;
}

const ui = (app, id) => app.page.getByTestId(id);

async function invoke(app, command, args = {}) {
  const response = await app.page.evaluate(async ({ command, args }) => {
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(command, args) };
    } catch (error) {
      return { ok: false, error };
    }
  }, { command, args });
  if (!response.ok) throw response.error;
  return response.value;
}

async function reject(app, command, args, codes) {
  try {
    await invoke(app, command, args);
  } catch (error) {
    assert([codes].flat().includes(error.code), command + ": " + JSON.stringify(error));
    return { command, args, error };
  }
  assert.fail(command + " succeeded unexpectedly");
}

async function openWorkspace(app, root, role, create = false) {
  const before = await ui(app, "workspace-info").getAttribute("data-session-id", { timeout: 200 }).catch(() => null);
  await ui(app, "root-path").fill(root);
  if (create) await ui(app, "workspace-name").fill("阶段二 D2-02 样式测试库");
  await ui(app, create ? "create-workspace" : "open-workspace").click();
  const sessionId = await until(async () => {
    const after = await ui(app, "workspace-info").getAttribute("data-session-id", { timeout: 500 }).catch(() => null);
    return after && after !== before && after;
  }, app.label + " did not open " + root);
  const snapshot = await invoke(app, "sync_current", { sessionId });
  assert.equal(snapshot.role, role);
  return snapshot;
}

async function closeWorkspace(app) {
  await ui(app, "close-workspace").click();
  await ui(app, "workspace-info").waitFor({ state: "detached" });
}

async function exitApp(app) {
  await invoke(app, "plugin:window|close", { label: "main" }).catch(() => {});
  await until(() => app.child.exitCode !== null || app.child.signalCode !== null, app.label + " did not exit");
  assert.equal(app.child.exitCode, 0);
}

async function waitLayout(app, expected = {}) {
  await app.page.waitForFunction(exp => {
    const state = document.querySelector('[data-testid="graph-state"]');
    if (!state || state.getAttribute("data-ready") !== "true") return false;
    if (exp.mode && state.getAttribute("data-mode") !== exp.mode) return false;
    if (exp.direction && state.getAttribute("data-direction") !== exp.direction) return false;
    if (exp.nodeCount !== undefined && Number(state.getAttribute("data-node-count")) !== exp.nodeCount) return false;
    return true;
  }, expected);
  await app.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function graphState(app) {
  return app.page.evaluate(() => {
    const nodes = [...document.querySelectorAll(".react-flow__node")].map(wrapper => {
      const card = wrapper.querySelector(".knowledge-card");
      const r = wrapper.getBoundingClientRect();
      const style = getComputedStyle(card);
      return {
        id: wrapper.getAttribute("data-id"),
        parentId: card.dataset.parentId || null,
        relativePath: card.dataset.relativePath,
        shape: card.dataset.shape,
        edgeStyle: card.dataset.edgeStyle,
        edgeColor: card.dataset.edgeColor,
        borderWidth: Number(card.dataset.borderWidth || 0),
        fontSize: Number(card.dataset.fontSize || 0),
        fontWeight: card.dataset.fontWeight,
        multiSelected: card.dataset.multiSelected === "true",
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        cssWidth: parseFloat(style.width),
        cssHeight: parseFloat(style.height),
        background: style.backgroundColor,
        color: style.color,
        borderColor: style.borderColor,
        borderRadius: style.borderRadius,
      };
    });
    const state = document.querySelector('[data-testid="graph-state"]');
    return {
      nodes,
      mode: state.dataset.mode,
      direction: state.dataset.direction,
      algorithm: state.dataset.algorithm,
      nodeCount: Number(state.dataset.nodeCount),
    };
  });
}

function assertNoOverlap(graph, label) {
  for (let i = 0; i < graph.nodes.length; i++) {
    for (let j = i + 1; j < graph.nodes.length; j++) {
      const a = graph.nodes[i], b = graph.nodes[j];
      const overlaps =
        a.x < b.x + b.width - 0.6 &&
        a.x + a.width > b.x + 0.6 &&
        a.y < b.y + b.height - 0.6 &&
        a.y + a.height > b.y + 0.6;
      assert(!overlaps, `${label}: overlap between ${a.relativePath} and ${b.relativePath}`);
    }
  }
}

async function pass(id, details) {
  results.push({ id, status: "passed", details });
  await record("d2-02-progress.json", { results, errors, buildSha256, temporary });
  console.log("PASS", id);
}

await fs.mkdir(evidence, { recursive: true });

try {
  const root = path.join(temporary, "d2-02-workspace");
  const writer = await start("Writer");

  let snap = await openWorkspace(writer, root, "Writer", true);
  let sid = snap.sessionId;
  const create = async (name, parentId = null, nodeKind = "topic") => {
    const next = await invoke(writer, "node_create", { sessionId: sid, parentId, name, nodeKind });
    return next.nodes.find(n => n.title === name && n.parentId === parentId).nodeId;
  };
  const catA = await create("领域A", null, "category");
  const catB = await create("领域B", null, "category");
  const a1 = await create("圆形异尺寸主题", catA, "topic");
  const a2 = await create("继承子主题", catA, "topic");
  const a3 = await create("独立子主题", catA, "topic");
  const b1 = await create("固定尺寸主题", catB, "topic");

  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });
  const initialStructure = await structureSnapshot(root);

  // 1. Right-click "修改样式" & edit all 11 style attributes on catA, plus circle heterogeneous size on a1.
  await ui(writer, "fit-all").click();
  await sleep(160);
  const catACard = writer.page.locator(`.knowledge-card[data-node-id="${catA}"]`);
  await catACard.click({ button: "right" });
  await ui(writer, "ctx-edit-style").click();
  await ui(writer, "style-panel").waitFor();

  await ui(writer, "style-width-mode").selectOption("fixed");
  await ui(writer, "style-width-input").fill("290");
  await ui(writer, "style-height-mode").selectOption("fixed");
  await ui(writer, "style-height-input").fill("125");
  await ui(writer, "style-backgroundColor").fill("#DDEEFF");
  await ui(writer, "style-textColor").fill("#163956");
  await ui(writer, "style-fontSize").fill("17");
  await ui(writer, "style-fontWeight").selectOption("bold");
  await ui(writer, "style-shape").selectOption("rectangle");
  await ui(writer, "style-borderWidth").fill("3");
  await ui(writer, "style-borderColor").fill("#145A86");
  await ui(writer, "style-edgeColor").fill("#2E7D32");
  await ui(writer, "style-edgeStyle").selectOption("straight");
  await ui(writer, "style-save-single").click();
  await ui(writer, "style-feedback").filter({ hasText: "当前节点样式已保存" }).waitFor();

  // Configure a1 as a 230x230 circle with curved red edge (heterogeneous sizing test).
  await ui(writer, "node-领域A/圆形异尺寸主题").click();
  await ui(writer, "style-width-mode").selectOption("fixed");
  await ui(writer, "style-width-input").fill("230");
  await ui(writer, "style-height-mode").selectOption("fixed");
  await ui(writer, "style-height-input").fill("120");
  await ui(writer, "style-shape").selectOption("circle");
  await ui(writer, "style-backgroundColor").fill("#FCE4EC");
  await ui(writer, "style-borderColor").fill("#AD1457");
  await ui(writer, "style-borderWidth").fill("4");
  await ui(writer, "style-edgeColor").fill("#C62828");
  await ui(writer, "style-edgeStyle").selectOption("curve");
  await ui(writer, "style-save-single").click();
  await ui(writer, "style-feedback").filter({ hasText: "当前节点样式已保存" }).waitFor();

  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });
  await ui(writer, "fit-all").click();
  await sleep(180);
  const tbHetero = await graphState(writer);
  assertNoOverlap(tbHetero, "TB heterogeneous");
  const catAView = tbHetero.nodes.find(n => n.id === catA);
  assert.equal(catAView.background, rgb("#DDEEFF"));
  assert.equal(catAView.color, rgb("#163956"));
  assert.equal(catAView.borderColor, rgb("#145A86"));
  assert.equal(catAView.shape, "rectangle");
  assert.equal(catAView.edgeStyle, "straight");
  assert.equal(catAView.borderWidth, 3);
  assert.equal(catAView.fontSize, 17);
  assert.equal(catAView.fontWeight, "bold");
  assert(Math.abs(catAView.cssWidth - 290) < 1.5, `catA width: ${catAView.cssWidth}`);
  assert(Math.abs(catAView.cssHeight - 125) < 1.5, `catA height: ${catAView.cssHeight}`);

  const a1View = tbHetero.nodes.find(n => n.id === a1);
  assert.equal(a1View.shape, "circle");
  assert.equal(a1View.edgeStyle, "curve");
  assert.equal(a1View.borderRadius, "50%");
  assert(Math.abs(a1View.cssWidth - 230) < 1.5 && Math.abs(a1View.cssHeight - 230) < 1.5, `circle size: ${a1View.cssWidth}x${a1View.cssHeight}`);
  await writer.page.screenshot({ path: path.join(evidence, "writer-heterogeneous-tree.png"), fullPage: true });

  await pass("D2-02-01-all-11-style-fields-and-circle-heterogeneous", {
    catADiskStyle: (await readJson(path.join(root, "领域A", ".kg-node.json"))).style,
    a1CircleRendered: { cssWidth: a1View.cssWidth, cssHeight: a1View.cssHeight, borderRadius: a1View.borderRadius },
  });

  // 2. Parent childStyleDefaults inheritance, child styleInheritance="none", self override & reset default.
  await ui(writer, "node-领域A").click();
  const childSection = ui(writer, "child-defaults-section");
  if (!(await childSection.getAttribute("open"))) {
    await childSection.locator("summary").click();
  }
  await ui(writer, "child-default-backgroundColor").fill("#FFF4DC");
  await ui(writer, "child-default-textColor").fill("#5C3D00");
  await ui(writer, "child-default-borderColor").fill("#B06C11");
  await ui(writer, "child-default-fontSize").fill("16");
  await ui(writer, "child-default-edgeStyle").selectOption("curve");
  await ui(writer, "child-defaults-save").click();
  await ui(writer, "style-feedback").filter({ hasText: "父节点默认子样式已保存" }).waitFor();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });

  let g = await graphState(writer);
  assert.equal(g.nodes.find(n => n.id === a2).background, rgb("#FFF4DC"));
  assert.equal(g.nodes.find(n => n.id === a3).background, rgb("#FFF4DC"));
  await ui(writer, "node-领域A/继承子主题").click();
  assert.equal(await ui(writer, "style-source-backgroundColor").innerText(), "继承父级");

  // Override a2 background to #E8F5E9 -> becomes "自身" -> reset default -> falls back to inherited #FFF4DC ("继承父级").
  await ui(writer, "style-backgroundColor").fill("#E8F5E9");
  await ui(writer, "style-save-single").click();
  await ui(writer, "style-feedback").filter({ hasText: "当前节点样式已保存" }).waitFor();
  assert.equal(await ui(writer, "style-source-backgroundColor").innerText(), "自身");
  assert.equal((await graphState(writer)).nodes.find(n => n.id === a2).background, rgb("#E8F5E9"));

  await ui(writer, "style-reset-default").click();
  await ui(writer, "style-feedback").filter({ hasText: "已恢复默认样式" }).waitFor();
  assert.equal(await ui(writer, "style-source-backgroundColor").innerText(), "继承父级");
  assert.equal((await graphState(writer)).nodes.find(n => n.id === a2).background, rgb("#FFF4DC"));

  // Switch a3 to styleInheritance="none" -> stops inheriting parent's #FFF4DC and reverts to default #FFFFFF.
  await ui(writer, "node-领域A/独立子主题").click();
  await ui(writer, "style-inheritance").selectOption("none");
  await ui(writer, "style-feedback").filter({ hasText: "独立样式" }).waitFor();
  assert.equal(await ui(writer, "style-source-backgroundColor").innerText(), "默认");
  assert.equal((await graphState(writer)).nodes.find(n => n.id === a3).background, rgb("#FFFFFF"));
  assert.equal((await graphState(writer)).nodes.find(n => n.id === a2).background, rgb("#FFF4DC"));

  await pass("D2-02-02-inheritance-isolation-and-reset", {
    catAChildDefaults: (await readJson(path.join(root, "领域A", ".kg-node.json"))).childStyleDefaults,
    a2AfterResetStyle: (await readJson(path.join(root, "领域A/继承子主题", ".kg-node.json"))).style,
    a3Inheritance: (await readJson(path.join(root, "领域A/独立子主题", ".kg-node.json"))).styleInheritance,
  });

  // 3. Seed custom size + manual mindmap position on b1 + custom sortOrder on a2/a3, then copy style & batch apply to explicit multi-select [a2, a3, b1].
  await invoke(writer, "node_set_style", {
    sessionId: sid,
    nodeId: b1,
    style: { width: 320, height: 145 },
  });
  await invoke(writer, "node_set_view", {
    sessionId: sid,
    updates: [{ nodeId: b1, mindmap: { x: -520.5, y: 110.25, positionMode: "manual" } }],
  });
  await invoke(writer, "node_set_order", {
    sessionId: sid,
    parentId: catA,
    orders: [
      { nodeId: a3, sortOrder: 100 },
      { nodeId: a1, sortOrder: 200 },
      { nodeId: a2, sortOrder: 300 },
    ],
  });
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });

  const catBBytesBefore = await fs.readFile(path.join(root, "领域B", ".kg-node.json"));

  // Copy style from catA.
  await ui(writer, "node-领域A").click();
  await ui(writer, "style-copy").click();
  await ui(writer, "style-clipboard-status").filter({ hasText: "领域A" }).waitFor();

  // Explicit multi-select on canvas: click a2, Ctrl+click a3, Ctrl+click b1 (catB NOT selected).
  await ui(writer, "fit-all").click();
  await sleep(160);
  await writer.page.locator(`.knowledge-card[data-node-id="${a2}"]`).click();
  await writer.page.locator(`.knowledge-card[data-node-id="${a3}"]`).click({ modifiers: ["Control"] });
  await writer.page.locator(`.knowledge-card[data-node-id="${b1}"]`).click({ modifiers: ["Control"] });
  await ui(writer, "multi-select-indicator").filter({ hasText: "3" }).waitFor();
  await ui(writer, "batch-selection-summary").filter({ hasText: "3" }).waitFor();
  assert.equal(await ui(writer, "style-include-dimensions").isChecked(), false);

  await writer.page.screenshot({ path: path.join(evidence, "writer-batch-multiselect.png"), fullPage: true });
  await ui(writer, "style-batch-paste").click();
  await ui(writer, "style-batch-result").filter({ hasText: "成功 3 / 失败 0" }).waitFor();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });

  // Verify explicit targets updated, b1's 320x145 & manual mindmap viewState untouched, catB zero disk changes!
  const b1Disk = await readJson(path.join(root, "领域B/固定尺寸主题", ".kg-node.json"));
  assert.equal(b1Disk.style.backgroundColor, "#DDEEFF");
  assert.equal(b1Disk.style.fontWeight, "bold");
  assert.equal(b1Disk.style.width, 320, "Appearance-only batch paste must NOT overwrite custom width");
  assert.equal(b1Disk.style.height, 145, "Appearance-only batch paste must NOT overwrite custom height");
  assert.equal(b1Disk.viewState.mindmap.positionMode, "manual");
  assert.equal(b1Disk.viewState.mindmap.x, -520.5);
  assert.equal(b1Disk.viewState.mindmap.y, 110.25);
  assert.deepEqual(await fs.readFile(path.join(root, "领域B", ".kg-node.json")), catBBytesBefore, "Unselected catB must remain byte-identical");

  // Layout switches (TB -> LR -> Mindmap -> TB) with heterogeneous sizes: zero overlap & styles preserved!
  await ui(writer, "tree-direction").selectOption("LR");
  await waitLayout(writer, { mode: "tree", direction: "LR", nodeCount: 6 });
  assertNoOverlap(await graphState(writer), "LR heterogeneous after batch");

  await ui(writer, "layout-mindmap").click();
  await waitLayout(writer, { mode: "mindmap", nodeCount: 6 });
  const mmGraph = await graphState(writer);
  assertNoOverlap(mmGraph, "Mindmap heterogeneous with manual b1");
  assert.equal(mmGraph.nodes.find(n => n.id === catA).background, rgb("#DDEEFF"));
  assert.equal(mmGraph.nodes.find(n => n.id === a1).shape, "circle");
  await writer.page.screenshot({ path: path.join(evidence, "writer-heterogeneous-mindmap.png"), fullPage: true });

  await ui(writer, "layout-tree").click();
  await waitLayout(writer, { mode: "tree", direction: "LR", nodeCount: 6 });
  await ui(writer, "tree-direction").selectOption("TB");
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });
  assertNoOverlap(await graphState(writer), "TB after layout round-trip");
  assert.deepEqual(await structureSnapshot(root), initialStructure);

  await pass("D2-02-03-copy-paste-batch-apply-and-layout-decoupling", {
    b1StylePreservingSize: b1Disk.style,
    b1PreservedViewState: b1Disk.viewState,
    unselectedCatBUnchanged: true,
    checkedZeroOverlapIn: ["TB", "LR", "mindmap"],
  });

  // 4. Reader second process: all style write controls disabled, direct IPC returns READ_ONLY, strictly zero disk writes.
  const diskBeforeReader = await steady(root);
  const reader = await start("Reader");
  const readerSnap = await openWorkspace(reader, root, "Reader", false);
  const rid = readerSnap.sessionId;
  await waitLayout(reader, { mode: "tree", direction: "TB", nodeCount: 6 });

  await ui(reader, "node-领域A").click();
  const readerDisabled = {
    saveSingle: await ui(reader, "style-save-single").isDisabled(),
    resetDefault: await ui(reader, "style-reset-default").isDisabled(),
    copy: await ui(reader, "style-copy").isDisabled(),
    pasteSingle: await ui(reader, "style-paste-single").isDisabled(),
    inheritance: await ui(reader, "style-inheritance").isDisabled(),
    childSave: await ui(reader, "child-defaults-save").isDisabled(),
    childClear: await ui(reader, "child-defaults-clear").isDisabled(),
    bgInput: await ui(reader, "style-backgroundColor").isDisabled(),
    shapeSelect: await ui(reader, "style-shape").isDisabled(),
  };
  assert(Object.values(readerDisabled).every(Boolean), JSON.stringify(readerDisabled));
  await reader.page.locator(`.knowledge-card[data-node-id="${catA}"]`).click({ button: "right" });
  assert.equal(await ui(reader, "ctx-edit-style").isDisabled(), true);
  await reader.page.keyboard.press("Escape");

  // Reader can still do read-only multi-select & view browsing in memory.
  await reader.page.locator(`.knowledge-card[data-node-id="${a2}"]`).click();
  await reader.page.locator(`.knowledge-card[data-node-id="${b1}"]`).click({ modifiers: ["Control"] });
  await ui(reader, "multi-select-indicator").filter({ hasText: "2" }).waitFor();
  assert.equal(await ui(reader, "style-batch-apply").isDisabled(), true);
  await reader.page.screenshot({ path: path.join(evidence, "reader-style-readonly.png"), fullPage: true });

  const readerRejections = [
    await reject(reader, "node_set_style", {
      sessionId: rid,
      nodeId: catA,
      style: { backgroundColor: "#000000" },
    }, "READ_ONLY"),
    await reject(reader, "node_apply_styles", {
      sessionId: rid,
      nodeIds: [a2, b1],
      style: { backgroundColor: "#000000" },
    }, "READ_ONLY"),
  ];

  await closeWorkspace(reader);
  await exitApp(reader);
  const diskAfterReader = await inventory(root);
  assert.deepEqual(diskAfterReader, diskBeforeReader, "Reader must have strictly zero disk writes");
  await record("reader-zero-writes.json", {
    before: diskBeforeReader,
    after: diskAfterReader,
    readerDisabled,
    readerRejections,
  });

  await pass("D2-02-04-reader-readonly-and-zero-writes", {
    fileAndDirCount: diskBeforeReader.length,
    readerDisabled,
    rejectedCommands: readerRejections.map(r => r.command),
  });

  // 5. Close Writer -> stale SESSION_EXPIRED -> reopen fresh Writer -> full style restoration + validation & MANAGED_EXTERNAL partial failure.
  const staleSid = sid;
  await closeWorkspace(writer);
  const staleRejections = [
    await reject(writer, "node_set_style", { sessionId: staleSid, nodeId: catA, resetStyle: true }, "SESSION_EXPIRED"),
    await reject(writer, "node_apply_styles", { sessionId: staleSid, nodeIds: [a2], style: { fontSize: 16 } }, "SESSION_EXPIRED"),
  ];
  await exitApp(writer);

  const reopened = await start("Writer-Reopen");
  const reopenedSnap = await openWorkspace(reopened, root, "Writer", false);
  const sid2 = reopenedSnap.sessionId;
  assert.equal(reopenedSnap.phase, "Ready");
  assert.deepEqual(reopenedSnap.issues, []);
  await waitLayout(reopened, { mode: "tree", direction: "TB", nodeCount: 6 });

  const reopenedGraph = await graphState(reopened);
  assertNoOverlap(reopenedGraph, "Reopened heterogeneous TB");
  assert.equal(reopenedGraph.nodes.find(n => n.id === catA).background, rgb("#DDEEFF"));
  assert.equal(reopenedGraph.nodes.find(n => n.id === a1).shape, "circle");
  assert.equal(reopenedGraph.nodes.find(n => n.id === b1).background, rgb("#DDEEFF"));
  assert(Math.abs(reopenedGraph.nodes.find(n => n.id === b1).cssWidth - 320) < 1.5);
  assert.equal(reopenedSnap.nodes.find(n => n.nodeId === a3).styleInheritance, "none");
  assert.equal(reopenedSnap.nodes.find(n => n.nodeId === catA).childStyleDefaults.backgroundColor, "#FFF4DC");

  // Validation errors rejected with zero disk write.
  const a2BytesBeforeInvalid = await fs.readFile(path.join(root, "领域A/继承子主题", ".kg-node.json"));
  const validationRejections = [
    await reject(reopened, "node_set_style", { sessionId: sid2, nodeId: a2, style: { backgroundColor: "red" } }, "VALIDATION_FAILED"),
    await reject(reopened, "node_set_style", { sessionId: sid2, nodeId: a2, style: { width: -50 } }, "VALIDATION_FAILED"),
    await reject(reopened, "node_apply_styles", { sessionId: sid2, nodeIds: [], style: { fontSize: 16 } }, "VALIDATION_FAILED"),
    await reject(reopened, "node_apply_styles", { sessionId: sid2, nodeIds: [a2, a2], style: { fontSize: 16 } }, "VALIDATION_FAILED"),
  ];
  assert.deepEqual(await fs.readFile(path.join(root, "领域A/继承子主题", ".kg-node.json")), a2BytesBeforeInvalid);

  // Batch partial failure with MANAGED_EXTERNAL preserves tampered node bytes while succeeding on healthy node.
  const a3Path = path.join(root, "领域A/独立子主题", ".kg-node.json");
  const authenticA3 = await fs.readFile(a3Path);
  const tamperedA3 = Buffer.from(JSON.stringify({ ...JSON.parse(authenticA3), tags: ["外改损坏测试"] }, null, 2) + "\n");
  await fs.writeFile(a3Path, tamperedA3);

  const partialBatch = await invoke(reopened, "node_apply_styles", {
    sessionId: sid2,
    nodeIds: [a2, a3],
    style: { backgroundColor: "#E1F5FE" },
    includeDimensions: false,
  });
  assert.equal(partialBatch.succeeded, 1);
  assert.equal(partialBatch.failed, 1);
  assert.equal(partialBatch.results[0].ok, true);
  assert.equal(partialBatch.results[1].ok, false);
  assert.equal(partialBatch.results[1].error.code, "MANAGED_EXTERNAL");
  assert.deepEqual(await fs.readFile(a3Path), tamperedA3, "Tampered node file must remain preserved");
  await fs.writeFile(a3Path, authenticA3);

  await closeWorkspace(reopened);
  await exitApp(reopened);

  await pass("D2-02-05-reopen-recovery-validation-and-partial-managed-guard", {
    staleRejections: staleRejections.map(r => ({ command: r.command, code: r.error.code })),
    validationRejections: validationRejections.map(r => ({ command: r.command, code: r.error.code })),
    partialBatchSummary: {
      succeeded: partialBatch.succeeded,
      failed: partialBatch.failed,
      results: partialBatch.results,
    },
  });

  assert.deepEqual(errors, []);
  await record("desktop-d2-02.json", {
    passed: true,
    executable,
    buildSha256,
    temporary,
    configDir,
    results,
    errors,
    consoleNotices,
  });
  console.log("D2_02_DESKTOP_COMPLETE");
} catch (error) {
  console.error(error);
  await record("desktop-d2-02-failure.json", {
    passed: false,
    executable,
    buildSha256,
    temporary,
    results,
    errors,
    consoleNotices,
    failure: { message: error.message ?? String(error), stack: error.stack, cause: error.cause },
  });
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
}
