import { test, expect } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// session.start with no `group`, through the real app: the session's tab joins
// the group its caller's tab is in. A name still wins, a blank one asks for a
// loose tab, and another workspace never gets the caller's group. Which group
// is picked is scripts/test-session-tab-group.cjs.

const FAKE_CLAUDE = `#!/usr/bin/env node
process.stdout.write("Claude Code v2.1.300\\r\\n> \\x1b]7501;app=claude:state=idle\\x07");
process.stdin.resume();
setTimeout(() => process.exit(0), 110000);
`;

test("a session started without a group joins its caller's", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(120_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-session-group-")));
  const [home, userHome, cwdA, cwdB, bin] = ["home", "user-home", "a", "b", "bin"].map((name) => join(root, name));
  await Promise.all([home, userHome, cwdA, cwdB, bin].map((dir) => mkdir(dir)));
  const shell = join(bin, "bash");
  await writeFile(join(bin, "claude"), FAKE_CLAUDE);
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await Promise.all([chmod(join(bin, "claude"), 0o755), chmod(shell, 0o755)]);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-a",
      workspaces: [
        { id: "ws-a", name: "A", cwd: cwdA, color: "#42D6C7", workers: [] },
        { id: "ws-b", name: "B", cwd: cwdB, color: "#78A8FF", workers: [] },
      ],
    }),
  );
  const grant = { callerWorkspaceId: "ws-a", callerName: "A", targetWorkspaceId: "ws-b", targetName: "B" };
  await writeFile(
    join(home, "cross-workspace-grants.json"),
    JSON.stringify({ version: 1, grants: [{ ...grant, grantedAt: new Date().toISOString() }] }),
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (!/^(SPARK|CODARA)_/.test(key) || key === "SPARK_E2E_BACKGROUND")) env[key] = value;
  }
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: userHome,
    USERPROFILE: userHome,
    SHELL: shell,
    CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });
  const request = async (method: string, params: Record<string, unknown>) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 60_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env });
    const page = await app.firstWindow();
    await expect(page.locator('[data-workspace-id="ws-a"]')).toBeVisible({ timeout: 30_000 });
    const pidFile = join(root, "agent.pid");
    await request("terminal.create", {
      cwd: cwdA,
      title: "coordinator",
      group: "Login flow",
      command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 110'`,
    });
    const pid = async () => Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
    await expect.poll(pid, { timeout: 20_000 }).toBeGreaterThan(0);
    const caller = { callerRole: "studio", callerClient: "claude-code", callerPid: await pid() };
    const start = (extra: Record<string, unknown>) =>
      request("session.start", { ...caller, brief: "look around", runtime: "claude", ...extra });

    expect((await start({ title: "no group" })).group).toBe("Login flow");
    expect((await start({ title: "named", group: "Docs" })).group).toBe("Docs");
    expect((await start({ title: "loose", group: "" })).group).toBeUndefined();
    const away = await start({ title: "away", workspace: "ws-b" });
    expect(away.workspaceId).toBe("ws-b");
    expect(away.group).toBeUndefined();
    // A plain terminal still opens loose without a group.
    expect((await request("terminal.create", { ...caller, cwd: cwdA, title: "plain" })).group).toBeUndefined();
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
