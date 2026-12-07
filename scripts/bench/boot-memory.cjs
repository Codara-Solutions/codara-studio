"use strict";

// Boot memory (PSS) with a heavy restored session:
// 6 workspaces, 12 persisted Cora runs, 12 terminal scrollback records, and 36 persisted tabs.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createIsolatedEnv, launchApp, sampleAppMemory, scrollbackFileName, spreadAll, writeRichRunFixture, writeScrollbackFile } = require("./lib.cjs");

const TURNS_PER_RUN = 25;
const RESTORED_MARKER = "[Restored from before Codara restarted]";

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
    for (let r = 0; r < 2; r += 1) writeRichRunFixture(home, id, name, cwd, `run-${id}-${r}`, TURNS_PER_RUN);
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
  fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark", restoreTerminalOutput: true }));

  const seed = async () => {
    let app = null;
    try {
      app = await launchApp(electron, env);
      const page = await app.firstWindow({ timeout: 60_000 });
      await page.locator('[data-workspace-id="ws-seed-tmp"]').first().waitFor({ state: "visible", timeout: 60_000 });
      await page.evaluate((map) => { for (const [wsId, payload] of Object.entries(map)) window.localStorage.setItem(`spark.tabs:${wsId}`, JSON.stringify(payload)); }, tabsByWorkspace);
      await page.waitForTimeout(300);
    } finally {
      await app?.close().catch(() => {});
    }
    fs.writeFileSync(path.join(home, "spark-state.json"), finalState);
  };
  return { root, home, seed };
}

// Run after the sample, so the checks cost nothing that is measured. A change
// that breaks restore would otherwise read as a memory saving.
async function assertFixturesRestored(page, home) {
  const paneId = "pane-ws-heavy-0-0";
  await page.evaluate((id) => window.spark.terminalScrollback.flush(id), paneId);
  let record = "";
  try { record = fs.readFileSync(path.join(home, "terminal-scrollback", scrollbackFileName(paneId)), "utf8"); } catch {}
  const replayed = record.indexOf(RESTORED_MARKER);
  if (replayed < 0 || record.lastIndexOf("[0499]", replayed) < 0) {
    throw new Error(`boot-memory: ${paneId} was not restored (its record has no replayed scrollback before the restore marker)`);
  }
  const run = await page.evaluate(() => window.spark.orchestration.getRun("run-ws-heavy-0-0"));
  const messages = run?.humanMessages?.length ?? 0;
  if (messages !== TURNS_PER_RUN * 2) throw new Error(`boot-memory: restored chat has ${messages} messages, expected ${TURNS_PER_RUN * 2}`);
  const listed = await page.evaluate(() => window.spark.orchestration.listRuns("ws-heavy-0"));
  if ((listed?.length ?? 0) < 2) throw new Error(`boot-memory: ws-heavy-0 lists ${listed?.length ?? 0} chats, expected 2`);
}

async function measureOnce(electron, tpl, osHome, idleMs) {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-heavy-run-"));
  let app = null;
  try {
    const home = path.join(runRoot, "home");
    fs.cpSync(tpl.home, home, { recursive: true });
    const env = createIsolatedEnv(osHome, home, path.join(runRoot, "cli"));
    app = await launchApp(electron, env);
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.locator('[data-workspace-id="ws-heavy-0"]').first().waitFor({ state: "visible", timeout: 60_000 });
    await page.locator('[data-tab-id="tab-term-ws-heavy-0-0"]').first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-tab-id="tab-term-ws-heavy-0-0"]').first().click();
    await page.locator('[data-terminal-pane-id="pane-ws-heavy-0-0"]').first().waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(idleMs);
    const sample = await sampleAppMemory(app);
    await assertFixturesRestored(page, home);
    return sample;
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
}

async function runBootMemory(electron, { runs = 3, idleMs = 4_000 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-heavy-os-"));
  let tpl = null;
  try {
    tpl = buildHeavySessionTemplate(electron, osHome);
    await tpl.seed();
    const samples = [];
    for (let i = 0; i < runs; i += 1) samples.push(await measureOnce(electron, tpl, osHome, idleMs));
    const keys = ["totalPssMb", "mainPssMb", "rendererPssMb", "gpuPssMb", "childPssMb", "totalRssMb", "processCount"];
    return { source: samples[0]?.source ?? "unknown", runs: samples, summary: spreadAll(samples, keys) };
  } finally {
    if (tpl) fs.rmSync(tpl.root, { recursive: true, force: true });
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runBootMemory };
