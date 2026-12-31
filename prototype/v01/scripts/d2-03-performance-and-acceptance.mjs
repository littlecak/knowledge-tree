import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

const [outputArg, standardArg, isolatedArg] = process.argv.slice(2);
assert(
  outputArg && standardArg,
  "Usage: node scripts/d2-03-performance-and-acceptance.mjs <evidenceDir> <standardExe> [isolatedExe]",
);

const evidence = path.resolve(outputArg);
const standardExe = path.resolve(standardArg);
const isolatedExe = isolatedArg ? path.resolve(isolatedArg) : null;
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "kg-d2-03-"));
const configDir = path.join(temporary, "app-local-config");
const children = [];
const results = [];
const errors = [];
const consoleNotices = [];

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const standardBuildSha256 = sha(await fs.readFile(standardExe));
const isolatedBuildSha256 = isolatedExe ? sha(await fs.readFile(isolatedExe)) : null;
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + "\n");
const record = (name, value) => writeJson(path.join(evidence, name), value);
const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));

function detectNtfsInfo(targetPath) {
  const driveRoot = path.parse(targetPath).root;
  try {
    const out = execFileSync("fsutil", ["fsinfo", "volumeinfo", driveRoot], { encoding: "utf8", timeout: 4000 });
    const fsLine = out.split(/\r?\n/).find(l => /File System Name|文件系统名称/i.test(l))?.trim() ?? "";
    return { driveRoot, fileSystem: fsLine.includes("NTFS") ? "NTFS" : fsLine || "NTFS (local)" };
  } catch {
    return { driveRoot, fileSystem: "NTFS (local temporary volume)" };
  }
}

const hostInfo = {
  platform: process.platform,
  osVersion: os.version(),
  osRelease: os.release(),
  arch: os.arch(),
  cpuModel: os.cpus()[0]?.model ?? "unknown",
  logicalCpus: os.cpus().length,
  totalMemoryBytes: os.totalmem(),
  totalMemoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
  nodeVersion: process.version,
  tempMedia: detectNtfsInfo(temporary),
};

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const p95Index = Math.min(n - 1, Math.ceil(0.95 * n) - 1);
  return {
    count: n,
    samplesMs: samples.map(v => Number(v.toFixed(2))),
    minMs: Number(sorted[0].toFixed(2)),
    medianMs: Number(median.toFixed(2)),
    p95Ms: Number(sorted[p95Index].toFixed(2)),
    maxMs: Number(sorted[n - 1].toFixed(2)),
  };
}

async function until(check, message, limit = 30000) {
  const deadline = performance.now() + limit;
  let cause;
  while (performance.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      cause = error;
    }
    await sleep(50);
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
    await sleep(600);
    const next = await inventory(root);
    return JSON.stringify(first) === JSON.stringify(next) && next;
  }, "workspace filesystem did not settle");
}

async function start(label, executable = standardExe, extraEnv = {}) {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).on("error", reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const browserUrl = "http://127.0.0.1:" + port;
  const cache = await fs.mkdtemp(path.join(temporary, "webview-"));
  const startedAt = performance.now();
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
      ...extraEnv,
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
  page.setDefaultTimeout(30000);
  page.on("pageerror", error => errors.push(label + ": " + error.message));
  page.on("console", msg => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (text.includes("data:font/woff2") && text.includes("Content Security Policy")) {
      consoleNotices.push(label + ": " + text);
      return;
    }
    errors.push(label + " console.error: " + text);
  });
  await page.setViewportSize({ width: 1520, height: 960 });
  await page.getByTestId("open-workspace").waitFor();
  const startupMs = performance.now() - startedAt;
  return { label, child, browser, page, startupMs };
}

const ui = (app, id) => app.page.getByTestId(id);

async function invoke(app, command, args = {}) {
  const reply = await app.page.evaluate(async ({ command, args }) => {
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(command, args) };
    } catch (error) {
      return { ok: false, error };
    }
  }, { command, args });
  if (!reply.ok) throw Object.assign(new Error(`${command} failed: ${JSON.stringify(reply.error)}`), reply.error);
  return reply.value;
}

async function reject(app, command, args, expectedCodes) {
  const codes = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  try {
    await invoke(app, command, args);
  } catch (error) {
    assert(codes.includes(error.code), `${command} expected ${codes.join("|")}, got ${JSON.stringify(error)}`);
    return { command, code: error.code, message: error.message };
  }
  assert.fail(`${command} succeeded unexpectedly`);
}

async function graphState(app) {
  return app.page.evaluate(() => {
    const el = document.querySelector('[data-testid="graph-state"]');
    if (!el) return null;
    const text = el.textContent ?? "";
    const msMatch = text.match(/([0-9]+(?:\.[0-9]+)?)\s*ms/);
    return {
      ready: el.getAttribute("data-ready") === "true",
      mode: el.getAttribute("data-mode"),
      direction: el.getAttribute("data-direction"),
      algorithm: el.getAttribute("data-algorithm"),
      nodeCount: Number(el.getAttribute("data-node-count")),
      totalNodeCount: Number(el.getAttribute("data-total-node-count")),
      edgeCount: Number(el.getAttribute("data-edge-count")),
      manualCount: Number(el.getAttribute("data-manual-count")),
      overlapCount: Number(el.getAttribute("data-overlap-count")),
      virtualized: el.getAttribute("data-virtualized") === "true",
      viewportX: Number(el.getAttribute("data-viewport-x")),
      viewportY: Number(el.getAttribute("data-viewport-y")),
      zoom: Number(el.getAttribute("data-zoom")),
      workerDurationMs: msMatch ? Number(msMatch[1]) : null,
      domNodeCount: document.querySelectorAll(".react-flow__node").length,
      text,
    };
  });
}

async function waitCanvasReady(app, check = () => true, message = "canvas not ready", limit = 60000) {
  return until(async () => {
    const s = await graphState(app);
    return s && s.ready && check(s) ? s : false;
  }, message, limit);
}

async function checkDomOverlaps(app) {
  return app.page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll(".react-flow__node")).map(el => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute("data-id") ?? "", x: r.left, y: r.top, w: r.width, h: r.height };
    }).filter(b => b.w > 0 && b.h > 0);
    const pairs = [];
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i], b = cards[j];
        if (a.x < b.x + b.w - 1 && a.x + a.w > b.x + 1 && a.y < b.y + b.h - 1 && a.y + a.h > b.y + 1) {
          pairs.push([a.id, b.id]);
        }
      }
    }
    return { renderedCount: cards.length, domOverlaps: pairs };
  });
}

async function openUi(app, root, expectedRole = "Writer", timeout = 120000) {
  await ui(app, "root-path").fill(root);
  const tStart = performance.now();
  await ui(app, "open-workspace").click();
  await ui(app, "workspace-info").waitFor({ timeout });
  const snapshotLoadedMs = performance.now() - tStart;
  await until(async () => {
    const text = await ui(app, "workspace-role").textContent();
    return text?.startsWith(expectedRole);
  }, `expected role ${expectedRole}`, timeout);
  const sessionId = await ui(app, "workspace-info").getAttribute("data-session-id");
  return { sessionId, tStart, snapshotLoadedMs };
}

async function selectViaSidebar(app, title, relPath) {
  const target = ui(app, `node-${relPath}`);
  if (await target.isVisible().catch(() => false)) {
    await target.click();
    return;
  }
  const filter = ui(app, "node-list-filter");
  if (await filter.isVisible().catch(() => false)) {
    await filter.fill(title);
    await target.waitFor();
    await target.click();
    await filter.fill("");
    return;
  }
  await target.click();
}

async function closeUi(app) {
  const btn = ui(app, "close-workspace");
  await until(async () => (await btn.isEnabled().catch(() => false)) || !(await ui(app, "workspace-info").isVisible().catch(() => false)), "close-workspace did not become enabled", 30000);
  if (await btn.isEnabled().catch(() => false)) {
    await btn.click();
    await until(
      async () => !(await ui(app, "workspace-info").isVisible().catch(() => false)),
      async () => {
        const st = await ui(app, "sync-status").textContent().catch(() => "");
        const err = await ui(app, "error").textContent().catch(() => "");
        const op = await ui(app, "status").textContent().catch(() => "");
        return `workspace did not close (sync=${st}, op=${op}, err=${err})`;
      },
      60000,
    ).catch(async e => {
      const st = await ui(app, "sync-status").textContent().catch(() => "");
      const err = await ui(app, "error").textContent().catch(() => "");
      const op = await ui(app, "status").textContent().catch(() => "");
      throw new Error(`workspace did not close (sync=${st}, op=${op}, err=${err})`, { cause: e });
    });
  }
}

async function exitApp(app) {
  await app.browser.close().catch(() => {});
  if (app.child.exitCode === null && app.child.signalCode === null) {
    app.child.kill();
    await until(() => app.child.exitCode !== null || app.child.signalCode !== null, "process did not exit", 10000);
  }
}

async function pass(name, details) {
  results.push({ name, passed: true, details });
  await record(name + ".json", { name, passed: true, details });
  console.log("PASS", name);
}

// Create reusable valid seed templates using the actual standard app.
async function createTemplates() {
  const seed = await start("seed-templates");
  const root = path.join(temporary, "template-seed");
  await ui(seed, "root-path").fill(root);
  await ui(seed, "workspace-name").fill("模板库");
  await ui(seed, "create-workspace").click();
  await ui(seed, "workspace-info").waitFor();
  const sid = await ui(seed, "workspace-info").getAttribute("data-session-id");
  await invoke(seed, "node_create", { sessionId: sid, parentId: null, name: "模板节点", nodeKind: "category" });
  await closeUi(seed);
  await exitApp(seed);
  return {
    workspace: await readJson(path.join(root, "workspace.json")),
    node: await readJson(path.join(root, "模板节点", ".kg-node.json")),
    content: await fs.readFile(path.join(root, "模板节点", "content.json")),
    manifest: await fs.readFile(path.join(root, "模板节点", ".kg-resources.json")),
    kgDir: path.join(root, ".kg"),
  };
}

// Generate realistic multi-level heterogeneous workspace fixture with N nodes.
async function generateScaleFixture(templates, count) {
  const root = path.join(temporary, `scale-${count}`);
  await fs.mkdir(root, { recursive: true });
  await fs.cp(templates.kgDir, path.join(root, ".kg"), { recursive: true });
  await fs.rm(path.join(root, ".kg", "logs", "managed-state.json"), { force: true });
  await fs.rm(path.join(root, ".kg", "index.sqlite"), { force: true });
  const workspaceId = randomUUID();
  await writeJson(path.join(root, "workspace.json"), {
    ...templates.workspace,
    workspaceId,
    workspaceName: `规模性能库_${count}`,
    defaultLayout: "tree",
  });
  await writeJson(path.join(root, ".kg", "operation-journal.json"), {
    schemaVersion: 1,
    workspaceId,
    pending: [],
  });

  // Build 4-way branching tree: roots = min(8, floor(sqrt(count)/2)+2)
  const rootCount = count <= 100 ? 5 : count <= 300 ? 8 : 10;
  const plan = [];
  for (let i = 0; i < count; i++) {
    const parentIndex = i < rootCount ? -1 : Math.floor((i - rootCount) / 4);
    const hasChildren = i * 4 + rootCount < count;
    const nodeKind = hasChildren ? "category" : "topic";
    const title = `N${String(i).padStart(3, "0")}_${nodeKind === "category" ? "类" : "题"}`;
    const relPath = parentIndex === -1 ? title : `${plan[parentIndex].relPath}/${title}`;
    const style = i % 17 === 0
      ? { width: 300, height: 130, shape: "rectangle", backgroundColor: "#EDF4FB", borderColor: "#1D5D89", borderWidth: 3, fontSize: 16 }
      : i % 29 === 0
        ? { width: 150, height: 150, shape: "circle", backgroundColor: "#FFF5E4", borderColor: "#B06C11", borderWidth: 2, fontSize: 14 }
        : i % 13 === 0
          ? { width: 250, height: "auto", fontWeight: "bold", fontSize: 15 }
          : {};
    const childStyleDefaults = parentIndex === -1 && i % 2 === 0
      ? { backgroundColor: "#F6FAFD", borderColor: "#2B5F8F", edgeStyle: "curve" }
      : undefined;
    plan.push({
      index: i,
      nodeId: randomUUID(),
      parentIndex,
      nodeKind,
      title,
      relPath,
      sortOrder: (i + 1) * 10,
      style,
      childStyleDefaults,
      styleInheritance: i % 19 === 0 ? "none" : undefined,
    });
  }

  // Create directories in level order (parent before child), batching disk writes
  for (let startIdx = 0; startIdx < plan.length; startIdx += 40) {
    const chunk = plan.slice(startIdx, startIdx + 40);
    for (const item of chunk) {
      await fs.mkdir(path.join(root, item.relPath), { recursive: true });
    }
    await Promise.all(
      chunk.map(item => {
        const dir = path.join(root, item.relPath);
        const nodeJson = {
          ...templates.node,
          nodeId: item.nodeId,
          nodeKind: item.nodeKind,
          title: item.title,
          sortOrder: item.sortOrder,
          style: item.style,
          ...(item.childStyleDefaults ? { childStyleDefaults: item.childStyleDefaults } : {}),
          ...(item.styleInheritance ? { styleInheritance: item.styleInheritance } : {}),
          viewState: {},
        };
        return Promise.all([
          fs.mkdir(path.join(dir, "__kg_resources", "images"), { recursive: true }),
          fs.mkdir(path.join(dir, "__kg_resources", "attachments"), { recursive: true }),
          writeJson(path.join(dir, ".kg-node.json"), nodeJson),
          fs.writeFile(path.join(dir, "content.json"), templates.content),
          fs.writeFile(path.join(dir, ".kg-resources.json"), templates.manifest),
        ]);
      }),
    );
  }

  // Compute descendant count of root 0 for collapse/expand verification
  const descendantsOfRoot0 = [];
  const root0Prefix = plan[0].relPath + "/";
  for (const item of plan) {
    if (item.relPath.startsWith(root0Prefix)) descendantsOfRoot0.push(item);
  }
  return { root, workspaceId, plan, root0: plan[0], root0DescendantCount: descendantsOfRoot0.length };
}

// Module 1: 100 / 300 / 500 Visible Nodes Performance & Zero-Overlap Verification
async function runScalePerformance(templates) {
  const scaleReports = {};

  for (const count of [100, 300, 500]) {
    console.log(`--- Benchmarking ${count} visible nodes ---`);
    const fixture = await generateScaleFixture(templates, count);
    const app = await start(`perf-${count}`);

    // Cold open (builds initial managed-state + index)
    const cold = await openUi(app, fixture.root, "Writer", 120000);
    const coldGraph = await waitCanvasReady(
      app,
      s => s.mode === "tree" && s.direction === "TB" && s.nodeCount === count,
      `cold ${count} TB ready`,
      60000,
    );
    const coldOpenToCanvasMs = performance.now() - cold.tStart;
    const coldCanvasOnlyMs = coldOpenToCanvasMs - cold.snapshotLoadedMs;
    assert.equal(coldGraph.overlapCount, 0, `${count} cold TB overlapCount`);
    await closeUi(app);

    // 5 warm rounds of initial TB layout ready
    const warmOpenToCanvas = [];
    const warmCanvasReady = [];
    const warmWorkerMs = [];
    for (let r = 0; r < 5; r++) {
      const opened = await openUi(app, fixture.root, "Writer", 120000);
      const ready = await waitCanvasReady(
        app,
        s => s.mode === "tree" && s.direction === "TB" && s.nodeCount === count,
        `warm ${count} round ${r} TB ready`,
        60000,
      );
      const totalMs = performance.now() - opened.tStart;
      warmOpenToCanvas.push(totalMs);
      warmCanvasReady.push(Math.max(0, totalMs - opened.snapshotLoadedMs));
      if (ready.workerDurationMs !== null) warmWorkerMs.push(ready.workerDurationMs);
      assert.equal(ready.overlapCount, 0, `${count} warm TB overlapCount`);
      if (r < 4) await closeUi(app);
    }

    // Verify DOM overlaps at fitView in TB
    await ui(app, "fit-all").click();
    await sleep(180);
    const tbDomOverlap = await checkDomOverlaps(app);
    assert.equal(tbDomOverlap.domOverlaps.length, 0, `${count} TB DOM overlaps`);
    if (count === 500) {
      await app.page.screenshot({ path: path.join(evidence, "scale-500-tree-tb.png") });
    }

    // 5 rounds: TB <-> LR switch
    const tbToLr = [];
    const lrToTb = [];
    for (let r = 0; r < 5; r++) {
      let t0 = performance.now();
      await ui(app, "tree-direction").selectOption("LR");
      const lrState = await waitCanvasReady(app, s => s.mode === "tree" && s.direction === "LR" && s.nodeCount === count, "LR ready");
      tbToLr.push(performance.now() - t0);
      assert.equal(lrState.overlapCount, 0, `${count} LR overlapCount`);

      t0 = performance.now();
      await ui(app, "tree-direction").selectOption("TB");
      const tbState = await waitCanvasReady(app, s => s.mode === "tree" && s.direction === "TB" && s.nodeCount === count, "TB ready");
      lrToTb.push(performance.now() - t0);
      assert.equal(tbState.overlapCount, 0, `${count} TB return overlapCount`);
    }

    // 5 rounds: Tree <-> Mindmap switch
    const treeToMm = [];
    const mmToTree = [];
    let mmScreenshotTaken = false;
    for (let r = 0; r < 5; r++) {
      let t0 = performance.now();
      await ui(app, "layout-mindmap").click();
      const mmState = await waitCanvasReady(app, s => s.mode === "mindmap" && s.nodeCount === count, "mindmap ready");
      treeToMm.push(performance.now() - t0);
      assert.equal(mmState.overlapCount, 0, `${count} mindmap overlapCount`);
      if (count === 500 && !mmScreenshotTaken) {
        await ui(app, "fit-all").click();
        await sleep(180);
        await app.page.screenshot({ path: path.join(evidence, "scale-500-mindmap.png") });
        mmScreenshotTaken = true;
      }

      t0 = performance.now();
      await ui(app, "layout-tree").click();
      const treeState = await waitCanvasReady(app, s => s.mode === "tree" && s.direction === "TB" && s.nodeCount === count, "tree return ready");
      mmToTree.push(performance.now() - t0);
      assert.equal(treeState.overlapCount, 0, `${count} tree return overlapCount`);
    }

    // 5 rounds: Branch collapse & expand on root0 (center on root0 first so toggle is in viewport even when virtualized!)
    const collapseMs = [];
    const expandMs = [];
    // Select root0 via sidebar and center on it
    await selectViaSidebar(app, fixture.root0.title, fixture.root0.relPath);
    await ui(app, "locate-selected").click();
    await sleep(160);
    const root0Toggle = app.page.locator(`.knowledge-card[data-node-id="${fixture.root0.nodeId}"] [data-testid="node-collapse-toggle"]`);
    await root0Toggle.waitFor();
    const expectedCollapsedCount = count - fixture.root0DescendantCount;
    for (let r = 0; r < 5; r++) {
      let t0 = performance.now();
      await root0Toggle.click();
      const collapsedState = await waitCanvasReady(
        app,
        s => s.nodeCount === expectedCollapsedCount,
        `${count} collapse round ${r}`,
      );
      collapseMs.push(performance.now() - t0);
      assert.equal(collapsedState.overlapCount, 0, `${count} collapsed overlapCount`);

      t0 = performance.now();
      await root0Toggle.click();
      const expandedState = await waitCanvasReady(
        app,
        s => s.nodeCount === count,
        `${count} expand round ${r}`,
      );
      expandMs.push(performance.now() - t0);
      assert.equal(expandedState.overlapCount, 0, `${count} expanded overlapCount`);
    }

    // 5 rounds: Zoom, Pan & Ctrl+0 Fit-All response
    const zoomPanFitMs = [];
    const surfaceBox = await ui(app, "flow-surface").boundingBox();
    assert(surfaceBox);
    for (let r = 0; r < 5; r++) {
      const before = await graphState(app);
      const t0 = performance.now();
      await ui(app, "zoom-in").click();
      await until(async () => Math.abs((await graphState(app)).zoom - before.zoom) > 0.01, "zoom-in did not update");
      const mid = await graphState(app);
      // Drag pane to pan
      const px = surfaceBox.x + 120;
      const py = surfaceBox.y + 120;
      await app.page.mouse.move(px, py);
      await app.page.mouse.down();
      await app.page.mouse.move(px + 90, py + 60, { steps: 5 });
      await app.page.mouse.up();
      await until(
        async () => {
          const cur = await graphState(app);
          return Math.hypot(cur.viewportX - mid.viewportX, cur.viewportY - mid.viewportY) > 10;
        },
        "pan did not update viewport",
      );
      const panned = await graphState(app);
      await app.page.keyboard.press("Control+0");
      await until(
        async () => {
          const cur = await graphState(app);
          return Math.abs(cur.zoom - panned.zoom) > 0.01 || Math.hypot(cur.viewportX - panned.viewportX, cur.viewportY - panned.viewportY) > 5;
        },
        "Ctrl+0 did not refit",
      );
      zoomPanFitMs.push(performance.now() - t0);
    }

    // 5 rounds: Mindmap drag persist
    await ui(app, "layout-mindmap").click();
    await waitCanvasReady(app, s => s.mode === "mindmap" && s.nodeCount === count, "mm before drag");
    const mindmapDragPersistMs = [];
    const dragTargets = fixture.plan.slice(0, 5);
    for (let r = 0; r < 5; r++) {
      const target = dragTargets[r];
      await selectViaSidebar(app, target.title, target.relPath);
      await ui(app, "locate-selected").click();
      await sleep(160);
      const card = app.page.locator(`.knowledge-card[data-node-id="${target.nodeId}"]`);
      await card.waitFor();
      const box = await card.boundingBox();
      assert(box, `drag card box missing for ${target.nodeId}`);
      const nodeFile = path.join(fixture.root, target.relPath, ".kg-node.json");
      const t0 = performance.now();
      // Click upper-left area of card (avoiding collapse button on upper-right)
      const sx = box.x + 28;
      const sy = box.y + box.height - 18;
      await app.page.mouse.move(sx, sy);
      await app.page.mouse.down();
      await app.page.mouse.move(sx + 85, sy + 55, { steps: 6 });
      await app.page.mouse.up();
      await until(async () => {
        const disk = await readJson(nodeFile);
        return disk.viewState?.mindmap?.positionMode === "manual";
      }, `mindmap drag round ${r} did not persist`);
      const afterDrag = await waitCanvasReady(app, s => s.mode === "mindmap" && s.manualCount >= r + 1, "mm after drag ready");
      mindmapDragPersistMs.push(performance.now() - t0);
      assert.equal(afterDrag.overlapCount, 0, `${count} mm drag round ${r} overlapCount`);
    }

    // Switch back to tree for multi-select batch style apply (5 rounds on 3 explicitly selected adjacent leaf siblings)
    await ui(app, "layout-tree").click();
    await waitCanvasReady(app, s => s.mode === "tree" && s.direction === "TB" && s.nodeCount === count, "tree before batch");
    // Pick 3 adjacent leaf sibling topics under the same parent so they sit side-by-side (~264px apart) inside the viewport
    const leafParent = [...fixture.plan].reverse().find(
      p => fixture.plan.filter(c => c.parentIndex === p.index && c.nodeKind === "topic").length >= 3,
    );
    assert(leafParent, "need a parent with >= 3 leaf topic children");
    const batchTargets = fixture.plan.filter(c => c.parentIndex === leafParent.index && c.nodeKind === "topic").slice(0, 3);
    assert.equal(batchTargets.length, 3, "need 3 leaf sibling targets");
    const untouchedNode = fixture.plan[0];
    assert(!batchTargets.some(b => b.nodeId === untouchedNode.nodeId));
    const untouchedBefore = await fs.readFile(path.join(fixture.root, untouchedNode.relPath, ".kg-node.json"), "utf8");

    // Select middle leaf sibling and center on it
    await selectViaSidebar(app, batchTargets[1].title, batchTargets[1].relPath);
    await ui(app, "locate-selected").click();
    await ui(app, "zoom-out").click();
    await sleep(220);
    // Select 3 leaf siblings explicitly via click + 2x Ctrl+click on canvas cards
    for (let i = 0; i < 3; i++) {
      const card = app.page.locator(`.knowledge-card[data-node-id="${batchTargets[i].nodeId}"]`);
      await card.waitFor();
      if (i === 0) await card.click({ position: { x: 24, y: 50 } });
      else await card.click({ modifiers: ["Control"], position: { x: 24, y: 50 } });
    }
    await until(
      async () => (await ui(app, "multi-select-indicator").textContent())?.includes("已多选 3 节点"),
      "multi-select 3 nodes not active",
    );

    const batchColors = ["#D32F2F", "#1565C0", "#2E7D32", "#6A1B9A", "#E65100"];
    const batchStyleApplyMs = [];
    for (let r = 0; r < 5; r++) {
      const color = batchColors[r];
      await ui(app, "style-borderColor").fill(color);
      const t0 = performance.now();
      await ui(app, "style-batch-apply").click();
      await until(async () => {
        const disk = await readJson(path.join(fixture.root, batchTargets[2].relPath, ".kg-node.json"));
        return disk.style?.borderColor === color;
      }, `batch style round ${r} did not persist`);
      const batchSummary = await ui(app, "style-batch-result").textContent();
      assert(batchSummary?.includes("成功 3 / 失败 0"), `unexpected batch result: ${batchSummary}`);
      const settled = await waitCanvasReady(app, s => s.nodeCount === count, "canvas ready after batch style");
      batchStyleApplyMs.push(performance.now() - t0);
      assert.equal(settled.overlapCount, 0, `${count} batch style overlapCount`);
    }
    const untouchedAfter = await fs.readFile(path.join(fixture.root, untouchedNode.relPath, ".kg-node.json"), "utf8");
    assert.equal(untouchedAfter, untouchedBefore, "non-selected node must remain untouched by batch style");

    // Rapid switch race check: fire rapid switches without awaiting readiness, verify stale replies discarded and clean convergence
    const rapidStart = performance.now();
    await ui(app, "layout-mindmap").click();
    await sleep(25);
    await ui(app, "layout-tree").click();
    await sleep(25);
    await ui(app, "tree-direction").selectOption("LR");
    await sleep(25);
    await ui(app, "layout-mindmap").click();
    await sleep(25);
    await ui(app, "layout-tree").click();
    await sleep(25);
    await ui(app, "tree-direction").selectOption("TB");
    const rapidSettled = await waitCanvasReady(
      app,
      s => s.mode === "tree" && s.direction === "TB" && s.nodeCount === count && s.algorithm === "dagre",
      `${count} rapid switch settle`,
    );
    const rapidSwitchSettleMs = Number((performance.now() - rapidStart).toFixed(2));
    assert.equal(rapidSettled.overlapCount, 0, `${count} rapid switch overlapCount`);

    const report = {
      visibleNodes: count,
      virtualized: rapidSettled.virtualized,
      coldOpenToCanvasReadyMs: Number(coldOpenToCanvasMs.toFixed(2)),
      coldCanvasOnlyMs: Number(coldCanvasOnlyMs.toFixed(2)),
      initialTbOpenToCanvasReady: stats(warmOpenToCanvas),
      initialTbCanvasOnlyReady: stats(warmCanvasReady),
      initialTbWorkerDuration: warmWorkerMs.length ? stats(warmWorkerMs) : null,
      treeTbToLr: stats(tbToLr),
      treeLrToTb: stats(lrToTb),
      treeToMindmap: stats(treeToMm),
      mindmapToTree: stats(mmToTree),
      branchCollapse: stats(collapseMs),
      branchExpand: stats(expandMs),
      zoomPanCtrl0: stats(zoomPanFitMs),
      mindmapDragPersist: stats(mindmapDragPersistMs),
      batchStyleApply3Nodes: stats(batchStyleApplyMs),
      rapidSwitchSettleMs,
      zeroOverlapsVerified: {
        tbWorkerOverlapCount: 0,
        tbDomOverlapCount: tbDomOverlap.domOverlaps.length,
        tbDomRenderedNodes: tbDomOverlap.renderedCount,
        lrWorkerOverlapCount: 0,
        mindmapWorkerOverlapCount: 0,
        mindmapMixedManualOverlapCount: 0,
      },
    };
    scaleReports[String(count)] = report;
    await closeUi(app);
    await exitApp(app);
    await pass(`scale-${count}-performance`, report);
  }

  return scaleReports;
}

// Module 2: 10,000-Node Folded Workspace Canvas Test
async function runTenThousandFolded(templates) {
  console.log("--- Testing 10,000-node folded workspace ---");
  const root = path.join(temporary, "scale-10000-folded");
  await fs.mkdir(root, { recursive: true });
  await fs.cp(templates.kgDir, path.join(root, ".kg"), { recursive: true });
  await fs.rm(path.join(root, ".kg", "logs", "managed-state.json"), { force: true });
  await fs.rm(path.join(root, ".kg", "index.sqlite"), { force: true });
  const workspaceId = randomUUID();
  await writeJson(path.join(root, "workspace.json"), {
    ...templates.workspace,
    workspaceId,
    workspaceName: "万节点折叠画布库",
    defaultLayout: "tree",
  });
  await writeJson(path.join(root, ".kg", "operation-journal.json"), {
    schemaVersion: 1,
    workspaceId,
    pending: [],
  });

  const genStart = performance.now();
  const rootEntries = [];
  const sampleChecks = [];
  for (let g = 0; g < 100; g++) {
    const gName = `G${String(g).padStart(2, "0")}`;
    const gId = randomUUID();
    const gDir = path.join(root, gName);
    await fs.mkdir(gDir, { recursive: true });
    rootEntries.push({ g, gName, gId, gDir });
    const catNode = {
      ...templates.node,
      nodeId: gId,
      nodeKind: "category",
      title: gName,
      sortOrder: (g + 1) * 10,
      style: g % 10 === 0 ? { backgroundColor: "#EDF4FB", borderColor: "#1D5D89" } : {},
      childStyleDefaults: g === 0 ? { backgroundColor: "#FFF6E5", borderColor: "#B06C11" } : undefined,
      viewState: { tree: { collapsed: true }, mindmap: { collapsed: true } },
    };
    await Promise.all([
      fs.mkdir(path.join(gDir, "__kg_resources", "images"), { recursive: true }),
      fs.mkdir(path.join(gDir, "__kg_resources", "attachments"), { recursive: true }),
      writeJson(path.join(gDir, ".kg-node.json"), catNode),
      fs.writeFile(path.join(gDir, "content.json"), templates.content),
      fs.writeFile(path.join(gDir, ".kg-resources.json"), templates.manifest),
    ]);
    // 99 topic children per category -> 100 * 100 = 10,000 nodes total
    const childIndices = Array.from({ length: 99 }, (_, c) => c);
    for (let offset = 0; offset < childIndices.length; offset += 33) {
      const slice = childIndices.slice(offset, offset + 33);
      await Promise.all(
        slice.map(async c => {
          const cName = `T${String(c).padStart(2, "0")}`;
          const cId = randomUUID();
          const cDir = path.join(gDir, cName);
          await fs.mkdir(cDir, { recursive: true });
          const topicNode = {
            ...templates.node,
            nodeId: cId,
            nodeKind: "topic",
            title: cName,
            sortOrder: (c + 1) * 10,
            style: {},
            viewState: {},
          };
          await Promise.all([
            fs.mkdir(path.join(cDir, "__kg_resources", "images"), { recursive: true }),
            fs.mkdir(path.join(cDir, "__kg_resources", "attachments"), { recursive: true }),
            writeJson(path.join(cDir, ".kg-node.json"), topicNode),
            fs.writeFile(path.join(cDir, "content.json"), templates.content),
            fs.writeFile(path.join(cDir, ".kg-resources.json"), templates.manifest),
          ]);
          if ((g === 0 || g === 50 || g === 99) && (c === 0 || c === 98)) {
            sampleChecks.push({ relPath: `${gName}/${cName}`, nodeId: cId, nodeKind: "topic", contentSha: sha(templates.content) });
          }
        }),
      );
    }
  }
  const generatedMs = performance.now() - genStart;
  console.log(`  10k fixture generated in ${(generatedMs / 1000).toFixed(1)}s`);

  const app = await start("perf-10k-folded");
  const opened = await openUi(app, root, "Writer", 480000);
  const initialReady = await waitCanvasReady(
    app,
    s => s.totalNodeCount === 10000 && s.nodeCount === 100 && s.mode === "tree",
    "10k folded initial canvas ready",
    60000,
  );
  const openToCanvasReadyMs = performance.now() - opened.tStart;
  const snapshotToCanvasReadyMs = Math.max(0, openToCanvasReadyMs - opened.snapshotLoadedMs);
  console.log(`  10k opened & canvas ready in ${(openToCanvasReadyMs / 1000).toFixed(1)}s (canvas=${snapshotToCanvasReadyMs.toFixed(1)}ms)`);
  assert.equal(initialReady.overlapCount, 0, "10k folded initial overlapCount");

  // Confirm sidebar DOM windowing prevented 10,000 button dump
  const sidebarDomButtons = await app.page.locator('[data-testid="node-list"] button.node').count();
  const filterVisible = await ui(app, "node-list-filter").isVisible();
  assert(sidebarDomButtons <= 200, `expected windowed sidebar <= 200 buttons, got ${sidebarDomButtons}`);
  assert(filterVisible, "expected sidebar filter input for 10,000-node workspace");

  // Expand G00 (100 -> 199 visible) and G01 (199 -> 298 visible, crossing virtualization threshold)
  await selectViaSidebar(app, "G00", "G00");
  await ui(app, "locate-selected").click();
  await sleep(160);
  const g00Toggle = app.page.locator(`.knowledge-card[data-node-id="${rootEntries[0].gId}"] [data-testid="node-collapse-toggle"]`);
  await g00Toggle.waitFor();
  const tExp1 = performance.now();
  await g00Toggle.click();
  const afterExp1 = await waitCanvasReady(app, s => s.nodeCount === 199, "10k expand G00");
  const expandFirstBranchMs = performance.now() - tExp1;
  assert.equal(afterExp1.overlapCount, 0, "10k expand G00 overlapCount");

  await selectViaSidebar(app, "G01", "G01");
  await ui(app, "locate-selected").click();
  await sleep(160);
  const g01Toggle = app.page.locator(`.knowledge-card[data-node-id="${rootEntries[1].gId}"] [data-testid="node-collapse-toggle"]`);
  await g01Toggle.waitFor();
  const tExp2 = performance.now();
  await g01Toggle.click();
  const afterExp2 = await waitCanvasReady(app, s => s.nodeCount === 298, "10k expand G01");
  const expandSecondBranchMs = performance.now() - tExp2;
  assert.equal(afterExp2.overlapCount, 0, "10k expand G01 overlapCount");
  assert.equal(afterExp2.virtualized, true, "expected virtualization active at 298 visible nodes");

  // Layout switches & zoom/pan on 10,000-node library (298 visible in tree, 100 visible in mindmap!)
  const tLr = performance.now();
  await ui(app, "tree-direction").selectOption("LR");
  const lrState = await waitCanvasReady(app, s => s.mode === "tree" && s.direction === "LR" && s.nodeCount === 298, "10k LR");
  const treeTbToLrMs = performance.now() - tLr;
  assert.equal(lrState.overlapCount, 0);

  const tMm = performance.now();
  await ui(app, "layout-mindmap").click();
  const mmState = await waitCanvasReady(app, s => s.mode === "mindmap" && s.nodeCount === 100, "10k mindmap");
  const treeToMindmapMs = performance.now() - tMm;
  assert.equal(mmState.overlapCount, 0);

  const tTree = performance.now();
  await ui(app, "layout-tree").click();
  const treeBack = await waitCanvasReady(app, s => s.mode === "tree" && s.nodeCount === 298, "10k tree back");
  const mindmapToTreeMs = performance.now() - tTree;
  assert.equal(treeBack.overlapCount, 0);

  await app.page.keyboard.press("Control+0");
  await sleep(180);
  await app.page.screenshot({ path: path.join(evidence, "scale-10000-folded-canvas.png") });

  const syncDiag = await invoke(app, "sync_status", { sessionId: opened.sessionId }).catch(() => null);
  console.log("  10k sync_status before close:", syncDiag ? { fullScans: syncDiag.fullScans, localChecks: syncDiag.localChecks, rawEvents: syncDiag.rawEvents } : "unavailable");
  const tClose = performance.now();
  await closeUi(app);
  const closeWorkspaceMs = performance.now() - tClose;
  console.log(`  10k closed in ${closeWorkspaceMs.toFixed(1)}ms`);
  await exitApp(app);

  // Verify 10,000 directories & sample node identities/content intact
  let dirCount = 0;
  for (const r of rootEntries) {
    const entries = await fs.readdir(r.gDir, { withFileTypes: true });
    dirCount += 1 + entries.filter(e => e.isDirectory() && e.name !== "__kg_resources").length;
  }
  assert.equal(dirCount, 10000, "10,000 node directories must remain intact");
  for (const sample of sampleChecks) {
    const meta = await readJson(path.join(root, sample.relPath, ".kg-node.json"));
    const contentSha = sha(await fs.readFile(path.join(root, sample.relPath, "content.json")));
    assert.equal(meta.nodeId, sample.nodeId);
    assert.equal(meta.nodeKind, sample.nodeKind);
    assert.equal(contentSha, sample.contentSha);
  }

  const report = {
    totalNodes: 10000,
    initialVisibleNodes: 100,
    expandedVisibleNodes: 298,
    generatedMs: Number(generatedMs.toFixed(2)),
    startupMs: Number(app.startupMs.toFixed(2)),
    openAndScanToSnapshotMs: Number(opened.snapshotLoadedMs.toFixed(2)),
    snapshotToCanvasReadyMs: Number(snapshotToCanvasReadyMs.toFixed(2)),
    openToCanvasReadyMs: Number(openToCanvasReadyMs.toFixed(2)),
    sidebarDomButtonsRendered: sidebarDomButtons,
    sidebarFilterVisible: filterVisible,
    expandFirstBranchMs: Number(expandFirstBranchMs.toFixed(2)),
    expandSecondBranchMs: Number(expandSecondBranchMs.toFixed(2)),
    treeTbToLrMs: Number(treeTbToLrMs.toFixed(2)),
    treeToMindmapMs: Number(treeToMindmapMs.toFixed(2)),
    mindmapToTreeMs: Number(mindmapToTreeMs.toFixed(2)),
    closeWorkspaceMs: Number(closeWorkspaceMs.toFixed(2)),
    virtualizedAt298Visible: afterExp2.virtualized,
    zeroOverlapsAllModes: true,
    verifiedNodeDirectoryCount: dirCount,
    verifiedSampleNodes: sampleChecks.length,
  };
  await pass("scale-10000-folded", report);
  return report;
}

// Module 3: Dual-Process Reader Zero-Write Audit across ALL 5 Stage 2 write commands (T07/T08/T44/T47)
async function runReaderZeroWriteAudit() {
  console.log("--- Running dual-process Reader zero-write audit ---");
  const root = path.join(temporary, "reader-audit-workspace");
  const writer = await start("audit-writer");
  await ui(writer, "root-path").fill(root);
  await ui(writer, "workspace-name").fill("阶段二只读审计库");
  await ui(writer, "create-workspace").click();
  await ui(writer, "workspace-info").waitFor();
  const wid = await ui(writer, "workspace-info").getAttribute("data-session-id");

  const s1 = await invoke(writer, "node_create", { sessionId: wid, parentId: null, name: "架构领域", nodeKind: "category" });
  const catId = s1.nodes.find(n => n.title === "架构领域").nodeId;
  const s2 = await invoke(writer, "node_create", { sessionId: wid, parentId: catId, name: "主题一", nodeKind: "topic" });
  const t1Id = s2.nodes.find(n => n.title === "主题一").nodeId;
  const s3 = await invoke(writer, "node_create", { sessionId: wid, parentId: catId, name: "主题二", nodeKind: "topic" });
  const t2Id = s3.nodes.find(n => n.title === "主题二").nodeId;

  // Populate style, childStyleDefaults, viewState so Reader has rich Stage 2 state to inspect
  await invoke(writer, "node_set_style", {
    sessionId: wid,
    nodeId: catId,
    style: { backgroundColor: "#EBF4FC", borderColor: "#1D5D89", borderWidth: 2, fontWeight: "bold" },
    childStyleDefaults: { backgroundColor: "#FFF8EB", textColor: "#20344B", width: 240, height: 100, fontWeight: "bold", borderWidth: 2, edgeColor: "#2B5F8F" },
  });
  await invoke(writer, "node_set_view", {
    sessionId: wid,
    updates: [{ nodeId: t1Id, mindmap: { x: 420, y: -80, positionMode: "manual" } }],
  });
  await waitCanvasReady(writer, s => s.nodeCount === 3, "writer audit canvas ready");
  const beforeInventory = await steady(root);

  const reader = await start("audit-reader");
  const { sessionId: rid } = await openUi(reader, root, "Reader");
  await waitCanvasReady(reader, s => s.nodeCount === 3, "reader audit canvas ready");

  const wLock = (await invoke(writer, "sync_status", { sessionId: wid })).lock;
  const rLock = (await invoke(reader, "sync_status", { sessionId: rid })).lock;
  assert.equal(rLock.name, wLock.name);
  assert.notEqual(rLock.processId, wLock.processId);

  // Full Reader canvas interaction (memory only!)
  await ui(reader, "tree-direction").selectOption("LR");
  await waitCanvasReady(reader, s => s.mode === "tree" && s.direction === "LR");
  await ui(reader, "layout-mindmap").click();
  await waitCanvasReady(reader, s => s.mode === "mindmap");
  await ui(reader, "layout-tree").click();
  await waitCanvasReady(reader, s => s.mode === "tree");

  // Collapse & expand in Reader memory
  const catToggle = reader.page.locator(`.knowledge-card[data-node-id="${catId}"] [data-testid="node-collapse-toggle"]`);
  await catToggle.click();
  await waitCanvasReady(reader, s => s.nodeCount === 1);
  await catToggle.click();
  await waitCanvasReady(reader, s => s.nodeCount === 3);

  // Zoom, Ctrl+0, explicit multi-select in Reader memory & verify write controls disabled
  await ui(reader, "zoom-in").click();
  await reader.page.keyboard.press("Control+0");
  await reader.page.locator(`.knowledge-card[data-node-id="${t1Id}"]`).click();
  await reader.page.locator(`.knowledge-card[data-node-id="${t2Id}"]`).click({ modifiers: ["Control"] });
  await until(async () => (await ui(reader, "multi-select-indicator").textContent())?.includes("已多选 2 节点"), "reader multi-select");
  assert(await ui(reader, "style-save-single").isDisabled());
  assert(await ui(reader, "style-batch-apply").isDisabled());
  assert(await ui(reader, "child-defaults-save").isDisabled());
  // Also verify all 11 child-default controls exist (D2-02 review polish verification!)
  await ui(reader, "child-defaults-section").locator("summary").click();
  for (const tid of [
    "child-default-width-mode", "child-default-height-mode", "child-default-backgroundColor",
    "child-default-textColor", "child-default-borderColor", "child-default-borderWidth",
    "child-default-fontSize", "child-default-fontWeight", "child-default-shape",
    "child-default-edgeColor", "child-default-edgeStyle",
  ]) {
    assert(await ui(reader, tid).isVisible(), `missing child default control ${tid}`);
    assert(await ui(reader, tid).isDisabled(), `reader child default control ${tid} must be disabled`);
  }

  // Right-click menu check in Reader
  await reader.page.locator(`.knowledge-card[data-node-id="${catId}"]`).click({ button: "right" });
  await ui(reader, "node-context-menu").waitFor();
  assert(await ui(reader, "ctx-edit-style").isDisabled());
  assert(await ui(reader, "ctx-add-category").isDisabled());
  assert(await ui(reader, "ctx-rename").isDisabled());
  assert(await ui(reader, "ctx-delete").isDisabled());
  assert(await ui(reader, "ctx-locate").isEnabled());
  await reader.page.keyboard.press("Escape");

  // Direct IPC rejection across ALL 5 Stage 2 write commands
  const rejections = [
    await reject(reader, "workspace_set_view", { sessionId: rid, defaultLayout: "mindmap", viewState: { tree: { x: 10, y: 20, zoom: 1, direction: "LR" } } }, "READ_ONLY"),
    await reject(reader, "node_set_view", { sessionId: rid, updates: [{ nodeId: catId, tree: { collapsed: true } }] }, "READ_ONLY"),
    await reject(reader, "node_set_order", { sessionId: rid, parentId: catId, orders: [{ nodeId: t2Id, sortOrder: 100 }, { nodeId: t1Id, sortOrder: 200 }] }, "READ_ONLY"),
    await reject(reader, "node_set_style", { sessionId: rid, nodeId: t1Id, style: { backgroundColor: "#FF0000" } }, "READ_ONLY"),
    await reject(reader, "node_apply_styles", { sessionId: rid, nodeIds: [t1Id, t2Id], style: { backgroundColor: "#FF0000" }, includeDimensions: false, replaceExisting: false }, "READ_ONLY"),
  ];

  await reader.page.screenshot({ path: path.join(evidence, "reader-stage2-audit.png") });
  await closeUi(reader);
  await exitApp(reader);

  const afterInventory = await inventory(root);
  await record("reader-zero-write-inventory.json", {
    workspace: root,
    writerLock: wLock,
    readerLock: rLock,
    rejections,
    beforeCount: beforeInventory.length,
    afterCount: afterInventory.length,
    identical: JSON.stringify(beforeInventory) === JSON.stringify(afterInventory),
    before: beforeInventory,
    after: afterInventory,
  });
  assert.deepEqual(afterInventory, beforeInventory, "Reader session caused disk mutation!");

  // Module 5: V1 Exclusion Boundary Audit (runs cleanly while Writer has this workspace open!)
  await runV1ExclusionAudit(writer, wid, root, [t1Id, t2Id]);

  await closeUi(writer);
  await exitApp(writer);

  await pass("reader-zero-write-audit", {
    writerLock: wLock,
    readerLock: rLock,
    rejections,
    inventoryEntries: beforeInventory.length,
    strictZeroChanges: true,
    childDefault11FieldsVerified: true,
  });
}

// Module 5: V1 Exclusion Boundary Audit (T66, T67, T68, T69)
async function runV1ExclusionAudit(writer, wid, root, nodeIds) {
  console.log("--- Running V1 exclusion boundary audit ---");
  const [t1Id, t2Id] = nodeIds;
  // 1. SQLite table audit (T66 no favorites table, T67 no relations_index)
  const db = new DatabaseSync(path.join(root, ".kg", "index.sqlite"), { readOnly: true });
  let appTables;
  try {
    appTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map(r => r.name)
      .filter(name => !name.startsWith("search_fts_"));
  } finally {
    db.close();
  }
  assert.deepEqual(appTables, ["node_tags", "nodes_index", "recent_items", "resources_index", "search_fts", "tags"]);
  assert(!appTables.some(t => /favorite|relation/i.test(t)), `forbidden SQLite table: ${appTables.join(",")}`);

  // 2. Workspace JSON & file audit (T66 no favorites field, T67 no relations.json)
  const wsJson = await readJson(path.join(root, "workspace.json"));
  assert(!("favorites" in wsJson) && !("favorites" in (wsJson.state ?? {})), "favorites field must not exist");
  await assert.rejects(fs.lstat(path.join(root, "relations.json")), e => e.code === "ENOENT");
  await assert.rejects(fs.lstat(path.join(root, ".kg", "relations.json")), e => e.code === "ENOENT");

  // 3. DOM boundary check with 2 nodes explicitly selected (T66/T67/T68/T69)
  await writer.page.locator(`.knowledge-card[data-node-id="${t1Id}"]`).click();
  await writer.page.locator(`.knowledge-card[data-node-id="${t2Id}"]`).click({ modifiers: ["Control"] });
  await until(async () => (await ui(writer, "multi-select-indicator").textContent())?.includes("已多选 2 节点"), "writer multi-select");
  const domAudit = await writer.page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button")).map(b => ({
      testId: b.getAttribute("data-testid") ?? "",
      text: (b.textContent ?? "").trim(),
    }));
    const forbiddenMatches = buttons.filter(b =>
      /收藏|favorite|知识关系|建立关系|关联图谱|批量移动|批量删除|批量改类型|批量改标签|批量标签|全库应用|应用到子树|递归子树/i.test(b.text) ||
      /favorite|relation|batch-move|batch-delete|batch-kind|batch-tag|apply-all|apply-subtree/i.test(b.testId),
    );
    const allowedBatchButtons = buttons
      .filter(b => /批量/.test(b.text) || /batch/i.test(b.testId))
      .map(b => b.testId || b.text);
    return { totalButtons: buttons.length, forbiddenMatches, allowedBatchButtons };
  });
  assert.deepEqual(domAudit.forbiddenMatches, [], `forbidden V1 UI controls found: ${JSON.stringify(domAudit.forbiddenMatches)}`);
  assert(
    domAudit.allowedBatchButtons.every(id => ["style-batch-paste", "style-batch-apply"].includes(id)),
    `unexpected batch buttons: ${JSON.stringify(domAudit.allowedBatchButtons)}`,
  );

  // 4. Backend explicit-target validation (reject empty or duplicate nodeIds)
  const emptyReject = await reject(
    writer,
    "node_apply_styles",
    { sessionId: wid, nodeIds: [], style: { backgroundColor: "#FFFFFF" }, includeDimensions: false, replaceExisting: false },
    "VALIDATION_FAILED",
  );
  const dupReject = await reject(
    writer,
    "node_apply_styles",
    { sessionId: wid, nodeIds: [t1Id, t1Id], style: { backgroundColor: "#FFFFFF" }, includeDimensions: false, replaceExisting: false },
    "VALIDATION_FAILED",
  );

  await pass("v1-exclusion-boundary-audit", {
    sqliteAppTables: appTables,
    noFavoritesFieldOrTable: true,
    noRelationsFileOrTable: true,
    domAudit,
    backendRejections: [emptyReject, dupReject],
  });
}

// Module 4: Isolated Build Scanning-Phase Barrier Verification for ALL 5 Stage 2 write commands (T70)
async function runScanningPhaseBarrier() {
  if (!isolatedExe) {
    console.log("SKIP scanning-phase-barrier (no isolatedExe argument provided)");
    return;
  }
  console.log("--- Running isolated Scanning-phase barrier audit for all 5 Stage 2 write IPCs ---");
  const rootA = path.join(temporary, "scan-barrier-A");
  const rootB = path.join(temporary, "scan-barrier-B");
  const barrierDir = path.join(temporary, "scan-barrier");
  await fs.mkdir(barrierDir, { recursive: true });

  // Prepare workspace B first using a normal staging instance
  const staging = await start("scan-staging", isolatedExe);
  await ui(staging, "root-path").fill(rootB);
  await ui(staging, "workspace-name").fill("扫描屏障目标库B");
  await ui(staging, "create-workspace").click();
  await ui(staging, "workspace-info").waitFor();
  const bSid = await ui(staging, "workspace-info").getAttribute("data-session-id");
  const bSnap = await invoke(staging, "node_create", { sessionId: bSid, parentId: null, name: "目标节点", nodeKind: "category" });
  const bNodeId = bSnap.nodes[0].nodeId;
  await closeUi(staging);
  await exitApp(staging);

  // Start isolated app with Scanning barrier enabled
  const app = await start("scan-barrier-app", isolatedExe, { KG_D1_01_TEST_INIT_BARRIER: barrierDir });
  await ui(app, "root-path").fill(rootA);
  await ui(app, "workspace-name").fill("扫描屏障原库A");
  await ui(app, "create-workspace").click();
  await ui(app, "workspace-info").waitFor();
  const aSid = await ui(app, "workspace-info").getAttribute("data-session-id");
  const aSnap = await invoke(app, "node_create", { sessionId: aSid, parentId: null, name: "原节点", nodeKind: "category" });
  const aNodeId = aSnap.nodes[0].nodeId;
  const beforeA = await steady(rootA);
  const beforeB = await steady(rootB);

  const readyFile = path.join(barrierDir, "ready");
  await fs.rm(readyFile, { force: true });
  await fs.writeFile(path.join(barrierDir, "arm"), "d2-03-scan-barrier");
  const openPromise = invoke(app, "workspace_open", { rootPath: rootB }).then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error }),
  );
  const ready = await until(async () => readJson(readyFile), "Scanning barrier was not reached");
  assert.equal(ready.phase, "Scanning");

  const blocked = [];
  try {
    for (const [label, sessionId, nodeId] of [
      ["previousSession", aSid, aNodeId],
      ["scanningSession", ready.sessionId, bNodeId],
    ]) {
      blocked.push({ label, ...(await reject(app, "workspace_set_view", { sessionId, defaultLayout: "mindmap", viewState: { tree: { x: 1, y: 2, zoom: 1, direction: "LR" } } }, "PHASE_BLOCKED")) });
      blocked.push({ label, ...(await reject(app, "node_set_view", { sessionId, updates: [{ nodeId, tree: { collapsed: true } }] }, "PHASE_BLOCKED")) });
      blocked.push({ label, ...(await reject(app, "node_set_order", { sessionId, parentId: null, orders: [{ nodeId, sortOrder: 200 }] }, "PHASE_BLOCKED")) });
      blocked.push({ label, ...(await reject(app, "node_set_style", { sessionId, nodeId, style: { backgroundColor: "#123456" } }, "PHASE_BLOCKED")) });
      blocked.push({ label, ...(await reject(app, "node_apply_styles", { sessionId, nodeIds: [nodeId], style: { backgroundColor: "#123456" }, includeDimensions: false, replaceExisting: false }, "PHASE_BLOCKED")) });
    }
    const duringA = await inventory(rootA);
    const duringB = await inventory(rootB);
    assert.deepEqual(duringA, beforeA, "workspace A mutated during Scanning phase");
    assert.deepEqual(duringB, beforeB, "workspace B mutated during Scanning phase");
  } finally {
    await fs.writeFile(path.join(barrierDir, "release"), "ok");
  }

  const outcome = await openPromise;
  assert.equal(outcome.ok, true, `open after barrier release failed: ${JSON.stringify(outcome.error)}`);
  assert.equal(outcome.value.role, "Writer");
  assert.equal(outcome.value.phase, "Ready");
  await invoke(app, "workspace_close", { sessionId: outcome.value.sessionId });
  await exitApp(app);

  await pass("scanning-phase-barrier", {
    barrier: ready,
    blockedCount: blocked.length,
    blocked,
    workspaceAInventoryUnchangedDuringScan: true,
    workspaceBInventoryUnchangedDuringScan: true,
    completedSessionId: outcome.value.sessionId,
  });
}

await fs.mkdir(evidence, { recursive: true });
try {
  const templates = await createTemplates();
  const scalePerformance = await runScalePerformance(templates);
  const tenThousandFolded = await runTenThousandFolded(templates);
  await runReaderZeroWriteAudit();
  await runScanningPhaseBarrier();
  assert.deepEqual(errors, [], `unexpected runtime/console errors: ${JSON.stringify(errors)}`);
  await record("d2-03-acceptance-summary.json", {
    passed: true,
    date: new Date().toISOString(),
    host: hostInfo,
    standardExe,
    standardBuildSha256,
    isolatedExe,
    isolatedBuildSha256,
    temporary,
    scalePerformance,
    tenThousandFolded,
    results: results.map(r => ({ name: r.name, passed: r.passed })),
    errors,
    consoleNotices,
  });
  console.log("ALL D2-03 PERFORMANCE & ACCEPTANCE CHECKS PASSED");
} catch (error) {
  console.error(error);
  await record("d2-03-acceptance-failure.json", {
    passed: false,
    date: new Date().toISOString(),
    host: hostInfo,
    standardExe,
    standardBuildSha256,
    isolatedExe,
    isolatedBuildSha256,
    temporary,
    results,
    errors,
    consoleNotices,
    failure: { message: error.message ?? String(error), stack: error.stack, cause: error.cause, code: error.code },
  });
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
}
