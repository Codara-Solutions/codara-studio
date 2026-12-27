// Codara Studio adapter for the snappiness benchmark. Every launch gets a
// throwaway HOME and Codara home and an allowlisted environment, so nothing
// reads or writes the user's real ~/.codarastudio, CLI logins or shell config,
// and the only agent CLI on its PATH is a fake one.

import { _electron } from "playwright";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clickAndPaint, finishLaunch, measureAgents, measureBrowser, measureBusyTerminal, measureComposer, measureScroll, measureStream,
  measureSwitches, measureTerminalTyping, round, sleep, visibleText, wheel,
} from "./lib.mjs";
import { AGENT_WORKING, chatMarkdown, fakeAgentSource, projectId, streamChunks, writeProject } from "./fixtures.mjs";

const { ROOT, ensureFreshBuild, gitInfo } = createRequire(import.meta.url)("../bench/lib.cjs");
const CHAT_FEED = fileURLToPath(new URL("./chat-feed.cjs", import.meta.url));
const WORKSPACES = 40;
const COMPOSER = "textarea[data-pane-chat-composer]";
const TERMINAL = ".xterm-screen:visible";

export function version() {
  const { sha, dirty } = gitInfo();
  return { commit: sha, dirty, ...ensureFreshBuild() };
}

export function prepare() {
  const root = mkdtempSync(join(tmpdir(), "codara-snappy-"));
  const home = join(root, "home");
  const userData = join(root, "user-data");
  const bin = join(root, "bin");
  for (const dir of [home, userData, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".bashrc"), "PS1='$ '\n");
  writeFileSync(join(home, ".bash_profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
  writeFileSync(join(home, ".sudo_as_admin_successful"), "");
  const workspaces = [];
  for (let index = 0; index < WORKSPACES; index += 1) {
    const id = projectId(index);
    const cwd = join(root, "workspaces", id);
    writeProject(cwd, id, index === 0);
    workspaces.push({ id, name: `project-${id}`, cwd, color: index % 2 ? "#78A8FF" : "#34D3C3", workers: [] });
  }
  writeFileSync(join(userData, "spark-state.json"), JSON.stringify({ workspaces, activeWorkspaceId: workspaces[0].id }));
  writeFileSync(join(bin, "claude"), fakeAgentSource(), { mode: 0o755 });
  return { root, home, userData, bin, workspaces };
}

export function disposeFixture(fixture) {
  rmSync(fixture.root, { recursive: true, force: true });
}

export function launchEnv(fixture) {
  const { home, userData, bin } = fixture;
  return {
    PATH: `${bin}:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    DISPLAY: process.env.DISPLAY,
    XDG_SESSION_TYPE: "x11",
    GDK_BACKEND: "x11",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    USER: "bench",
    SHELL: "/bin/bash",
    SPARK_USER_DATA_DIR: userData,
    CODARA_HOME_DIR: userData,
    SPARK_HOME_DIR: userData,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_E2E_BACKGROUND: "1",
    CODARA_E2E_SEED_TERMINAL: "1",
    CODARA_CHROME_LINK: "0",
    CODARA_DISABLE_KEYCHAIN: "1",
    SPARK_ALLOW_MULTI: "1",
  };
}

export async function launch(fixture) {
  const spawnedAt = Date.now();
  const app = await _electron.launch({
    executablePath: join(ROOT, "node_modules", "electron", "dist", "electron"),
    args: [ROOT],
    cwd: ROOT,
    env: launchEnv(fixture),
    timeout: 60_000,
  });
  // Usable: the rail is drawn and the restored terminal is on screen.
  const session = await finishLaunch(app, spawnedAt, () => {
    const shown = (el) => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    const terminal = [...document.querySelectorAll(".codara-terminal-session")].find((el) => shown(el.querySelector(".xterm-screen")));
    return Boolean(shown(document.querySelector("[data-workspace-id]")) && terminal);
  });
  await app.evaluate(({ ipcMain }, path) => {
    const feed = process.getBuiltinModule("node:module").createRequire(path)(path).createChatFeed();
    globalThis.__benchFeed = feed;
    ipcMain.removeHandler("paneChat:read");
    ipcMain.handle("paneChat:read", (_event, target) => feed.read(target));
  }, CHAT_FEED);
  return session;
}

async function rpc(fixture, method, params) {
  const { url, token } = JSON.parse(readFileSync(join(fixture.userData, "agent-socket.json"), "utf8"));
  const response = await fetch(`${url.replace(/\/$/, "")}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

const tab = (kind) => `[data-bench-tab="${kind}"]`;

// Marks the active tab, so later clicks find it whatever its title becomes.
const markActiveTab = (page, kind) =>
  page.locator('[role="tab"][data-tab-id][aria-selected="true"]').first().evaluate((el, kind) => el.setAttribute("data-bench-tab", kind), kind);

async function openTerminal(page) {
  if (!(await page.locator(tab("terminal")).count())) await markActiveTab(page, "terminal");
  await page.locator(tab("terminal")).dispatchEvent("click");
  const screen = page.locator(TERMINAL).first();
  await screen.waitFor({ timeout: 15_000 });
  return screen;
}

// One Claude Code session in Chat view, started from the launcher as a user
// would; the CLI behind it is the fake agent.
async function openChat(page) {
  const composer = page.locator(`${COMPOSER}:visible`).first();
  if (await page.locator(tab("chat")).count()) await page.locator(tab("chat")).dispatchEvent("click");
  else {
    await openTerminal(page);
    await page.getByRole("button", { name: "New session", exact: true }).click();
    await page.getByRole("button", { name: "Claude Code", exact: true }).click();
    await composer.waitFor({ timeout: 15_000 });
    await markActiveTab(page, "chat");
  }
  await composer.waitFor({ timeout: 15_000 });
  return composer;
}

const setChat = (app, messages) => app.evaluate((_electron, messages) => globalThis.__benchFeed.replace(messages), messages);

function chatHistory(turns, answerChars, tag) {
  const at = Date.now() - turns * 60_000;
  return Array.from({ length: turns }, (_, index) => [
    { role: "user", text: `Question ${index + 1}: how should we make the ${index % 2 ? "rail" : "composer"} faster?`, at: at + index * 60_000 },
    { role: "assistant", text: `${chatMarkdown(index, answerChars)}\n\nAnswer ${index + 1} for ${tag}`, at: at + index * 60_000 + 30_000 },
  ]).flat();
}

// Hidden terminals stay mounted at full size, moved off screen with
// visibility: hidden, and a chat tab keeps one of its own, so only this pane's
// computed visibility and position tell that it is on screen.
export const terminalOnScreen = (paneId) => {
  const screen = document.querySelector(`.codara-terminal-session[data-pane-id="${CSS.escape(paneId)}"] .xterm-screen`);
  if (!screen || getComputedStyle(screen).visibility !== "visible") return false;
  const box = screen.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < window.innerWidth && box.top < window.innerHeight;
};

export const flows = {
  // Rail clicks between two workspaces, timed until the destination's own
  // Explorer row is painted.
  async workspaceSwitch({ page }, fixture) {
    const ids = [fixture.workspaces[7].id, fixture.workspaces[0].id];
    return measureSwitches(page, 12, (index) => [`[data-workspace-id="${ids[index % 2]}"]`, visibleText, `only-${ids[index % 2]}.txt`]);
  },

  async composerTyping(session) {
    return measureComposer(session, await openChat(session.page));
  },

  async terminalTyping(session) {
    return measureTerminalTyping(session, await openTerminal(session.page));
  },

  // Chat tab <-> terminal tab in the same workspace.
  async tabSwitch({ page }) {
    await openChat(page);
    const screen = await openTerminal(page);
    const paneId = await screen.evaluate((el) => el.closest(".codara-terminal-session").dataset.paneId);
    const shown = (selector) => [...document.querySelectorAll(selector)].some((el) => el.getBoundingClientRect().width > 0);
    return measureSwitches(page, 10, (index) => (index % 2 ? [tab("terminal"), terminalOnScreen, paneId] : [tab("chat"), shown, COMPOSER]));
  },

  // A 120-message chat (about 100 KB of markdown with code and tables): bring
  // its tab to the front, timed until the last answer is painted, then scroll
  // up through it, which loads earlier pages, and back down.
  async chatOpenScroll({ page, app }) {
    await openChat(page);
    await openTerminal(page);
    await setChat(app, chatHistory(60, 1500, "long60"));
    const openMs = await clickAndPaint(page, tab("chat"), visibleText, "Answer 60 for long60");
    await sleep(1000);
    const box = await page.locator(".pane-chat-log:visible").first().boundingBox();
    const domNodes = await page.evaluate(() => document.querySelectorAll("*").length);
    const scroll = await measureScroll(page, box.x + box.width / 2, box.y + box.height / 2, async () => {
      await wheel(page, 60, -400);
      await wheel(page, 60, 400);
    });
    return { openMs: round(openMs), domNodes, scroll };
  },

  // Expand a folder of 3,000 files in the Explorer, scroll it, collapse it.
  async explorer({ page }, fixture) {
    const dir = join(fixture.workspaces[0].cwd, "many");
    await page.locator(`[data-fs-path="${fixture.workspaces[0].cwd}/README.md"]`).waitFor({ timeout: 15_000 });
    const expandMs = await clickAndPaint(page, `[data-fs-path="${dir}"]`, visibleText, "file-0000.ts");
    const box = await page.locator(`[data-fs-path="${dir}/file-0000.ts"]`).boundingBox();
    const scroll = await measureScroll(page, box.x + 20, box.y + 40, () => wheel(page, 50, 300));
    await page.mouse.wheel(0, -100_000);
    await sleep(300);
    const collapseMs = await clickAndPaint(page, `[data-fs-path="${dir}"]`, (text) => !document.body.innerText.includes(text), "file-0000.ts");
    return { expandMs: round(expandMs), collapseMs: round(collapseMs), scroll };
  },

  // Open a 2 MB TypeScript file from the Explorer, then scroll it.
  async bigFile({ page }, fixture) {
    const file = join(fixture.workspaces[0].cwd, "big.ts");
    const openMs = await clickAndPaint(page, `[data-fs-path="${file}"]`, () => {
      const content = [...document.querySelectorAll(".cm-content")].find((el) => el.getBoundingClientRect().width > 0);
      return Boolean(content && content.textContent.includes("generated0"));
    });
    const box = await page.locator(".cm-scroller:visible").first().boundingBox();
    const scroll = await measureScroll(page, box.x + box.width / 2, box.y + box.height / 2, () => wheel(page, 60, 600));
    return { openMs: round(openMs), scroll };
  },

  // Each load opens a new browser tab, which also creates its webview.
  async browserPane(session) {
    return measureBrowser(session, (url) => void window.spark.openInNewPreview(url));
  },

  async terminalBusy(session, fixture) {
    return measureBusyTerminal(session, await openTerminal(session.page), fixture.home);
  },

  // Five terminal agents redrawing a TUI ten times a second, opened through
  // the agent socket like a real agent would.
  async agents(session, fixture, { count = 5 } = {}) {
    const { page } = session;
    const panes = [];
    for (let index = 0; index < count; index += 1) {
      panes.push(await rpc(fixture, "terminal.create", { cwd: fixture.workspaces[0].cwd, command: `claude ${AGENT_WORKING}`, title: `agent ${index + 1}` }));
    }
    await openChat(page);
    await sleep(3_000);
    const result = await measureAgents(session, count, {
      typing: () => flows.composerTyping(session),
      showOne: () => page.locator('[role="tab"][data-tab-id]').filter({ hasText: `agent ${count}` }).first().dispatchEvent("click"),
    });
    for (const { paneId } of panes) await rpc(fixture, "terminal.close", { paneId });
    return result;
  },

  // A long reply arriving the way a CLI's transcript records it: whole
  // messages of about 600 characters, each written once its last character
  // has been generated at 150 four-character deltas a second. Chat polls
  // the transcript, so the final delay includes the wait for the next poll.
  async chatStream(session, _fixture, { totalChars = 24_000, deltasPerSecond = 150 } = {}) {
    const { page, app } = session;
    await setChat(app, chatHistory(1, 300, "stream"));
    await openChat(page);
    await page.getByText("Answer 1 for stream").first().waitFor({ timeout: 15_000 });
    const { chunks } = streamChunks(totalChars);
    const [head, tail] = ["Stream opening.", "Stream closing."];
    const messages = [];
    let text = `${head}\n\n`;
    for (const block of chunks.join("").split("\n\n")) {
      text += `${block}\n\n`;
      if (text.length > 600) {
        messages.push(text);
        text = "";
      }
    }
    messages.push(`${text}${tail}`);
    return measureStream(session, {
      chunks,
      head,
      tail,
      deltasPerSecond,
      send: () =>
        app.evaluate((_electron, { messages, charsPerSecond }) => globalThis.__benchFeed.stream("Question 2: stream a long answer", messages, charsPerSecond), {
          messages,
          charsPerSecond: deltasPerSecond * 4,
        }),
      stop: () => app.evaluate(() => globalThis.__benchFeed.stopStream()),
    });
  },
};

export async function close(session) {
  await session.app.close();
}
