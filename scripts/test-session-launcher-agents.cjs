#!/usr/bin/env node
// test-runner: heavy (launches headless Chromium)
"use strict";

// Home and New session show the agents of the workspace's own machine. In an SSH
// workspace that is the host's list and never this computer's: while it is
// read, when it is empty or cannot be read, when the host drops, and when an
// answer for the previous workspace arrives late. Open shell works throughout.
//
//   node scripts/test-session-launcher-agents.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");

// What Home shows besides its agents: read from other places, tested elsewhere.
const beside = {
  name: "beside",
  setup(build) {
    build.onResolve({ filter: /\/(HomeWidgets|HomeComposer|GuestSessionHistory)$/ }, ({ path: at }) => ({ path: at, namespace: "beside" }));
    build.onLoad({ filter: /.*/, namespace: "beside" }, () => ({ contents: "export default () => null; export const PlacePicker = () => null;", loader: "js" }));
  },
};

async function check(surface) {
  const home = surface === "Home";
  const root = path.resolve(__dirname, "..");
  const { outputFiles } = await esbuild.build({
    stdin: {
      resolveDir: root,
      loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client";
        import SessionLauncher from "./src/renderer/src/components/session-search/SessionLauncher";
        import HomePage from "./src/renderer/src/components/home/HomePage";
        window.calls = [];
        window.connects = [];
        window.started = [];
        window.shells = 0;
        const listeners = new Set();
        window.emitStatus = (hostId, state) => listeners.forEach((cb) => cb({ hostId, state }));
        window.answer = (index, result) => result ? window.calls[index].resolve(result) : window.calls[index].reject(Error("gone"));
        window.spark = {
          agentCliUpdates: { installed: async () => ["claude", "codex"] },
          remote: {
            onStatus: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
            connect: async (hostId) => { window.connects.push(hostId); },
          },
          machines: {
            tools: (hostId, refresh) => new Promise((resolve, reject) => window.calls.push({ hostId, refresh, resolve, reject })),
          },
        };
        const root = createRoot(document.querySelector("main"));
        // No key: the hook itself must drop the previous host's answer.
        const workspace = (hostId) => ({ id: "test", name: "test", cwd: "/test", color: "#888", workers: [], ...(hostId ? { remote: { hostId } } : {}) });
        window.show = (hostId) => root.render(${home} ? <HomePage workspace={workspace(hostId)} hints={{}}
          onStart={({ command, view }) => window.started.push(command, view)} onShell={() => window.shells++} onGuestResume={() => {}} />
          : <SessionLauncher cwd={null} guest={{ hostId, workspaceId: "test" }} hints={{}}
          onStart={(command) => window.started.push(command)} onShell={() => window.shells++} onClose={() => {}} />);
      `,
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" }, plugins: [beside],
    alias: { "@shared": path.join(root, "src/shared") },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("https://example.test/", (route) => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
    await page.goto("https://example.test/");
    await page.addScriptTag({ content: outputFiles[0].text });
    const agents = page.locator(".session-choice");
    const status = page.getByRole("status");
    const button = (name) => page.getByRole("button", { name });
    const show = (hostId) => page.evaluate((id) => window.show(id), hostId);
    const calls = () => page.evaluate(() => window.calls.map(({ hostId, refresh }) => [hostId, refresh]));
    const answer = (index, result) => page.evaluate(([i, r]) => window.answer(i, r), [index, result]);
    const connected = (tools) => ({ state: "connected", tools });
    let shells = 0;
    const shellWorks = async () => {
      await button("Open shell").click();
      assert.equal(await page.evaluate(() => window.shells), ++shells);
    };

    await show("box");
    await expect(status).toHaveText("Checking agents on box…");
    await expect(agents).toHaveCount(0);
    await shellWorks();
    await answer(0, connected(["pi", "omp"]));
    await expect(agents).toHaveText(["Pi", "Oh My Pi"]);
    await expect(status).toHaveCount(0);
    await agents.nth(1).click();
    assert.deepEqual(await page.evaluate(() => window.started), home ? ["omp", "chat"] : ["omp"], "an agent on a host opens the way the switch says");
    for (let i = 0; i < 3; i++) await show("box");
    assert.deepEqual(await calls(), [["box", false]], "rendering again reads nothing");

    // The second host answers first; the first host's late answer is dropped.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await show("other");
    await expect(agents).toHaveCount(0);
    await expect(status).toHaveText("Checking agents on other…");
    await answer(2, connected([]));
    await expect(status).toContainText("No agents found on other.");
    await answer(1, connected(["claude"]));
    await expect(agents).toHaveCount(0);
    await shellWorks();

    await button("Refresh").click();
    await expect(status).toHaveText("Checking agents on other…");
    assert.deepEqual((await calls()).at(-1), ["other", true]);
    assert.equal(await page.evaluate(() => document.activeElement?.className), home ? "home-agents" : "session-agents", "keys still reach the launcher");
    await answer(3, null);
    await expect(status).toContainText("Couldn’t check agents on other.");
    await expect(agents).toHaveCount(0);
    await page.evaluate(() => window.emitStatus("other", "disconnected"));
    await expect(status).toContainText("other is not connected.");
    await expect(agents).toHaveCount(0);

    await button("Connect").click();
    assert.deepEqual(await page.evaluate(() => window.connects), ["other"]);
    await page.evaluate(() => window.emitStatus("other", "connecting"));
    await expect(status).toHaveText("Connecting to other…");
    await page.evaluate(() => window.emitStatus("other", "connected"));
    await answer(4, connected(null));
    await expect(status).toContainText("Couldn’t check agents on other.");
    await expect(agents).toHaveCount(0);
    await shellWorks();
    await button("Refresh").click();
    await answer(5, connected(["pi"]));
    await expect(agents).toHaveText(["Pi"]);

    await page.evaluate(() => window.emitStatus("box", "disconnected"));
    await expect(agents).toHaveText(["Pi"]);
    await page.evaluate(() => window.emitStatus("other", "disconnected"));
    await expect(agents).toHaveCount(0);
    await expect(status).toContainText("other is not connected.");
    await shellWorks();

    const before = (await calls()).length;
    await show(null);
    await expect(agents).toHaveText(["Claude Code", "Codex"]);
    await show("box");
    await expect(agents).toHaveCount(0);
    assert.equal((await calls()).length, before + 1);
    assert.deepEqual(errors, []);
    console.log(`${surface} lists only the workspace machine's agents and keeps the shell within reach`);
  } finally {
    await browser.close();
  }
}

async function main() {
  for (const surface of ["New session", "Home"]) await check(surface);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
