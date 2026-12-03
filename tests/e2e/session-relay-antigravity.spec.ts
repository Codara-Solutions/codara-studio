import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// A relay to an Antigravity tab, named by its codara://tab link, against the
// real app with a stand-in agy (no network, no sign-in, a fixture HOME). The
// stand-in paints agy's prompt, holds its conversation's presence lock open
// and keeps agy's conversation list, marking itself busy while it works, as
// agy does. Nothing is typed until the user clicks Send; then the text
// arrives once with the approval prefix. While agy marks itself busy, a
// relay is refused at once.

const CONVERSATION = "c0ffee-heron-0001";

// node:sqlite is the same reader Studio uses for agy's list.
const FAKE_AGY = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const LOG = __LOG__;
const id = __CONVERSATION__;
const dir = path.join(process.env.HOME, ".gemini", "antigravity-cli");
fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
const lock = fs.openSync(path.join(dir, "presence", id + ".lock"), "w");
const db = new DatabaseSync(path.join(dir, "conversation_summaries.db"));
db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER)");
db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, NULL, 0, 0)").run(id);
const busy = (flag) => db.prepare("UPDATE conversation_summaries SET not_fully_idle = ? WHERE conversation_id = ?").run(flag ? 1 : 0, id);
const out = (text) => process.stdout.write(text);
const prompt = () => out("\x1b[H\x1b[2J Welcome to the Antigravity CLI.\r\n\r\n > \r\n ? for shortcuts\r\n");
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\n");
out("\x1b[?1049h");
prompt();
log({ ready: true, lock });
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let line = "";
function turn(text, ms) {
  busy(true);
  // agy repaints its spinner line while it works.
  let frame = 0;
  const spinner = setInterval(() => out("\x1b[H\x1b[2J  Thinking " + "|/-\\"[frame++ % 4] + "  (esc to interrupt)\r\n"), 200);
  setTimeout(() => {
    clearInterval(spinner);
    busy(false);
    prompt();
  }, ms);
}
process.stdin.on("data", (data) => {
  const text = data.toString();
  if (text.includes("\x03") || text.includes("\x04")) {
    out("\x1b[?1049l");
    process.exit(0);
  }
  line += text.replace(/\x1b\[20[01]~/g, "");
  if (line.includes("\r")) {
    const sent = line.replace(/[\x00-\x1f\x7f]/g, "");
    line = "";
    log({ received: sent });
    turn(sent, /slow/.test(sent) ? 8000 : 800);
  }
});
// Work agy does with its prompt on screen (a subagent's, say): only its
// conversation list says so. The test starts it with a file.
let background = false;
let dialog = false;
setInterval(() => {
  const now = fs.existsSync(LOG + ".background");
  if (now !== background) busy((background = now));
  // A permission dialog, painted with agy's own strings; its flags left clear.
  const asking = fs.existsSync(LOG + ".dialog");
  if (asking !== dialog) {
    dialog = asking;
    if (asking) out("\x1b[H\x1b[2J Requesting permission for:\r\n  rm -rf build\r\n\r\n > Yes, allow tool call\r\n   No, deny tool call\r\n");
    else prompt();
  }
}, 100);
setTimeout(() => process.exit(0), 170000);
`;

test("a relay addressed by tab link reaches an idle Antigravity session only after Send", async () => {
  test.skip(process.platform !== "linux", "the stand-in agy is found by its presence lock through /proc");
  test.setTimeout(180_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-relay-agy-")));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const notes = join(root, "notes");
  const bin = join(root, "bin");
  const log = join(root, "agy.log");
  await Promise.all([home, userHome, notes, bin].map((dir) => mkdir(dir)));
  const script = join(root, "fake-agy.cjs");
  await writeFile(script, FAKE_AGY.replace("__LOG__", JSON.stringify(log)).replace("__CONVERSATION__", JSON.stringify(CONVERSATION)));
  // The census knows agy by its process name, so the stand-in runs as "agy".
  await writeFile(join(bin, "agy"), `#!/bin/bash\nNODE_NO_WARNINGS=1 exec -a agy ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  await chmod(join(bin, "agy"), 0o755);
  const shell = join(bin, "bash");
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await chmod(shell, 0o755);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(SPARK|CODARA)_/.test(key)) env[key] = value;
  }
  for (const key of ["SPARK_E2E_BACKGROUND", "CODARA_CHROME_LINK", "CODARA_DISABLE_KEYCHAIN"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: userHome,
    USERPROFILE: userHome,
    SHELL: shell,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-notes",
      workspaces: [{ id: "ws-notes", name: "Notes", cwd: notes, color: "#78A8FF", workers: [] }],
    }),
  );
  const call = (method: string, params: Record<string, unknown> = {}) =>
    rpcRaw({ home }, method, params, { timeoutMs: 60_000 }) as Promise<{ result?: any; error?: { message: string } }>;
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await call(method, params);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const received = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((text) => JSON.parse(text) as { received?: string })
      .flatMap((entry) => (entry.received === undefined ? [] : [entry.received]));
  const say = (text: string) => console.log(`[relay-agy] ${text}`);

  const app = await electron.launch({ args: ["."], env });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-notes"]')).toBeVisible({ timeout: 30_000 });

    const created = await request("terminal.create", { cwd: notes, title: "Draft the notes", command: "agy" });
    const link = `codara://tab/ws-notes/${created.tabId}`;
    await expect.poll(async () => (await readFile(log, "utf8").catch(() => "")).includes('"ready":true'), { timeout: 30_000 }).toBe(true);
    const listed = async () =>
      ((await request("session.list_all")).sessions as Array<{ id: string; runtime: string; state: string }>).find(
        (session) => session.id === created.paneId,
      );
    await expect.poll(async () => (await listed())?.runtime, { timeout: 30_000 }).toBe("antigravity");
    await expect.poll(async () => (await listed())?.state, { timeout: 30_000 }).toMatch(/^(idle|done)$/);
    say(`stand-in agy idle in pane ${created.paneId}, addressed as ${link}`);

    const status = await request("session.status", { id: link });
    expect(status).toMatchObject({ id: created.paneId, runtime: "antigravity", startedHere: false });

    const relay = await request("session.relay", { target: link, sender: "Grok Bot", reason: "The nightly check failed", text: "Please summarise the notes" });
    expect(relay.status).toBe("pending");
    say(`relay ${relay.relayId}: pending`);
    await page.waitForTimeout(1_500);
    expect(await received(), "nothing is typed before Send").toEqual([]);

    await page.locator("button.nc-bell").click();
    const card = page.locator(`[data-relay-id="${relay.relayId}"]`);
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card.locator(".nc-relay-who")).toContainText("From Grok Bot to");
    const dir = process.env.CODARA_PROOF_DIR;
    if (dir) await page.screenshot({ path: join(dir, "relay-antigravity-approval.png") });
    await card.getByRole("button", { name: "Send" }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(received, { timeout: 20_000 }).toEqual(["[Relayed from Grok Bot, approved by you] Please summarise the notes"]);
    expect((await request("session.relay", { relayId: relay.relayId })).status).toBe("sent");
    say(`relay ${relay.relayId}: sent; the pane received ${JSON.stringify((await received())[0])}`);

    // agy marks itself busy for a slow turn: refused at once, and nothing typed.
    await request("terminal.write", { paneId: created.paneId, text: "a slow task" });
    await expect.poll(async () => (await received()).length, { timeout: 15_000 }).toBe(2);
    const refused = await call("session.relay", { target: link, sender: "Grok Bot", text: "And then this" });
    expect(refused.error?.message ?? "").toMatch(/cannot take a message now: it is working/);
    say(`while agy works: ${refused.error?.message}`);
    await page.waitForTimeout(1_000);
    expect((await received()).length).toBe(2);

    await expect.poll(async () => (await listed())?.state, { timeout: 30_000 }).toMatch(/^(idle|done)$/);
    // Accepted once the slow turn has ended; it waits for Send.
    let waiting: { relayId?: string } = {};
    await expect
      .poll(
        async () => {
          const response = await call("session.relay", { target: link, sender: "Grok Bot", text: "Held until agy is idle" });
          waiting = response.result ?? {};
          return response.error?.message ?? response.result?.status;
        },
        { timeout: 30_000, intervals: [1_000] },
      )
      .toBe("pending");
    // The screen keeps showing the prompt while agy marks the conversation
    // busy: agy's own word refuses it, the screen alone does not let it in.
    await writeFile(`${log}.background`, "");
    await page.waitForTimeout(500);
    const flagged = await call("session.relay", { target: link, sender: "Grok Bot", text: "And then this" });
    expect(flagged.error?.message ?? "").toMatch(/cannot take a message now: it is working \(agy marks it working\)/);
    say(`prompt on screen, agy busy: ${flagged.error?.message}`);
    // At Send, too: the relay made while agy was idle waits.
    const held = page.locator(`[data-relay-id="${waiting.relayId}"]`);
    await expect(held).toBeVisible({ timeout: 10_000 });
    await held.getByRole("button", { name: "Send" }).click();
    await expect(held.getByRole("alert")).toContainText("agy marks it working", { timeout: 10_000 });
    expect((await request("session.relay", { relayId: waiting.relayId })).status).toBe("pending");
    say(`Send while agy busy: still pending (${(await held.getByRole("alert").textContent())?.trim()})`);
    await rm(`${log}.background`);
    await held.getByRole("button", { name: "Dismiss" }).click();
    expect((await received()).length).toBe(2);

    // A permission dialog with agy's flags clear (the worst case: whether
    // agy keeps its busy flag up during a dialog is not known): its words on
    // screen still refuse the relay, so no Enter answers the dialog.
    await writeFile(`${log}.dialog`, "");
    await expect
      .poll(async () => (await call("session.relay", { target: link, sender: "Grok Bot", text: "Into a dialog" })).error?.message ?? "accepted", {
        timeout: 15_000,
        intervals: [500],
      })
      .toMatch(/waiting for the user/);
    say("permission dialog on screen, agy flags clear: refused, waiting for the user");
    await rm(`${log}.dialog`);
    expect((await received()).length).toBe(2);

    // A link that names no open tab, and a malformed one.
    const gone = await call("session.relay", { target: "codara://tab/ws-notes/tab-closed", sender: "Grok Bot", text: "hi" });
    expect(gone.error?.message ?? "").toMatch(/no open tab has that link/);
    const bad = await call("session.status", { id: "codara://tab/ws-notes" });
    expect(bad.error?.message ?? "").toMatch(/not a codara:\/\/tab link/);
    say("unknown and malformed links refused");
  } finally {
    await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
