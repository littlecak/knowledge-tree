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
assert(output && binary, "Usage: node scripts/d2-01-desktop-verify.mjs <evidenceDir> <executablePath>");

const evidence = path.resolve(output);
const executable = path.resolve(binary);
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d2-01-"));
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
  const directories = items
    .filter(item => item.kind === "directory" && !item.path.startsWith(".kg"))
    .map(item => item.path)
    .sort();
  const files = items
    .filter(item => item.kind === "file" && !item.path.startsWith(".kg") && item.path !== "workspace.json")
    .map(item => item.path)
    .sort();
  return { directories, files };
}

async function start(label, env = {}) {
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
      ...env,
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
  if (create) await ui(app, "workspace-name").fill("阶段二 D2-01 测试库");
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
        kind: card.dataset.kind,
        collapsed: card.dataset.collapsed === "true",
        hiddenDescendants: Number(card.dataset.hiddenDescendants || 0),
        positionMode: card.dataset.positionMode || "auto",
        sortOrder: Number(card.dataset.sortOrder || 0),
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        background: style.backgroundColor,
        border: style.borderColor,
        selected: card.classList.contains("is-selected"),
      };
    });
    const edges = [...document.querySelectorAll(".react-flow__edge")].map(e => JSON.parse(e.getAttribute("data-id")));
    const state = document.querySelector('[data-testid="graph-state"]');
    return {
      nodes,
      edges,
      mode: state.dataset.mode,
      direction: state.dataset.direction,
      algorithm: state.dataset.algorithm,
      nodeCount: Number(state.dataset.nodeCount),
      totalNodeCount: Number(state.dataset.totalNodeCount),
      manualCount: Number(state.dataset.manualCount),
      vx: Number(state.dataset.viewportX),
      vy: Number(state.dataset.viewportY),
      zoom: Number(state.dataset.zoom),
    };
  });
}

async function dragCardTo(app, nodeId, targetX, targetY) {
  const card = app.page.locator(`.knowledge-card[data-node-id="${nodeId}"]`);
  const box = await card.boundingBox();
  assert(box, "Card not found for drag: " + nodeId);
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await app.page.mouse.move(startX, startY);
  await app.page.mouse.down();
  await app.page.mouse.move(targetX, targetY, { steps: 14 });
  await sleep(60);
  await app.page.mouse.up();
  await sleep(160);
}

async function pass(id, details) {
  results.push({ id, status: "passed", details });
  await record("d2-01-progress.json", { results, errors, buildSha256, temporary });
  console.log("PASS", id);
}

await fs.mkdir(evidence, { recursive: true });

try {
  const root = path.join(temporary, "d2-01-workspace");
  const writer = await start("Writer");

  // 1. Seed fixture workspace and rich pre-existing node styles / inheritance / tags.
  let snap = await openWorkspace(writer, root, "Writer", true);
  let sid = snap.sessionId;
  const create = async (name, parentId = null, nodeKind = "topic") => {
    const next = await invoke(writer, "node_create", { sessionId: sid, parentId, name, nodeKind });
    return next.nodes.find(n => n.title === name && n.parentId === parentId).nodeId;
  };
  const catA = await create("领域A", null, "category");
  const catB = await create("领域B", null, "category");
  const a1 = await create("子主题1", catA, "topic");
  const a2 = await create("子主题2", catA, "topic");
  const a3 = await create("子主题3", catA, "topic");
  const deep = await create("深层知识点", a1, "topic");
  const b1 = await create("对照主题", catB, "topic");
  await closeWorkspace(writer);

  // Inject rich style, styleInheritance, childStyleDefaults, and tags offline cleanly before fresh ledger creation.
  const presetStyles = {
    "领域A": {
      style: { backgroundColor: "#DDEEFF", borderColor: "#145A86", textColor: "#163956", width: 250, height: 105, fontSize: 15, fontWeight: "bold", shape: "rounded" },
      styleInheritance: "none",
      childStyleDefaults: { backgroundColor: "#F3F8FD", fontSize: 13 },
      tags: ["核心领域", "阶段二"],
    },
    "领域A/子主题1": {
      style: { backgroundColor: "#FDECC8", borderColor: "#B06C11", textColor: "#4D3105", width: 220, height: 96, fontSize: 14 },
      tags: ["待验证"],
    },
    "领域B": {
      style: { backgroundColor: "#EADFF9", borderColor: "#7548A8", width: 230, height: 100, shape: "rounded" },
      tags: ["对照"],
    },
  };
  await fs.rm(path.join(root, ".kg/logs/managed-state.json"), { force: true });
  for (const [rel, patch] of Object.entries(presetStyles)) {
    const file = path.join(root, rel, ".kg-node.json");
    const meta = await readJson(file);
    Object.assign(meta, patch);
    await writeJson(file, meta);
  }

  snap = await openWorkspace(writer, root, "Writer", false);
  sid = snap.sessionId;
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 7 });
  const initialStructure = await structureSnapshot(root);
  const initialIdentity = snap.nodes
    .map(n => ({ nodeId: n.nodeId, nodeKind: n.nodeKind, parentId: n.parentId, relativePath: n.relativePath }))
    .sort((x, y) => x.nodeId.localeCompare(y.nodeId));
  await writer.page.screenshot({ path: path.join(evidence, "writer-tree-tb.png"), fullPage: true });

  // 2. Tree direction TB -> LR -> TB and Ctrl+0 fit shortcut.
  await ui(writer, "tree-direction").selectOption("LR");
  await waitLayout(writer, { mode: "tree", direction: "LR", nodeCount: 7 });
  const lrGraph = await graphState(writer);
  const lrCatA = lrGraph.nodes.find(n => n.id === catA);
  const lrA1 = lrGraph.nodes.find(n => n.id === a1);
  assert(lrCatA.x + lrCatA.width <= lrA1.x + 1, "LR layout parent must be left of child");
  await writer.page.screenshot({ path: path.join(evidence, "writer-tree-lr.png"), fullPage: true });

  await ui(writer, "zoom-in").click();
  await ui(writer, "zoom-in").click();
  await sleep(120);
  const zoomedIn = await graphState(writer);
  await writer.page.keyboard.press("Control+0");
  await sleep(180);
  const afterCtrl0 = await graphState(writer);
  assert.notEqual(afterCtrl0.zoom, zoomedIn.zoom, "Ctrl+0 should refit canvas");

  await ui(writer, "tree-direction").selectOption("TB");
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 7 });
  await pass("D2-01-01-dual-direction-and-ctrl0", {
    lrParentRight: lrCatA.x + lrCatA.width,
    lrChildLeft: lrA1.x,
    zoomedIn: zoomedIn.zoom,
    afterCtrl0: afterCtrl0.zoom,
  });

  // 3. Collapse/expand branch pruning & auto-expand when locating hidden descendant.
  const catACard = writer.page.locator(`.knowledge-card[data-node-id="${catA}"]`);
  await catACard.getByTestId("node-collapse-toggle").click();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 3 });
  const collapsedTree = await graphState(writer);
  assert.equal(collapsedTree.nodeCount, 3, "Collapsed branch descendants must not be rendered in React Flow");
  assert.equal(collapsedTree.nodes.find(n => n.id === catA).hiddenDescendants, 4);
  assert(!collapsedTree.nodes.some(n => [a1, a2, a3, deep].includes(n.id)));

  // Context menu collapse-all / locate-hidden test: select deep node from sidebar list, click locate-selected -> auto-expands catA & a1.
  await ui(writer, "node-领域A/子主题1/深层知识点").click();
  await ui(writer, "locate-selected").click();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 7 });
  const expandedAfterLocate = await graphState(writer);
  assert.equal(expandedAfterLocate.nodeCount, 7, "Locating hidden descendant must auto-expand ancestors");
  assert(expandedAfterLocate.nodes.some(n => n.id === deep && n.selected));

  // Right-click context menu on catA: verify items enabled in Writer and test 折叠全部 / 展开全部.
  await ui(writer, "fit-all").click();
  await sleep(160);
  await catACard.click({ button: "right" });
  const ctxMenu = ui(writer, "node-context-menu");
  await ctxMenu.waitFor();
  assert.equal(await ui(writer, "ctx-add-category").isDisabled(), false);
  assert.equal(await ui(writer, "ctx-rename").isDisabled(), false);
  assert.equal(await ui(writer, "ctx-move").isDisabled(), false);
  await ui(writer, "ctx-collapse-all").click();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 3 });
  await catACard.click({ button: "right" });
  await ui(writer, "ctx-expand-all").click();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 7 });
  await pass("D2-01-02-collapse-locate-and-context-menu", {
    collapsedVisibleCount: collapsedTree.nodeCount,
    hiddenDescendantsOnCatA: collapsedTree.nodes.find(n => n.id === catA).hiddenDescendants,
    restoredAfterLocateCount: expandedAfterLocate.nodeCount,
  });

  // 4. Tree compliant drag: sibling reorder succeeds & cross-parent drop rejected.
  await ui(writer, "fit-all").click();
  await sleep(180);
  const beforeDragGraph = await graphState(writer);
  const a1Box = beforeDragGraph.nodes.find(n => n.id === a1);
  const a3Box = beforeDragGraph.nodes.find(n => n.id === a3);
  const catBBox = beforeDragGraph.nodes.find(n => n.id === catB);

  // 4a. Attempt cross-parent drag (a3 onto catB) -> must be rejected with notice, zero folder/sort change.
  await dragCardTo(writer, a3, catBBox.x + catBBox.width / 2, catBBox.y + catBBox.height / 2);
  await ui(writer, "canvas-notice").waitFor();
  const noticeText = await ui(writer, "canvas-notice").innerText();
  assert(noticeText.includes("同级排序") && noticeText.includes("移动到"), noticeText);
  const afterCrossSnap = await invoke(writer, "sync_current", { sessionId: sid });
  assert.equal(afterCrossSnap.nodes.find(n => n.nodeId === a3).parentId, catA);

  // 4b. Valid same-parent sibling reorder: drag a3 to the left of a1.
  const targetLeftX = Math.max((await ui(writer, "flow-surface").boundingBox()).x + 15, a1Box.x - 40);
  await dragCardTo(writer, a3, targetLeftX, a3Box.y + a3Box.height / 2);
  await until(async () => {
    const s = await invoke(writer, "sync_current", { sessionId: sid });
    const o3 = s.nodes.find(n => n.nodeId === a3).sortOrder;
    const o1 = s.nodes.find(n => n.nodeId === a1).sortOrder;
    return o3 < o1;
  }, "Sibling drag did not persist updated sortOrder");
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 7 });
  const afterReorderGraph = await graphState(writer);
  const orderedSiblings = afterReorderGraph.nodes
    .filter(n => [a1, a2, a3].includes(n.id))
    .sort((x, y) => x.x - y.x)
    .map(n => n.id);
  assert.deepEqual(orderedSiblings, [a3, a1, a2], "Tree TB visual order must match new sortOrder");

  // Also collapse catB in tree mode and switch tree direction to LR so we verify both survive reopen!
  const catBCard = writer.page.locator(`.knowledge-card[data-node-id="${catB}"]`);
  await catBCard.getByTestId("node-collapse-toggle").click();
  await waitLayout(writer, { mode: "tree", direction: "TB", nodeCount: 6 });
  await ui(writer, "tree-direction").selectOption("LR");
  await waitLayout(writer, { mode: "tree", direction: "LR", nodeCount: 6 });

  await pass("D2-01-03-tree-sibling-drag-and-cross-parent-guard", {
    crossParentNotice: noticeText,
    orderedSiblings,
    treeCollapsedCatB: true,
    treeDirectionPersisted: "LR",
  });

  // 5. Mindmap mode: independent collapse state, free manual drag, cancel relayout, pan/zoom persist.
  await ui(writer, "layout-mindmap").click();
  await waitLayout(writer, { mode: "mindmap", nodeCount: 7 }); // catB is NOT collapsed in mindmap!
  const mmBefore = await graphState(writer);
  assert.equal(mmBefore.algorithm, "d3-hierarchy");
  assert.equal(mmBefore.nodeCount, 7, "Tree collapse on catB must not affect mindmap collapse state");

  const a2Before = mmBefore.nodes.find(n => n.id === a2);
  await dragCardTo(writer, a2, a2Before.x + a2Before.width / 2 + 95, a2Before.y + a2Before.height / 2 - 70);
  await until(async () => {
    const s = await invoke(writer, "sync_current", { sessionId: sid });
    return s.nodes.find(n => n.nodeId === a2).viewState?.mindmap?.positionMode === "manual";
  }, "Mindmap drag did not persist positionMode=manual");
  await waitLayout(writer, { mode: "mindmap", nodeCount: 7 });

  const afterManualSnap = await invoke(writer, "sync_current", { sessionId: sid });
  const persistedManual = afterManualSnap.nodes.find(n => n.nodeId === a2).viewState.mindmap;
  assert.equal(persistedManual.positionMode, "manual");
  assert(Number.isFinite(persistedManual.x) && Number.isFinite(persistedManual.y));

  // Verify relayout confirmation dialog warning + cancel preserves manual position.
  await ui(writer, "mindmap-auto-relayout").click();
  await ui(writer, "relayout-confirm-dialog").waitFor();
  const dialogText = await ui(writer, "relayout-confirm-dialog").innerText();
  assert(dialogText.includes("手动位置"), dialogText);
  await ui(writer, "relayout-cancel").click();
  await ui(writer, "relayout-confirm-dialog").waitFor({ state: "detached" });
  const afterCancelSnap = await invoke(writer, "sync_current", { sessionId: sid });
  assert.deepEqual(afterCancelSnap.nodes.find(n => n.nodeId === a2).viewState.mindmap, persistedManual);

  // Pan and zoom mindmap viewport so we verify viewport restoration after close & reopen.
  await ui(writer, "zoom-in").click();
  const surface = await ui(writer, "flow-surface").boundingBox();
  await writer.page.mouse.move(surface.x + 25, surface.y + 25);
  await writer.page.mouse.down();
  await writer.page.mouse.move(surface.x + 110, surface.y + 85, { steps: 8 });
  await writer.page.mouse.up();
  await sleep(550);
  const mmBeforeClose = await graphState(writer);
  await writer.page.screenshot({ path: path.join(evidence, "writer-mindmap-manual.png"), fullPage: true });
  await pass("D2-01-04-mindmap-manual-drag-and-relayout-warning", {
    persistedManual,
    dialogWarning: dialogText,
    viewportBeforeClose: { x: mmBeforeClose.vx, y: mmBeforeClose.vy, zoom: mmBeforeClose.zoom },
  });

  // 6. Verify strict structural, identity, and preset style preservation before Reader test.
  assert.deepEqual(await structureSnapshot(root), initialStructure);
  const currentSnap = await invoke(writer, "sync_current", { sessionId: sid });
  const currentIdentity = currentSnap.nodes
    .map(n => ({ nodeId: n.nodeId, nodeKind: n.nodeKind, parentId: n.parentId, relativePath: n.relativePath }))
    .sort((x, y) => x.nodeId.localeCompare(y.nodeId));
  assert.deepEqual(currentIdentity, initialIdentity);
  for (const [rel, expected] of Object.entries(presetStyles)) {
    const diskMeta = await readJson(path.join(root, rel, ".kg-node.json"));
    assert.deepEqual(diskMeta.style, expected.style, "style preserved for " + rel);
    assert.deepEqual(diskMeta.tags, expected.tags, "tags preserved for " + rel);
    if (expected.styleInheritance) assert.equal(diskMeta.styleInheritance, expected.styleInheritance);
    if (expected.childStyleDefaults) assert.deepEqual(diskMeta.childStyleDefaults, expected.childStyleDefaults);
  }

  // 7. Second real process (Reader on same WorkspaceId): interactive browsing + strict zero disk writes + READ_ONLY IPC rejections.
  const diskBeforeReader = await steady(root);
  const reader = await start("Reader");
  const readerSnap = await openWorkspace(reader, root, "Reader", false);
  const rid = readerSnap.sessionId;
  await waitLayout(reader, { mode: "mindmap", nodeCount: 7 });

  // Reader sees restored mindmap & manual node badge, can browse/switch/collapse/zoom/pan in memory.
  await reader.page.screenshot({ path: path.join(evidence, "reader-readonly.png"), fullPage: true });
  assert.equal(await ui(reader, "mindmap-auto-relayout").isDisabled(), true);

  // Attempt drag on Reader: node must stay at same position (draggable disabled).
  const rGraphBeforeDrag = await graphState(reader);
  const rA2Before = rGraphBeforeDrag.nodes.find(n => n.id === a2);
  await dragCardTo(reader, a2, rA2Before.x + 120, rA2Before.y + 80);
  const rGraphAfterDrag = await graphState(reader);
  const rA2After = rGraphAfterDrag.nodes.find(n => n.id === a2);
  assert(Math.abs(rA2After.x - rA2Before.x) < 2 && Math.abs(rA2After.y - rA2Before.y) < 2, "Reader node drag must be disabled");

  // Reader switches layout, direction, collapses/expands, zooms, pans, and checks context menu write items disabled.
  await ui(reader, "layout-tree").click();
  await waitLayout(reader, { mode: "tree", direction: "LR", nodeCount: 6 });
  await ui(reader, "tree-direction").selectOption("TB");
  await waitLayout(reader, { mode: "tree", direction: "TB", nodeCount: 6 });
  const rCatA = reader.page.locator(`.knowledge-card[data-node-id="${catA}"]`);
  await rCatA.getByTestId("node-collapse-toggle").click();
  await waitLayout(reader, { mode: "tree", direction: "TB", nodeCount: 2 });
  await rCatA.click({ button: "right" });
  await ui(reader, "node-context-menu").waitFor();
  const readerMenuDisabled = {
    addCategory: await ui(reader, "ctx-add-category").isDisabled(),
    addTopic: await ui(reader, "ctx-add-topic").isDisabled(),
    rename: await ui(reader, "ctx-rename").isDisabled(),
    move: await ui(reader, "ctx-move").isDisabled(),
    changeKind: await ui(reader, "ctx-change-kind").isDisabled(),
    delete: await ui(reader, "ctx-delete").isDisabled(),
  };
  assert(Object.values(readerMenuDisabled).every(Boolean), JSON.stringify(readerMenuDisabled));
  await ui(reader, "ctx-expand-all").click();
  await waitLayout(reader, { mode: "tree", direction: "TB", nodeCount: 6 });
  await ui(reader, "zoom-in").click();
  await reader.page.keyboard.press("Control+0");
  await sleep(500);

  // Direct IPC calls on Reader must ALL return READ_ONLY.
  const readerRejections = [];
  readerRejections.push(await reject(reader, "workspace_set_view", {
    sessionId: rid,
    defaultLayout: "tree",
    viewState: { tree: { x: 1, y: 2, zoom: 1, direction: "TB" } },
  }, "READ_ONLY"));
  readerRejections.push(await reject(reader, "node_set_view", {
    sessionId: rid,
    updates: [{ nodeId: catA, tree: { collapsed: true } }],
  }, "READ_ONLY"));
  readerRejections.push(await reject(reader, "node_set_order", {
    sessionId: rid,
    parentId: catA,
    orders: [{ nodeId: a1, sortOrder: 100 }, { nodeId: a2, sortOrder: 200 }],
  }, "READ_ONLY"));

  await closeWorkspace(reader);
  await exitApp(reader);
  const diskAfterReader = await inventory(root);
  assert.deepEqual(diskAfterReader, diskBeforeReader, "Reader must have strictly zero disk writes (files, size, mtime, SHA-256)");
  await record("reader-zero-writes.json", {
    before: diskBeforeReader,
    after: diskAfterReader,
    readerMenuDisabled,
    readerRejections,
  });
  await pass("D2-01-05-reader-readonly-and-zero-writes", {
    fileAndDirCount: diskBeforeReader.length,
    readerMenuDisabled,
    rejectedCommands: readerRejections.map(r => r.command),
  });

  // 8. Writer close & reopen in fresh process: verify complete state restoration!
  const staleWriterSessionId = sid;
  await closeWorkspace(writer);
  // Stale sessionId must be rejected with SESSION_EXPIRED on all 3 new commands.
  const staleRejections = [
    await reject(writer, "workspace_set_view", { sessionId: staleWriterSessionId, defaultLayout: "tree" }, "SESSION_EXPIRED"),
    await reject(writer, "node_set_view", { sessionId: staleWriterSessionId, updates: [{ nodeId: catA, tree: { collapsed: false } }] }, "SESSION_EXPIRED"),
    await reject(writer, "node_set_order", { sessionId: staleWriterSessionId, parentId: catA, orders: [{ nodeId: a1, sortOrder: 100 }] }, "SESSION_EXPIRED"),
  ];
  await exitApp(writer);

  const reopened = await start("Writer-Reopen");
  const reopenedSnap = await openWorkspace(reopened, root, "Writer", false);
  const sid2 = reopenedSnap.sessionId;
  assert.equal(reopenedSnap.phase, "Ready");
  assert.deepEqual(reopenedSnap.issues, []);
  await waitLayout(reopened, { mode: "mindmap", nodeCount: 7 });
  const restoredMm = await graphState(reopened);
  assert.equal(restoredMm.mode, "mindmap");
  assert.equal(restoredMm.manualCount, 1);
  assert(Math.abs(restoredMm.vx - mmBeforeClose.vx) < 2, `viewport x mismatch: ${restoredMm.vx} vs ${mmBeforeClose.vx}`);
  assert(Math.abs(restoredMm.vy - mmBeforeClose.vy) < 2, `viewport y mismatch: ${restoredMm.vy} vs ${mmBeforeClose.vy}`);
  assert(Math.abs(restoredMm.zoom - mmBeforeClose.zoom) < 0.02, `viewport zoom mismatch: ${restoredMm.zoom} vs ${mmBeforeClose.zoom}`);
  assert.deepEqual(reopenedSnap.nodes.find(n => n.nodeId === a2).viewState.mindmap, persistedManual);
  await reopened.page.screenshot({ path: path.join(evidence, "writer-reopened.png"), fullPage: true });

  // Switch back to tree on reopened Writer: direction LR, catB collapsed (6 visible nodes), sibling order [a3, a1, a2] all restored!
  await ui(reopened, "layout-tree").click();
  await waitLayout(reopened, { mode: "tree", direction: "LR", nodeCount: 6 });
  const restoredTree = await graphState(reopened);
  assert.equal(restoredTree.direction, "LR");
  assert.equal(restoredTree.nodeCount, 6);
  assert.equal(restoredTree.nodes.find(n => n.id === catB).collapsed, true);
  const restoredSiblings = restoredTree.nodes
    .filter(n => [a1, a2, a3].includes(n.id))
    .sort((x, y) => x.y - y.y)
    .map(n => n.id);
  assert.deepEqual(restoredSiblings, [a3, a1, a2], "Reopened LR tree must preserve sibling sortOrder");

  // Confirm mindmap auto-relayout resets manual coordinates cleanly.
  await ui(reopened, "layout-mindmap").click();
  await waitLayout(reopened, { mode: "mindmap", nodeCount: 7 });
  await ui(reopened, "mindmap-auto-relayout").click();
  await ui(reopened, "relayout-confirm-dialog").waitFor();
  await ui(reopened, "relayout-confirm").click();
  await until(async () => {
    const s = await invoke(reopened, "sync_current", { sessionId: sid2 });
    return s.nodes.find(n => n.nodeId === a2).viewState?.mindmap?.positionMode === "auto";
  }, "Confirmed auto-relayout did not reset positionMode to auto");
  await waitLayout(reopened, { mode: "mindmap", nodeCount: 7 });
  const afterRelayoutSnap = await invoke(reopened, "sync_current", { sessionId: sid2 });
  assert.equal(afterRelayoutSnap.nodes.find(n => n.nodeId === a2).viewState.mindmap.x, undefined);
  assert.equal(afterRelayoutSnap.nodes.find(n => n.nodeId === a2).viewState.mindmap.y, undefined);

  // Final check: structure, identity, and preset styles STILL 100% preserved!
  assert.deepEqual(await structureSnapshot(root), initialStructure);
  for (const [rel, expected] of Object.entries(presetStyles)) {
    const diskMeta = await readJson(path.join(root, rel, ".kg-node.json"));
    assert.deepEqual(diskMeta.style, expected.style);
    assert.deepEqual(diskMeta.tags, expected.tags);
  }

  // Backend cross-parent IPC rejection check on live Writer.
  const crossParentIpc = await reject(reopened, "node_set_order", {
    sessionId: sid2,
    parentId: catA,
    orders: [
      { nodeId: a1, sortOrder: 100 },
      { nodeId: b1, sortOrder: 200 },
    ],
  }, "VALIDATION_FAILED");

  // Managed anomaly guard check: external tamper on a node blocks node_set_view & node_set_order without overwriting.
  const tamperedFile = path.join(root, "领域B", "对照主题", ".kg-node.json");
  const authenticBytes = await fs.readFile(tamperedFile);
  const tamperedBytes = Buffer.from(JSON.stringify({ ...JSON.parse(authenticBytes), tags: ["未授权外改"] }, null, 2) + "\n");
  await fs.writeFile(tamperedFile, tamperedBytes);
  const managedBlockedView = await reject(reopened, "node_set_view", {
    sessionId: sid2,
    updates: [{ nodeId: b1, tree: { collapsed: true } }],
  }, ["MANAGED_EXTERNAL", "NODE_UNAVAILABLE"]);
  const managedBlockedOrder = await reject(reopened, "node_set_order", {
    sessionId: sid2,
    parentId: catB,
    orders: [{ nodeId: b1, sortOrder: 50 }],
  }, ["MANAGED_EXTERNAL", "NODE_UNAVAILABLE"]);
  assert.deepEqual(await fs.readFile(tamperedFile), tamperedBytes, "Tampered file bytes must stay preserved");
  await fs.writeFile(tamperedFile, authenticBytes);

  await closeWorkspace(reopened);
  await exitApp(reopened);

  await pass("D2-01-06-reopen-recovery-and-auto-relayout", {
    staleRejections: staleRejections.map(r => ({ command: r.command, code: r.error.code })),
    restoredViewport: { x: restoredMm.vx, y: restoredMm.vy, zoom: restoredMm.zoom },
    restoredTreeDirection: restoredTree.direction,
    restoredTreeVisibleCount: restoredTree.nodeCount,
    restoredSiblings,
    afterRelayoutMindmapState: afterRelayoutSnap.nodes.find(n => n.nodeId === a2).viewState.mindmap,
    crossParentIpcError: crossParentIpc.error,
    managedBlockedView: managedBlockedView.error,
    managedBlockedOrder: managedBlockedOrder.error,
  });

  assert.deepEqual(errors, []);
  await record("desktop-d2-01.json", {
    passed: true,
    executable,
    buildSha256,
    temporary,
    configDir,
    results,
    errors,
    consoleNotices,
  });
  console.log("D2_01_DESKTOP_COMPLETE");
} catch (error) {
  console.error(error);
  await record("desktop-d2-01-failure.json", {
    passed: false,
    executable,
    buildSha256,
    temporary,
    results,
    errors,
    failure: { message: error.message ?? String(error), stack: error.stack, cause: error.cause },
  });
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
}
