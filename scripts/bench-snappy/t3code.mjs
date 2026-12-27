// t3code adapter for the snappiness benchmark, so Studio can be compared with
// it flow by flow. t3code is untrusted code here: it runs only inside the
// bubblewrap sandbox in t3code/, which sees parts of $T3CODE_BENCH_DIR and
// nothing of the user's home or sign-ins. Its agent is a fake `pi` that streams
// the same text at the same rate as Studio's replay. Prepare the folder once
// with t3code/setup.sh, then build the profile with `run.mjs --apps t3code
// --build-profile`.

import { spawn, execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatMarkdown, projectId, split, streamChunks } from "./fixtures.mjs";
import {
  clickAndPaint, finishLaunch, measureAgents, measureBrowser, measureBusyTerminal, measureComposer, measureScroll, measureStream,
  measureSwitches, measureTerminalTyping, round, sleep, visibleText, waitForFile, wheel,
} from "./lib.mjs";

const require = createRequire(import.meta.url);
const { _electron } = require("playwright");
const HERE = join(dirname(fileURLToPath(import.meta.url)), "t3code");
const T = process.env.T3CODE_BENCH_DIR;
const HOME = T && join(T, "home");
const TEMPLATE = T && join(T, "profile-template");
// The only folder of $T the host writes to: t3code sees it read-only.
const CONTROL = T && join(T, "control");
const IDS = T && join(CONTROL, "ids.json");
const STATE = [".t3", ".config/t3code-v2", ".cache/t3code"];
const MODEL = "openrouter/deepseek/deepseek-v4-flash";
const WORKSPACES = 40;
const work = (index) => join(HOME, "work", projectId(index));

function requireDir() {
  if (!T) throw new Error("set T3CODE_BENCH_DIR (see scripts/bench-snappy/t3code/setup.sh)");
}

export function version() {
  requireDir();
  return { commit: repoCommit(), profile: JSON.parse(readFileSync(IDS, "utf8")).builtFrom ?? null };
}

// Everything below home, repo and profile-template may be a planted link or git
// config, so the host reads and writes there only through this.
function sandbox(...command) {
  return execFileSync(join(HERE, "sandbox.sh"), command, { encoding: "utf8", timeout: 120_000, env: { ...process.env, T3CODE_BENCH_DIR: T } });
}

const repoCommit = () => sandbox("git", "rev-parse", "HEAD").trim();
const t3cli = (...args) => sandbox("node", join(T, "repo/apps/server/dist/bin.mjs"), ...args);

const STOP = T && join(CONTROL, "stop");

export function writeStream(chunks) {
  rmSync(STOP, { force: true });
  writeFileSync(join(CONTROL, "stream.json"), JSON.stringify({ chunks }));
}
// The fake pi reads its rate per turn, so seeding can run fast and the
// measured turns at 150 deltas a second without restarting t3code.
const setRate = (rate) => writeFileSync(join(CONTROL, "rate.txt"), String(rate));

// Replaces the saved state in one folder with the other's.
function copyState(from, to) {
  const script = `from=$1 to=$2; shift 2
for dir; do
  rm -rf "$to/$dir"
  if [ -e "$from/$dir" ]; then mkdir -p "$(dirname "$to/$dir")" && cp -a "$from/$dir" "$to/$dir"; fi
done`;
  sandbox("bash", "-ec", script, "copy-state", from, to, ...STATE);
}

// Every run starts from the same saved state: 40 projects with their threads.
export function prepare() {
  requireDir();
  if (!existsSync(IDS)) throw new Error("no t3code profile: run run.mjs --apps t3code --build-profile first");
  copyState(TEMPLATE, HOME);
  return null;
}

export function disposeFixture() {}

export async function launch() {
  requireDir();
  const spawnedAt = Date.now();
  const app = await _electron.launch({
    executablePath: join(HERE, "electron.sh"),
    args: ["dist-electron/boot.cjs"],
    env: { DISPLAY: process.env.DISPLAY, T3CODE_BENCH_DIR: T },
    timeout: 60_000,
  });
  // Usable: the sidebar is drawn and the main view takes input, which is the
  // composer once a project exists and the first-run screen before.
  return finishLaunch(app, spawnedAt, () => {
    const shown = (el) => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    const sidebar = document.querySelector('[aria-label="Search threads"]');
    const composer = [...document.querySelectorAll('[contenteditable="true"], textarea')].find(shown);
    const firstRun = [...document.querySelectorAll("button")].find((el) => shown(el) && el.textContent.trim() === "Start without a project");
    return Boolean(shown(sidebar) && (composer || firstRun));
  });
}

export async function close(session) {
  await session.app.close();
}

// One-time profile, mirroring Studio's fixture: 40 projects, each with a
// kickoff thread (t3code's sidebar lists threads, so this is its 40-row
// rail), two short threads to switch between, one to stream into and a
// 60-turn thread. ws-00 also gets Studio's 3,000-file folder and 2 MB file.
export async function buildProfile() {
  requireDir();
  sandbox("rm", "-rf", ...STATE.map((dir) => join(HOME, dir)));
  const settings = { providerInstances: { pi: { driver: "pi", enabled: true, config: { enabled: true, binaryPath: join(CONTROL, "pi") } } } };
  copyFileSync(join(HERE, "..", "fixtures.mjs"), join(CONTROL, "fixtures.mjs"));
  const seed = `
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const [, fixtures, home, settings, count] = process.argv;
    const { projectId, writeProject } = await import(fixtures);
    mkdirSync(home + "/.t3/userdata", { recursive: true });
    writeFileSync(home + "/.t3/userdata/settings.json", settings);
    for (let index = 0; index < Number(count); index += 1) writeProject(home + "/work/" + projectId(index), projectId(index), index === 0);`;
  sandbox("node", "--input-type=module", "-e", seed, join(CONTROL, "fixtures.mjs"), HOME, JSON.stringify(settings, null, 2), String(WORKSPACES));

  const session = await launch();
  await sleep(4000);
  const closeButton = session.page.getByRole("button", { name: "Close", exact: true });
  if (await closeButton.count()) await closeButton.first().click().catch(() => {});
  setRate(1_000_000);
  for (let index = 0; index < WORKSPACES; index += 1) t3cli("project", "add", work(index), "--title", `project-${projectId(index)}`);
  const start = (project, message, title) => JSON.parse(t3cli("thread", "start", project, message, "--title", title, "--provider", "pi", "--model", MODEL, "--wait", "--json"));
  const ids = { builtFrom: repoCommit() };
  writeStream(split("Short reply only-ws-00 marker. " + chatMarkdown(3, 300)));
  ids.switchA = start(work(0), "Switch A", "Switch A");
  writeStream(split("Short reply only-ws-07 marker. " + chatMarkdown(5, 300)));
  ids.switchB = start(work(7), "Switch B", "Switch B");
  writeStream(split(chatMarkdown(0, 300) + "\n\nAnswer 1 for stream"));
  ids.stream = start(work(0), "Question 1: how should we make the composer faster?", "Streaming reply");
  for (let index = 1; index < WORKSPACES; index += 1) {
    if (index === 7) continue;
    writeStream(split(`Short reply for project ${index}. ` + chatMarkdown(index, 200)));
    start(work(index), `Project ${index} kickoff`, `Project ${index} kickoff`);
  }
  writeStream(split(`${chatMarkdown(0, 1500)}\n\nAnswer 1 for long60`));
  ids.long = start(work(0), "Question 1: how should we make the composer faster?", "Long history");
  const longId = ids.long.threadId ?? ids.long.id ?? ids.long.thread?.id;
  for (let index = 1; index < 60; index += 1) {
    writeStream(split(`${chatMarkdown(index, 1500)}\n\nAnswer ${index + 1} for long60`));
    t3cli("thread", "send", longId, `Question ${index + 1}: how should we make the ${index % 2 ? "rail" : "composer"} faster?`, "--wait");
  }
  await sleep(2000);
  await close(session);
  rmSync(IDS, { force: true });
  copyState(HOME, TEMPLATE);
  writeFileSync(IDS, JSON.stringify(ids, null, 2));
  setRate(150);
  return ids;
}

const row = (title) => `[data-testid="sidebar-row-card"][aria-label^="${title},"]`;

async function openThread(page, title, marker) {
  await page.locator(row(title)).first().click();
  if (marker) await page.getByText(marker).first().waitFor({ timeout: 20_000 });
  await sleep(500);
}

// The ghostty terminal draws on a canvas in the bottom drawer: the tallest
// visible canvas below the top third of the window.
async function terminalCanvas(page) {
  const handle = await page.evaluateHandle(() => {
    const canvases = [...document.querySelectorAll("canvas")].filter((c) => {
      const r = c.getBoundingClientRect();
      return r.width > 200 && r.height > 50 && r.top > window.innerHeight / 3;
    });
    canvases.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
    return canvases[0] ?? null;
  });
  return handle.asElement();
}

async function openTerminal(page) {
  if (!(await terminalCanvas(page))) await page.getByRole("button", { name: /^Toggle terminal drawer/ }).first().click();
  await sleep(1500);
  const canvas = await terminalCanvas(page);
  if (!canvas) throw new Error("no terminal canvas");
  return canvas;
}

async function openRightTab(page, label) {
  const shown = label === "Files" ? "file-tree-container" : "[placeholder='Search or enter URL']";
  if (!(await page.locator("file-tree-container, [placeholder='Search or enter URL']").count())) {
    await page.getByRole("button", { name: /^Toggle right panel/ }).first().click();
    await sleep(800);
  }
  if (await page.locator(`${shown} >> visible=true`).count()) return;
  const direct = page.locator("button").filter({ hasText: new RegExp(`^${label}`) });
  if (await direct.count()) await direct.first().dispatchEvent("click");
  else {
    // The titlebar controls overlay this trigger, so it is opened from the
    // keyboard; each surface has a one-letter shortcut in the menu.
    await page.getByRole("button", { name: "Add panel surface" }).first().focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menu").first().waitFor({ timeout: 5_000 });
    await page.keyboard.press(label[0].toLowerCase());
    await sleep(500);
    if (!(await page.locator(`${shown} >> visible=true`).count()) && (await page.getByRole("menu").count()) > 1) await page.keyboard.press("Enter");
  }
  await page.locator(`${shown} >> visible=true`).first().waitFor({ timeout: 15_000 });
  await sleep(800);
}

// The Files panel renders its tree in an open shadow root.
const waitForTreeItem = (page, path) =>
  page.waitForFunction((path) => document.querySelector("file-tree-container")?.shadowRoot?.querySelector(`[data-item-path="${path}"]`), path, { timeout: 15_000 });

const treeItem = (path) => `file-tree-container >>> [data-item-path="${path}"]`;

const treeShows = (path) => {
  const el = document.querySelector("file-tree-container")?.shadowRoot?.querySelector(`[data-item-path="${path}"]`);
  return Boolean(el && el.getBoundingClientRect().height > 0);
};

export const flows = {
  // Sidebar clicks between two threads in two projects, timed until the
  // destination's own reply text is painted.
  async workspaceSwitch({ page }) {
    await openThread(page, "Switch A", "only-ws-00 marker");
    const targets = [[row("Switch B"), visibleText, "only-ws-07 marker"], [row("Switch A"), visibleText, "only-ws-00 marker"]];
    return measureSwitches(page, 12, (index) => targets[index % 2]);
  },

  async composerTyping(session) {
    return measureComposer(session, session.page.locator('[data-testid="composer-editor"]:visible').first());
  },

  async terminalTyping(session) {
    return measureTerminalTyping(session, await openTerminal(session.page));
  },

  // The 60-turn thread (120 messages, the same markdown as Studio's): open it
  // from the sidebar, then scroll it up and back down with the wheel.
  async chatOpenScroll({ page }) {
    await openThread(page, "Switch A", "only-ws-00 marker");
    const openMs = await clickAndPaint(page, row("Long history"), visibleText, "Answer 60 for long60");
    await sleep(1000);
    const box = await page.locator('[data-testid="composer-editor"]:visible').first().boundingBox();
    const domNodes = await page.evaluate(() => document.querySelectorAll("*").length);
    const scroll = await measureScroll(page, box.x + box.width / 2, box.y - 200, async () => {
      await wheel(page, 60, -400);
      await wheel(page, 60, 400);
    });
    return { openMs: round(openMs), domNodes, scroll };
  },

  // Expand a folder of 3,000 files in the Files panel, scroll it, collapse it.
  async explorer({ page }) {
    await openThread(page, "Switch A", "only-ws-00 marker");
    await openRightTab(page, "Files");
    await waitForTreeItem(page, "README.md");
    const expandMs = await clickAndPaint(page, treeItem("many/"), treeShows, "many/file-0000.ts");
    const box = await page.locator("file-tree-container").boundingBox();
    const scroll = await measureScroll(page, box.x + 60, box.y + 120, () => wheel(page, 50, 300));
    await page.mouse.wheel(0, -100_000);
    await sleep(300);
    const collapseMs = await clickAndPaint(page, treeItem("many/"), (path) => !document.querySelector("file-tree-container")?.shadowRoot?.querySelector(`[data-item-path="${path}"]`), "many/file-0000.ts");
    return { expandMs: round(expandMs), collapseMs: round(collapseMs), scroll };
  },

  // Open the 2 MB TypeScript file from the Files panel, then scroll it.
  // t3code previews only the first 1 MB of it; Studio opens all of it.
  async bigFile({ page }) {
    await openThread(page, "Switch A", "only-ws-00 marker");
    await openRightTab(page, "Files");
    await waitForTreeItem(page, "big.ts");
    const openMs = await clickAndPaint(page, treeItem("big.ts"), () => {
      const roots = [document, ...[...document.querySelectorAll("*")].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)];
      return roots.some((root) => [...root.querySelectorAll("pre, code, [data-line], div")].some((el) => el.childElementCount < 50 && el.textContent.includes("generated0(") && el.getBoundingClientRect().height > 0));
    });
    await sleep(500);
    // The preview is virtualized and sits under the panel's breadcrumb, left
    // of the file tree.
    return { openMs: round(openMs), scroll: await measureScroll(page, 1060, 450, () => wheel(page, 60, 600)) };
  },

  // Navigates the one Browser panel from its address bar, while Studio opens
  // a new tab for each load.
  async browserPane(session) {
    await openRightTab(session.page, "Browser");
    const start = () => {
      const input = [...document.querySelectorAll('input[placeholder="Search or enter URL"]')].find((el) => el.getBoundingClientRect().width > 0);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
      input.form?.requestSubmit?.();
    };
    return measureBrowser(session, start, async (url) => {
      const address = session.page.getByPlaceholder("Search or enter URL").first();
      await address.click();
      await address.fill(url);
    });
  },

  async terminalBusy(session) {
    return measureBusyTerminal(session, await openTerminal(session.page), HOME);
  },

  // The same text at the same rate as Studio's chatStream, but t3code draws
  // every delta while Studio's Chat shows each finished message. A real turn
  // runs through t3code's server and Pi adapter; the fake pi writes the
  // deltas and the time it sent the last one.
  async chatStream(session, _fixture, { totalChars = 24_000, deltasPerSecond = 150 } = {}) {
    const { page } = session;
    await openThread(page, "Streaming reply", "Answer 1 for stream");
    const base = streamChunks(totalChars);
    const tag = String(Date.now()).slice(-6);
    const head = `Stream opening ${tag}. `;
    const tail = `Stream closing ${tag}.`;
    const chunks = [head, ...base.chunks, "\n\n", tail];
    writeStream(chunks);
    setRate(deltasPerSecond);
    const lastDelta = join(HOME, "last-delta.txt");
    rmSync(lastDelta, { force: true });
    await page.locator('[data-testid="composer-editor"]:visible').first().click();
    await page.keyboard.type("Question 2: stream a long answer");
    let stopped = false;
    return measureStream(session, {
      chunks,
      head,
      tail,
      deltasPerSecond,
      send: async () => {
        await page.getByRole("button", { name: "Submit message" }).first().click();
        await waitForFile(lastDelta, Math.ceil((chunks.length / deltasPerSecond) * 1000) + 60_000, () => stopped);
        return Number(readFileSync(lastDelta, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW }).trim());
      },
      stop: async () => {
        stopped = true;
        writeFileSync(STOP, "");
      },
    });
  },

  // t3code's agents are chat threads, so its version of "5 agents working" is
  // five threads streaming at once (150 deltas/s each) while another thread
  // is on screen. Studio's flow runs five terminal agents instead; the CPU
  // numbers answer the same question, not the same workload.
  async agents(session, _fixture, { count = 5 } = {}) {
    const { page } = session;
    await openThread(page, "Switch A", "only-ws-00 marker");
    writeStream(streamChunks(60_000).chunks);
    setRate(150);
    const children = [];
    for (let index = 0; index < count; index += 1) {
      const args = ["node", join(T, "repo/apps/server/dist/bin.mjs"), "thread", "start", work(20 + index), `Agent ${index + 1} task`, "--title", `Agent ${index + 1}`, "--provider", "pi", "--model", MODEL];
      children.push(spawn(join(HERE, "sandbox.sh"), args, { stdio: "ignore", env: { ...process.env, T3CODE_BENCH_DIR: T } }));
    }
    await sleep(8_000);
    const result = await measureAgents(session, count, { typing: () => flows.composerTyping(session), showOne: () => openThread(page, `Agent ${count}`) });
    for (const child of children) child.kill();
    return result;
  },
};
