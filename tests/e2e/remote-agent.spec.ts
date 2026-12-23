import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Agents on an SSH machine (Machines phase 1, src/main/remote/remote-agents.ts)
// against a real sshd and tmux in a throwaway container
// (tests/e2e/fixtures/ssh-host, started by scripts/ssh-test-host.cjs). The
// container's `claude` is a fake that prints the real banner and turn
// footers and logs every launch, so a second start would show.
//
// With the machines preference on, a Claude pane in an SSH workspace runs
// in tmux on the machine, keeps running when Studio quits, is attached to
// again (not started again) when the pane is restored, and ends when the
// pane is closed. With it off nothing changes: no tmux.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { dockerAvailable, startSshTestHost } = require("../../scripts/ssh-test-host.cjs") as {
  dockerAvailable: () => Promise<boolean>;
  startSshTestHost: (opts: { dir: string }) => Promise<SshTestHost>;
};

interface SshTestHost {
  id: string;
  port: number;
  keyPath: string;
  user: string;
  projectPath: string;
  exec: (command: string) => Promise<string>;
  stop: () => Promise<void>;
}

interface Fixture {
  root: string;
  userDataDir: string;
  home: string;
  host: SshTestHost;
}

const HOST_ID = "testhost";
const WS_ID = "ws-remote";
const TMUX = "tmux -L codara -f /dev/null";
// Machines is on by default; only the user's own choice turns it off.
const SWITCHED_OFF = { machinesEnabled: false, machinesEnabledChosen: true };

test.skip(process.platform !== "linux", "The SSH test host is a Linux container");

test("SSH history is opt-in and restores a guest shell after Studio restarts", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(100_000);
  const fixture = await prepare({ prefs: { restoreAgentSessions: true } });
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    let page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().click();
    await expect(page.locator(".xterm-helper-textarea").first()).toBeVisible();
    const [id] = await paneIds(page);
    await typeInPane(page, id, "touch /tmp/ready");
    await expect.poll(() => fixture.host.exec("test ! -e /tmp/ready || echo ready")).toContain("ready");
    await page.evaluate((id) => window.spark.terminalScrollback.flush(id), id);
    expect(await fixture.host.exec('test ! -d "$HOME/.codara-terminal-history" || echo saved')).toBe("");
    await page.getByTitle("Workspace actions").first().click();
    await page.getByRole("menuitem", { name: "Save terminal history on SSH host" }).click();
    await expect.poll(() => page.evaluate(async () => (await window.spark.state.load()).workspaces[0]?.remote?.guestHistory)).toBe(true);
    await typeInPane(page, id, "printf 'GUEST-%s\\n' RESTART-MARK; touch /tmp/printed");
    await expect.poll(() => fixture.host.exec("test ! -e /tmp/printed || echo printed")).toContain("printed");
    await page.evaluate((id) => window.spark.terminalScrollback.flush(id), id);
    expect(await fixture.host.exec('stat -c %a "$HOME"/.codara-terminal-history/*')).toContain("600");
    expect(await page.evaluate(() => window.spark.terminalScrollback.usage())).toEqual({ files: 0, bytes: 0 });
    await app.close();
    app = null;
    app = await launch(fixture);
    page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().click();
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("GUEST-RESTART-MARK");
    await typeInPane(page, id, "touch /tmp/reopened");
    await expect.poll(() => fixture.host.exec("test ! -e /tmp/reopened || echo reopened")).toContain("reopened");
    const input = page.locator(".xterm-helper-textarea").first();
    await input.press("Control+f");
    const find = page.getByPlaceholder("Find", { exact: true }).first();
    await find.fill("GUEST-RESTART-MARK");
    await find.press("Enter");
    await input.press("Control+Shift+c");
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toBe("GUEST-RESTART-MARK");
  } finally {
    await app?.close();
    await cleanup(fixture);
  }
});

async function captureLauncher(page: Page, file: string) {
  const shots = process.env.CODARA_E2E_SHOTS;
  if (!shots) return;
  // Electron can reject a capture before the first frame after a resize.
  await expect(async () => {
    await page.screenshot({ path: join(shots, file) });
  }).toPass({ timeout: 5000 });
}

test("an SSH workspace offers only the agents its own login shell finds", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(120_000);
  const fixture = await prepare({ prefs: {} });
  let app: ElectronApplication | null = null;
  try {
    // Only an interactive shell gets this PATH, and it leaves the fake claude out.
    await fixture.host.exec(
      'mkdir -p "$HOME/tools/bin"; for c in pi omp; do printf "#!/bin/sh\\necho FAKE-$c; exec sleep 600\\n" > "$HOME/tools/bin/$c"; ' +
        'chmod 755 "$HOME/tools/bin/$c"; done; echo \'PATH="$HOME/tools/bin:/usr/bin:/bin"\' >> "$HOME/.bashrc"',
    );
    app = await launch(fixture, { CODARA_E2E_SEED_TERMINAL: "0" });
    const page = await app.firstWindow();
    const launcher = page.getByRole("region", { name: "Start a session" });
    await expect(launcher).toBeVisible({ timeout: 30_000 });
    await expect(launcher.getByRole("button", { name: "Open shell" })).toBeEnabled();
    const connect = launcher.getByRole("button", { name: "Connect" });
    const choices = launcher.locator(".session-agents .session-choice");
    await expect(connect.or(choices.first())).toBeVisible({ timeout: 30_000 });
    if (await connect.isVisible()) await connect.click();
    await expect(choices).toHaveText(["Pi", "Oh My Pi"], { timeout: 30_000 });
    await captureLauncher(page, "codara-remote-agent-launcher.png");
    await choices.first().click();
    await expect.poll(() => sessions(fixture.host), { timeout: 30_000 }).toHaveLength(1);
    const [name] = await sessions(fixture.host);
    await expect.poll(() => screen(fixture.host, name.slice("codara-".length)), { timeout: 15_000 }).toContain("FAKE-pi");

    await page.getByTitle("Add pane…").first().click();
    await page.getByRole("menuitem", { name: "Agent", exact: true }).click();
    const grid = page.locator(".pane-agent-grid").getByRole("menuitem");
    await expect(grid).toHaveText(["Pi", "Oh My Pi"], { timeout: 20_000 });
    await captureLauncher(page, "codara-remote-agent-plus.png");
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

test("past sessions are searched, previewed and resumed on the guest, and Studio saves none of it", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(150_000);
  const fixture = await prepare({ prefs: { restoreAgentSessions: true } });
  let app: ElectronApplication | null = null;
  const piId = "00000000-0000-4000-8000-0000000000a1";
  const ompId = "00000000-0000-4000-8000-0000000000b2";
  const deletedId = "00000000-0000-4000-8000-0000000000c3";
  const transcript = (id: string, asked: string, answered: string) => [
    { type: "session", id, cwd: fixture.host.projectPath },
    { type: "message", message: { role: "user", content: asked } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: answered }] } },
  ].map((row) => JSON.stringify(row)).join("\n");
  const put = (path: string, text: string) =>
    fixture.host.exec(`mkdir -p "$(dirname "${path}")" && printf '%s\\n' '${text}' > "${path}"`);
  try {
    await put(`$HOME/.pi/agent/sessions/--home-dev-project--/2026-01-01T00-00-00-000Z_${piId}.jsonl`,
      transcript(piId, "Repair the walrus parser", "PREVIEW-MARK-PI"));
    await put(`$HOME/.omp/agent/sessions/-project/2026-01-01T00-00-00-000Z_${ompId}.jsonl`,
      transcript(ompId, "Tune the harness", "PREVIEW-MARK-OMP"));
    // As Pi leaves them under Ubuntu's umask 002, and too old to be in use.
    const disposable = `$HOME/.pi/agent/sessions/--home-dev-project--/2026-01-01T00-00-00-000Z_${deletedId}.jsonl`;
    await put(disposable, transcript(deletedId, "Disposable narwhal", "PREVIEW-MARK-DELETE"));
    await fixture.host.exec(`chmod 775 "$(dirname "${disposable}")" && touch -d "1 hour ago" "${disposable}"`);
    for (const agent of ["pi", "omp"]) {
      await put(`$HOME/.local/bin/${agent}`, `#!/bin/sh\necho "${agent} $* in $PWD" >> /tmp/past-launches.log\nexec sleep 600`);
      await fixture.host.exec(`chmod 755 "$HOME/.local/bin/${agent}"`);
    }
    const resumed = () => fixture.host.exec("cat /tmp/past-launches.log 2>/dev/null || true");

    app = await launch(fixture);
    let page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().click();
    const open = async () => {
      await page.getByRole("button", { name: "New session", exact: true }).click();
      return page.getByTestId("guest-session-history");
    };
    let history = await open();
    await expect(history.getByRole("button", { name: /Repair the walrus parser/ })).toBeVisible({ timeout: 30_000 });
    await expect(history.getByRole("button", { name: /Tune the harness/ })).toBeVisible();

    // The sshd process serving the delete hides its open files from the user.
    await history.getByRole("button", { name: /Disposable narwhal/ }).click();
    await expect(page.getByTestId("guest-session-preview")).toContainText("PREVIEW-MARK-DELETE");
    await history.getByRole("button", { name: "Delete…" }).click();
    await history.getByRole("button", { name: "Delete permanently" }).click();
    await expect(history.getByText(/^Deleted the transcript on/)).toBeVisible({ timeout: 20_000 });
    expect(await fixture.host.exec('ls "$HOME/.pi/agent/sessions/--home-dev-project--"')).toBe(`2026-01-01T00-00-00-000Z_${piId}.jsonl\n`);

    await history.getByRole("combobox").fill("walrus");
    await expect(history.getByRole("option")).toHaveCount(1);
    await expect(page.getByTestId("guest-session-preview")).toHaveCount(0);
    await history.getByRole("option").click();
    await expect(page.getByTestId("guest-session-preview")).toContainText("PREVIEW-MARK-PI");
    await captureLauncher(page, "guest-sessions.png");
    await history.getByRole("button", { name: /Resume in a new tab/ }).click();
    await expect.poll(resumed, { timeout: 20_000 }).toBe(`pi --session ${piId} in ${fixture.host.projectPath}\n`);

    history = await open();
    await history.getByRole("button", { name: /Tune the harness/ }).click();
    await expect(page.getByTestId("guest-session-preview")).toContainText("PREVIEW-MARK-OMP");
    await history.getByRole("combobox").press("Enter");
    await expect.poll(resumed, { timeout: 20_000 }).toContain(`omp --resume ${ompId} in ${fixture.host.projectPath}\n`);
    await expect.poll(async () => (await sessions(fixture.host)).length).toBe(2);

    // Restored panes attach to the agents still running; none starts again.
    await app.close();
    app = null;
    app = await launch(fixture);
    page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect.poll(async () => (await fixture.host.exec(`${TMUX} list-clients 2>/dev/null || true`)).trim(), { timeout: 30_000 }).not.toBe("");
    expect((await resumed()).trim().split("\n")).toHaveLength(2);

    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    await app.close();
    app = null;
    const secrets = [piId, ompId, deletedId, "walrus", "narwhal", "Tune the harness", "PREVIEW-MARK"];
    for (const secret of [...secrets, "guestSession"]) expect(stored).not.toContain(secret);
    for (const entry of await readdir(fixture.root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = await readFile(join(entry.parentPath, entry.name)).catch(() => Buffer.alloc(0));
      for (const secret of secrets) expect(bytes.includes(secret), `${entry.name} holds ${secret}`).toBe(false);
    }
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

test("a Claude agent on an SSH machine outlives Studio and ends with its pane", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(180_000);
  const fixture = await prepare({ prefs: {} });
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    let page = await app.firstWindow();
    const paneId = await openClaudePane(page);

    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => sessions(fixture.host), { timeout: 15_000 }).toEqual([`codara-${paneId}`]);
    expect(await launches(fixture.host)).toHaveLength(1);
    // No prefix key: C-b belongs to the agent.
    expect((await fixture.host.exec(`${TMUX} show-options -g prefix`)).trim()).toBe("prefix None");

    // A turn through tmux is still seen as one.
    await typeInPane(page, paneId, "hello there");
    await expect(page.getByRole("status", { name: /^CLAUDE working/ })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => screen(fixture.host, paneId)).toContain("Done: hello there");

    // Quitting Studio leaves the agent working on the machine.
    const [pid] = await launches(fixture.host);
    await app.close();
    app = null;
    expect(await sessions(fixture.host)).toEqual([`codara-${paneId}`]);
    expect(await alive(fixture.host, pid)).toBe(true);

    // Reopening attaches to it: the same screen, no second launch.
    app = await launch(fixture);
    page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().click();
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    expect(await launches(fixture.host)).toEqual([pid]);
    await page.screenshot({ path: join(fixture.root, "..", "codara-remote-agent-reattached.png") });
    await typeInPane(page, paneId, "again");
    await expect(page.getByRole("status", { name: /^CLAUDE working/ })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => screen(fixture.host, paneId), { timeout: 20_000 }).toContain("Done: again");
    expect(await screen(fixture.host, paneId)).toContain("Done: hello there");
    // tmux can show the reply before Studio has observed the end of the turn.
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 20_000 });

    // Closing the pane on purpose ends it.
    await page.locator(`[data-terminal-pane-id="${paneId}"]`).first().hover();
    await page.locator(`[data-terminal-pane-id="${paneId}"]`).first().getByTitle(/Close pane/i).click();
    await expect.poll(() => sessions(fixture.host), { timeout: 20_000 }).toEqual([]);
    expect(await alive(fixture.host, pid)).toBe(false);
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

test("a dropped connection brings the same agent back into its pane", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(120_000);
  const fixture = await prepare({ prefs: {} });
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    const page = await app.firstWindow();
    const paneId = await openClaudePane(page);
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await typeInPane(page, paneId, "before the drop");
    await expect.poll(() => screen(fixture.host, paneId), { timeout: 20_000 }).toContain("Done: before the drop");
    await page.getByTitle("Workspace actions").first().click();
    await page.getByRole("menuitem", { name: "Save terminal history on SSH host" }).click();
    await expect.poll(() => page.evaluate(async () => (await window.spark.state.load()).workspaces[0]?.remote?.guestHistory)).toBe(true);
    await typeInPane(page, paneId, "history enabled");
    await expect.poll(() => screen(fixture.host, paneId), { timeout: 20_000 }).toContain("Done: history enabled");
    await page.evaluate((id) => window.spark.terminalScrollback.flush(id), paneId);
    expect(await fixture.host.exec('head -n1 "$HOME"/.codara-terminal-history/*')).toContain(`codara-${paneId} `);

    // Every SSH session of the user dies on the machine; tmux does not. The
    // agent's session loses its client, then Studio attaches a new one.
    expect(await clients(fixture.host, paneId)).toBe(1);
    await fixture.host.exec("pkill -f '[s]shd: dev@' || true").catch(() => undefined);
    await expect.poll(() => clients(fixture.host, paneId), { timeout: 10_000 }).toBe(0);
    await expect.poll(() => clients(fixture.host, paneId), { timeout: 30_000 }).toBe(1);

    await typeInPane(page, paneId, "after the drop");
    await expect.poll(() => screen(fixture.host, paneId), { timeout: 30_000 }).toContain("Done: after the drop");
    expect(await launches(fixture.host)).toHaveLength(1);
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 20_000 });
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

test("with the machines preference off, a remote Claude pane runs as before, without tmux", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(90_000);
  const fixture = await prepare({ prefs: SWITCHED_OFF });
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    const page = await app.firstWindow();
    await openClaudePane(page);
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    expect(await launches(fixture.host)).toHaveLength(1);
    expect(await sessions(fixture.host)).toEqual([]);
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

test("turning the preference off later still attaches to a running agent and ends it with its pane", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(150_000);
  const fixture = await prepare({ prefs: {} });
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    let page = await app.firstWindow();
    const paneId = await openClaudePane(page);
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => sessions(fixture.host), { timeout: 15_000 }).toEqual([`codara-${paneId}`]);
    const [pid] = await launches(fixture.host);
    await app.close();
    app = null;

    await writeFile(join(fixture.userDataDir, "spark-preferences.json"), JSON.stringify(SWITCHED_OFF));
    app = await launch(fixture);
    page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().click();
    await expect.poll(() => clients(fixture.host, paneId), { timeout: 30_000 }).toBe(1);
    expect(await launches(fixture.host)).toEqual([pid]);
    expect(await alive(fixture.host, pid)).toBe(true);

    await page.locator(`[data-terminal-pane-id="${paneId}"]`).first().hover();
    await page.locator(`[data-terminal-pane-id="${paneId}"]`).first().getByTitle(/Close pane/i).click();
    await expect.poll(() => sessions(fixture.host), { timeout: 20_000 }).toEqual([]);
    expect(await alive(fixture.host, pid)).toBe(false);
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

test("updating Codara with an SSH agent open neither doubles nor strands it, and new agents start in tmux", async () => {
  test.skip(!(await dockerAvailable()), "Docker is not available");
  test.setTimeout(150_000);
  // Before the update: Machines off (as in releases without it), so the
  // agent runs directly in the SSH shell.
  const fixture = await prepare({ prefs: { ...SWITCHED_OFF, restoreAgentSessions: true } });
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    let page = await app.firstWindow();
    const paneId = await openClaudePane(page);
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    expect(await sessions(fixture.host)).toEqual([]);
    const [oldPid] = await launches(fixture.host);
    await app.close();
    app = null;
    // The update quits Codara: the agent ends with its SSH shell.
    await expect.poll(() => alive(fixture.host, oldPid), { timeout: 15_000 }).toBe(false);

    // After the update: the file still says what the old default wrote.
    await writeFile(
      join(fixture.userDataDir, "spark-preferences.json"),
      JSON.stringify({ machinesEnabled: false, restoreAgentSessions: true }),
    );
    app = await launch(fixture);
    page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().click();
    await expect(page.locator(`[data-terminal-pane-id="${paneId}"]`).first()).toBeVisible({ timeout: 30_000 });
    // Whatever the restore does, at most one Claude runs for the pane, and a
    // tmux session exists only for a pane that shows it.
    await page.waitForTimeout(8_000);
    const running = [];
    for (const pid of await launches(fixture.host)) if (await alive(fixture.host, pid)) running.push(pid);
    expect(running.length).toBeLessThanOrEqual(1);
    const shown = await paneIds(page);
    for (const name of await sessions(fixture.host)) expect(shown.map((id) => `codara-${id}`)).toContain(name);

    // A new agent now starts in tmux: Machines is on.
    const before = await sessions(fixture.host);
    const fresh = await openClaudePane(page);
    await expect.poll(async () => (await sessions(fixture.host)).sort(), { timeout: 20_000 }).toEqual([...before, `codara-${fresh}`].sort());
  } finally {
    await app?.close().catch(() => undefined);
    await cleanup(fixture);
  }
});

async function openClaudePane(page: Page): Promise<string> {
  await page.waitForLoadState("domcontentloaded");
  await page.getByRole("tab", { name: /terminals/i }).first().click();
  const before = await paneIds(page);
  await page.getByTitle("Add pane…").first().click();
  await page.getByRole("menuitem", { name: "Agent", exact: true }).click();
  await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
  let added = "";
  await expect
    .poll(async () => {
      added = (await paneIds(page)).find((id) => !before.includes(id)) ?? "";
      return added;
    }, { timeout: 15_000 })
    .not.toBe("");
  return added;
}

async function paneIds(page: Page): Promise<string[]> {
  return page
    .locator("[data-terminal-pane-id]")
    .evaluateAll((nodes) => [...new Set(nodes.map((n) => n.getAttribute("data-terminal-pane-id") ?? ""))].filter(Boolean));
}

// What the agent's screen shows, read on the machine.
async function screen(host: SshTestHost, paneId: string): Promise<string> {
  return host.exec(`${TMUX} capture-pane -p -S -200 -t '=codara-${paneId}:' 2>/dev/null || true`);
}

async function typeInPane(page: Page, paneId: string, text: string): Promise<void> {
  const input = page.locator(`[data-terminal-pane-id="${paneId}"] .xterm-helper-textarea`).first();
  await input.focus();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

async function sessions(host: SshTestHost): Promise<string[]> {
  const out = await host.exec(`${TMUX} list-sessions -F '#{session_name}' 2>/dev/null || true`);
  return out.split("\n").filter(Boolean);
}

// Terminals attached to a pane's agent session on the machine.
async function clients(host: SshTestHost, paneId: string): Promise<number> {
  const out = await host.exec(`${TMUX} list-clients -t '=codara-${paneId}' 2>/dev/null || true`);
  return out.split("\n").filter(Boolean).length;
}

async function launches(host: SshTestHost): Promise<number[]> {
  const out = await host.exec("cat /tmp/claude-launches.log 2>/dev/null || true");
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => Number(line.split(" ")[0]));
}

async function alive(host: SshTestHost, pid: number): Promise<boolean> {
  return (await host.exec(`kill -0 ${pid} 2>/dev/null && echo yes || echo no`)).trim() === "yes";
}

async function prepare({ prefs }: { prefs: Record<string, unknown> }): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-remote-agent-e2e-"));
  const userDataDir = join(root, "user-data");
  const home = join(root, "home");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const host = await startSshTestHost({ dir: join(root, "ssh") });
  // The user's ssh already knows the machine, so connecting asks nothing
  // (machines.spec.ts covers the question).
  const hostKeys = await host.exec("cat /etc/ssh/ssh_host_*_key.pub");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(
    join(home, ".ssh", "known_hosts"),
    hostKeys
      .split("\n")
      .filter(Boolean)
      .map((line) => `[127.0.0.1]:${host.port} ${line.split(" ").slice(0, 2).join(" ")}`)
      .join("\n") + "\n",
  );
  await writeFile(
    join(userDataDir, "spark-remote-hosts.json"),
    JSON.stringify([
      { id: HOST_ID, host: "127.0.0.1", port: host.port, username: host.user, identityFile: host.keyPath, source: "manual" },
    ]),
  );
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [
        {
          id: WS_ID,
          name: "remote",
          cwd: `ssh://${HOST_ID}${host.projectPath}`,
          remote: { hostId: HOST_ID },
          color: "#34D3C3",
          workers: [],
        },
      ],
      activeWorkspaceId: WS_ID,
    }),
  );
  await writeFile(join(userDataDir, "spark-preferences.json"), JSON.stringify(prefs));
  return { root, userDataDir, home, host };
}

async function launch(fixture: Fixture, extra: Record<string, string> = {}): Promise<ElectronApplication> {
  return electron.launch({
    args: ["."],
    env: {
      ...process.env,
      // The user's own ~/.ssh (keys, config, agent) must never be used.
      HOME: fixture.home,
      SSH_AUTH_SOCK: "",
      SPARK_USER_DATA_DIR: fixture.userDataDir,
      CODARA_HOME_DIR: fixture.userDataDir,
      SPARK_HOME_DIR: fixture.userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      ...extra,
    },
  });
}

async function cleanup(fixture: Fixture): Promise<void> {
  await fixture.host.stop();
  await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
}
