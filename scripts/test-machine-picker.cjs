#!/usr/bin/env node
// test-runner: heavy (launches headless Chromium)
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");

async function main() {
  const root = path.resolve(__dirname, "..");
  const { outputFiles } = await esbuild.build({
    stdin: {
      resolveDir: root,
      loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client";
        import WhereLaunch from "./src/renderer/src/components/machines/WhereLaunch";
        import MachinesSettings from "./src/renderer/src/components/machines/MachinesSettings";
        import { publishAgentBoardSources } from "./src/renderer/src/components/agent-board/agentBoardSources";
        const cwd = "/tmp/fake-home/repo";
        publishAgentBoardSources({ activeWorkspaceId: "w0", openMachineTab: (...args) => window.tabs.push(args),
          workspaces: [cwd, "ssh://dev/unrelated", "ssh://dev/src/repo"].map((cwd, i) => ({ id: "w" + i, cwd })) });
        window.picks = [];
        window.unreadable = (on) => { dev.stats = on ? null : devStats; };
        window.tabs = [];
        const base = { agents: [], orphanSessions: [], state: "connected" };
        const stats = { os: "linux", cpus: 2, memTotalBytes: null, diskFreeBytes: null, load1: 0.1 };
        const dev = { ...base, kind: "ssh", id: "dev", label: "dev", address: "alice@dev",
          orphanSessions: [{ name: "codara-away", createdAt: 1792883114000, cwd: "/original" }],
          stats: { ...stats, clis: ["claude", "tmux"], cpuPercent: 20, loginHints: ["claude"] } };
        const devStats = dev.stats;
        window.spark = {
          preferences: { load: async () => ({ machinesEnabled: true }), onChanged: () => () => {} },
          remote: {
            listHosts: async () => [dev],
            onStatus: (cb) => { window.disconnect = () => { dev.state = "disconnected"; cb(); }; return () => {}; },
            browse: async () => ({ path: "/src/repo", entries: [], parent: "/" }),
          },
          agentCliUpdates: { installed: async () => ["codex"] },
          machines: {
            tools: async (...args) => { window.forced = args; },
            snapshot: async () => ({ machines: [{ ...base, kind: "local", id: "local", label: "This computer",
              stats: { ...stats, clis: ["codex"], cpuPercent: 60 } }, dev] }),
            inspect: async (folder) => {
              if (folder.includes("missing")) throw Error("missing");
              return { branch: "topic", changed: folder !== cwd, repository: folder === cwd ? "repo" : window.originId ?? "repo" };
            },
          },
        };
        const root = createRoot(document.querySelector("main"));
        window.showMachines = () => { dev.state = "connected"; window.originId = "repo"; root.render(<MachinesSettings />); };
        let instance = 0;
        window.hideDev = () => { dev.hidden = true; dev.state = "connected"; window.originId = "repo"; window.picks = []; localStorage.clear(); };
        window.showOfflineMachines = (workspaces) => {
          publishAgentBoardSources({ activeWorkspaceId: "w0", workspaces: workspaces.map((cwd, i) => ({ id: "w" + i, cwd })) });
          dev.state = "disconnected";
          root.render(<MachinesSettings key={++instance} />);
        };
        window.openPicker = (paneCwd = cwd) => root.render(<WhereLaunch key={++instance} paneCwd={paneCwd} onPick={(...args) => window.picks.push(args)}>
          {({ available, unread, disabled, detail, pick }) => unread ? "agents unread" : available.map((id) =>
            <button key={id} disabled={disabled} onClick={() => pick(id)}>{id} {detail(id)}</button>)}
        </WhereLaunch>);
        openPicker();
      `,
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    alias: { "@shared": path.join(root, "src/shared") },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("https://example.test/", (route) => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
    await page.goto("https://example.test/");
    await page.addScriptTag({ content: outputFiles[0].text });
    const button = (name) => page.getByRole("button", { name });
    const pathField = page.getByLabel("Working folder");
    const launch = button(/claude on dev/);
    await expect(button("codex")).toBeEnabled();
    await expect(button(/Suggested · dev/)).toBeVisible();
    await page.getByRole("radio", { name: "dev" }).click();
    await expect(button("codex")).toHaveCount(0);
    await expect(pathField).toHaveValue("");
    await expect(launch).toBeDisabled();
    await pathField.fill("/missing");
    await expect(page.getByRole("status")).toContainText("unavailable");
    await button("Browse").click();
    await button("Open this folder").click();
    await expect(page.getByRole("status")).toContainText("topic · Uncommitted changes");
    await expect(launch).toContainText("Login found");
    await button("Pin").click();
    await page.evaluate(() => openPicker());
    await expect(button("Unpin")).toBeVisible();
    await expect(pathField).toHaveValue("/src/repo");
    await launch.click();
    await page.evaluate(() => { window.unreadable(true); });
    await button("Refresh").click();
    await expect(page.getByText("agents unread")).toBeVisible();
    await expect(page.getByRole("button", { name: /codex/ })).toHaveCount(0);
    assert.deepEqual(await page.evaluate(() => window.forced), ["dev", true], "Refresh reads the chosen machine again");
    await page.evaluate(() => { window.unreadable(false); });
    await button("Refresh").click();
    await expect(launch).toBeEnabled();
    await expect(page.getByText("agents unread")).toHaveCount(0);
    await page.evaluate(() => { window.originId = "different"; });
    await launch.click();
    await expect(launch).toBeDisabled();
    await page.evaluate(() => window.disconnect());
    await expect(page.getByText(/dev offline/)).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.picks), [["claude", "ssh://dev/src/repo"]]);
    await page.evaluate(() => window.showMachines());
    await button("Reconnect").click();
    await button("New tab").click();
    await expect(pathField).toHaveValue("/src/repo");
    await button("Claude Code").click();
    assert.deepEqual(await page.evaluate(() => window.tabs), [
      ["ssh://dev/original", undefined, { hostId: "dev", name: "codara-away", createdAt: 1792883114000 }],
      ["ssh://dev/src/repo", "claude --dangerously-skip-permissions"],
    ]);

    // A host the user hid is no new destination, but the workspace on it still launches there.
    await page.evaluate(() => { hideDev(); openPicker(); });
    await expect(button("codex")).toBeEnabled();
    await expect(page.getByRole("radio", { name: "dev" })).toHaveCount(0);
    await expect(button(/Suggested · dev/)).toHaveCount(0);
    await page.evaluate(() => openPicker("ssh://dev/src/repo"));
    await expect(page.getByRole("radio", { name: "dev" })).toBeChecked();
    await expect(page.getByText(/dev offline/)).toHaveCount(0);
    await launch.click();
    await expect.poll(() => page.evaluate(() => window.picks)).toEqual([["claude", "ssh://dev/src/repo"]]);
    const card = page.locator('[data-machine-id="dev"]');
    await page.evaluate(() => showOfflineMachines(["ssh://dev/src/repo"]));
    await expect(card.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
    await page.evaluate(() => showOfflineMachines([]));
    await expect(page.locator('[data-machine-id="local"]')).toBeVisible();
    await expect(card).toHaveCount(0);
    console.log("Where checks the chosen folder, filters host tools, pins and rejects a replaced or offline checkout");
  } finally {
    await browser.close();
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
