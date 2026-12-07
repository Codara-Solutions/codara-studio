"use strict";

// Boot memory (PSS) with a heavy restored session:
// 6 workspaces, 12 persisted Cora runs, 12 terminal scrollback records, and 36 persisted tabs.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ROOT, createIsolatedEnv, median, sampleAppMemory, writeRichRunFixture, writeScrollbackFile } = require("./lib.cjs");

function buildHeavySessionTemplate(electron, osHome) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-heavy-tpl-"));
  const home = path.join(root, "home"), wsRoot = path.join(root, "workspaces"), scrollbackDir = path.join(home, "terminal-scrollback");
  fs.mkdirSync(wsRoot, { recursive: true });
  const env = createIsolatedEnv(osHome, home, path.join(root, "cli"));
  const workspaces = [], tabsByWorkspace = {}, colors = ["#42D6C7", "#78A8FF", "#F59E0B", "#EC4899", "#A78BFA", "#34D399"];

  for (let w = 0; w < 6; w += 1) {
    const id = `ws-heavy-${w}`, name = `project-${w}`, cwd = path.join(wsRoot, name);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    for (let f = 0; f < 40; f += 1) {
      fs.writeFileSync(path.join(cwd, "src", `file-${String(f).padStart(2, "0")}.ts`), `export const moduleIndex = ${w * 100 + f};\nexport function compute(x: number): number { return x * ${f + 1}; }\n`);
    }
    workspaces.push({ id, name, cwd, color: colors[w], workers: [] });
    for (let r = 0; r < 2; r += 1) writeRichRunFixture(home, id, name, cwd, `run-${id}-${r}`, 25);
    const tabs = [];
    for (let t = 0; t < 3; t += 1) {
      const paneId = `pane-${id}-${t}`;
      if (t < 2) writeScrollbackFile(scrollbackDir, paneId, 500);
      tabs.push({ id: `tab-term-${id}-${t}`, kind: "terminal", title: t === 0 ? "terminals" : `terminals ${t + 1}`, root: { kind: "leaf", paneId, cwd }, activePaneId: paneId });
    }
    for (let e = 0; e < 3; e += 1) {
      const fileName = `file-0${e}.ts`, filePath = path.join(cwd, "src", fileName);
      tabs.push({ id: `tab-ed-${id}-${e}`, kind: "editor", title: fileName, path: filePath, entry: { name: fileName, path: filePath, isDir: false, ext: "ts" }, dirty: false });
    }
    tabsByWorkspace[id] = { v: 7, tabs, activeId: tabs[0].id };
  }

  const seedDir = path.join(wsRoot, "_seed");
  fs.mkdirSync(seedDir, { recursive: true });
  const finalState = JSON.stringify({ activeWorkspaceId: "ws-heavy-0", workspaces });
  fs.writeFileSync(path.join(home, "spark-state.json"), JSON.stringify({ activeWorkspaceId: "ws-seed-tmp", workspaces: [{ id: "ws-seed-tmp", name: "seed", cwd: seedDir, color: "#42D6C7", workers: [] }] }));
  fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark", restoreTerminalScrollback: true }));

  const seed = async () => {
    const app = await electron.launch({ args: [ROOT], env, timeout: 60_000 });
    try {
      const page = await app.firstWindow({ timeout: 60_000 });
      await page.locator('[data-workspace-id="ws-seed-tmp"]').first().waitFor({ state: "visible", timeout: 60_000 });
      await page.evaluate((map) => { for (const [wsId, payload] of Object.entries(map)) window.localStorage.setItem(`spark.tabs:${wsId}`, JSON.stringify(payload)); }, tabsByWorkspace);
      await page.waitForTimeout(300);
    } finally {
      await app.close().catch(() => {});
    }
    fs.writeFileSync(path.join(home, "spark-state.json"), finalState);
  };
  return { root, home, seed };
}

async function measureOnce(electron, tpl, osHome, idleMs) {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-heavy-run-"));
  const home = path.join(runRoot, "home");
  fs.cpSync(tpl.home, home, { recursive: true });
  const env = createIsolatedEnv(osHome, home, path.join(runRoot, "cli"));
  const app = await electron.launch({ args: [ROOT], env, timeout: 60_000 });
  try {
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.locator('[data-workspace-id="ws-heavy-0"]').first().waitFor({ state: "visible", timeout: 60_000 });
    await page.locator('[data-tab-id="tab-term-ws-heavy-0-0"]').first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-tab-id="tab-term-ws-heavy-0-0"]').first().click().catch(() => {});
    await page.locator('[data-terminal-pane-id="pane-ws-heavy-0-0"]').first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(idleMs);
    return await sampleAppMemory(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
}

async function runBootMemory(electron, { runs = 3, idleMs = 4_000 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-heavy-os-"));
  const tpl = buildHeavySessionTemplate(electron, osHome);
  try {
    await tpl.seed();
    const samples = [];
    for (let i = 0; i < runs; i += 1) samples.push(await measureOnce(electron, tpl, osHome, idleMs));
    const mainMed = median(samples.map((s) => s.mainPssMb)), rendMed = median(samples.map((s) => s.rendererPssMb));
    return {
      source: samples[0]?.source ?? "unknown", runs: samples,
      median: {
        totalPssMb: median(samples.map((s) => s.totalPssMb)), mainPssMb: mainMed, rendererPssMb: rendMed,
        gpuPssMb: median(samples.map((s) => s.gpuPssMb)), totalRssMb: median(samples.map((s) => s.totalRssMb)),
        mainRendererPss: `${mainMed.toFixed(1)} / ${rendMed.toFixed(1)} MB`,
      },
    };
  } finally {
    fs.rmSync(tpl.root, { recursive: true, force: true });
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runBootMemory };
