#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// What a workspace switch reads again, on the real hook and the real tree:
//   - useWorkspaceBranches: switching reads no branch of its own, and a
//     checkout re-reads the rows of that checkout only;
//   - FileTree: coming back to an SSH workspace lists each open folder once
//     (nothing watches a remote root), and again only when that read failed;
//     a local one still lists again once its watcher is armed.
//
//   node scripts/test-workspace-refresh-scope.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function bundle(directory, name, contents) {
  await esbuild.build({
    stdin: { contents, resolveDir: ROOT, sourcefile: `${name}-harness.tsx`, loader: "tsx" },
    bundle: true,
    platform: "browser",
    format: "iife",
    outfile: path.join(directory, `${name}.js`),
    jsx: "automatic",
    alias: { "@shared": path.join(ROOT, "src", "shared"), "@": path.join(ROOT, "src", "renderer", "src") },
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  fs.writeFileSync(path.join(directory, `${name}.html`), `<!doctype html><html><body><div id="root" style="height:600px"></div><script src="${name}.js"></script></body></html>`);
  return `file://${path.join(directory, `${name}.html`)}`;
}

const BRANCHES = `import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { useWorkspaceBranches } from "./src/renderer/src/git/useWorkspaceBranches";
  const cwds = ["ssh://box/srv/app", "ssh://box/srv/app/apps/web", "ssh://box/srv/app/.wt/nested", "ssh://box/srv/other", "/local/one", "/local/two"];
  const workspaces = cwds.map((cwd) => ({ id: cwd, name: cwd, cwd, color: "#000", workers: [] }));
  function Harness() {
    const [active, setActive] = useState({ workspaceCwd: cwds[0], gitCwd: cwds[0], status: null });
    window.__setActive = setActive;
    window.__shown = useWorkspaceBranches(workspaces, active);
    return null;
  }
  createRoot(document.getElementById("root")).render(<Harness />);`;

const TREE = `import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import FileTree from "./src/renderer/src/components/FileTree";
  function Harness() {
    const [cwd, setCwd] = useState(null);
    window.__show = setCwd;
    return cwd ? <FileTree key={cwd} cwd={cwd} onOpenFile={() => {}} /> : null;
  }
  createRoot(document.getElementById("root")).render(<Harness />);`;

async function openPage(browser, url, script) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(script);
  await page.goto(url);
  await page.waitForTimeout(150);
  assert.deepEqual(errors, [], "the harness mounts without an error");
  return page;
}

async function branchChecks(browser, url) {
  const page = await openPage(browser, url, () => {
    window.__head = {
      "ssh://box/srv/app": "main",
      "ssh://box/srv/app/apps/web": "main",
      "ssh://box/srv/app/.wt/nested": "nested",
      "ssh://box/srv/other": "other",
      "/local/one": "one",
      "/local/two": "two",
    };
    window.__reads = [];
    window.spark = {
      app: { e2eBackground: true },
      git: {
        signatures: async () => ({}),
        currentBranch: async (cwd) => {
          window.__reads.push(cwd);
          return window.__head[cwd];
        },
      },
    };
  });
  const takeReads = async () => {
    await page.waitForTimeout(100);
    return page.evaluate(() => window.__reads.splice(0).sort());
  };
  // The order App goes through: the new folder with the last status still
  // there, the status cleared, then the new folder's own status.
  const status = (branch, more = {}) => ({ isRepo: true, detached: false, branch, prefix: "", ahead: 0, behind: 0, staged: [], unstaged: [], hasConflicts: false, ...more });
  let last = null;
  const settle = async (cwd, next, workspaceCwd = cwd) => {
    for (const value of [last, null, next]) {
      await page.evaluate((active) => window.__setActive(active), { workspaceCwd, gitCwd: cwd, status: value });
      await page.waitForTimeout(20);
    }
    last = next;
  };
  const report = async (cwd, next, workspaceCwd = cwd) => {
    await page.evaluate((active) => window.__setActive(active), { workspaceCwd, gitCwd: cwd, status: next });
    last = next;
  };
  const shown = (cwd) => page.evaluate((id) => window.__shown[id], cwd);

  assert.equal((await takeReads()).length, 6, "the first read covers every row once");
  await report("ssh://box/srv/app", status("main"));
  assert.deepEqual(await takeReads(), [], "a status that agrees with the row reads nothing");
  console.log("ok - every row is read once at first");

  for (const [cwd, branch] of [["ssh://box/srv/other", "other"], ["/local/one", "one"], ["/local/two", "two"], ["ssh://box/srv/app", "main"]]) {
    await settle(cwd, status(branch));
  }
  assert.deepEqual(await takeReads(), [], "no switch re-reads the rail");
  console.log("ok - switching workspaces reads no branch");

  await page.evaluate(() => {
    window.__head["ssh://box/srv/app"] = "feature";
    window.__head["ssh://box/srv/app/apps/web"] = "feature";
  });
  await report("ssh://box/srv/app", status("feature"));
  assert.deepEqual(await takeReads(), ["ssh://box/srv/app", "ssh://box/srv/app/.wt/nested", "ssh://box/srv/app/apps/web"], "only rows inside the checkout");
  assert.equal(await shown("ssh://box/srv/app"), "feature");
  assert.equal(await shown("ssh://box/srv/app/apps/web"), "feature");
  assert.equal(await shown("/local/one"), "one", "the other rows keep their branch");
  console.log("ok - a checkout re-reads the rows of that checkout only");

  await page.evaluate(() => {
    window.__head["ssh://box/srv/app"] = "main";
    window.__head["ssh://box/srv/app/apps/web"] = "main";
  });
  await settle("ssh://box/srv/app/apps/web", status("main", { prefix: "apps/web/" }));
  await takeReads();
  assert.equal(await shown("ssh://box/srv/app/apps/web"), "main");
  assert.equal(await shown("ssh://box/srv/app"), "main", "the row at the repository root follows a checkout seen from a subfolder");
  console.log("ok - a checkout made while away shows on the way back, from a subfolder too");

  await page.evaluate(() => { window.__head["ssh://box/srv/other"] = "abc1234de"; });
  await settle("ssh://box/srv/other", status("abc1234", { detached: true }));
  assert.deepEqual(await takeReads(), ["ssh://box/srv/other"]);
  await settle("/local/one", status("one"));
  await settle("ssh://box/srv/other", status("abc1234", { detached: true }));
  assert.deepEqual(await takeReads(), [], "a hash cut at another length is the same commit");
  await settle("ssh://box/srv/app", status(undefined, { error: "host unreachable" }));
  assert.deepEqual(await takeReads(), [], "a failed status says nothing about the branch");
  console.log("ok - a detached checkout and a failed status cause no repeated read");
  await page.close();
}

async function treeChecks(browser, url) {
  const page = await openPage(browser, url, () => {
    const dir = (path) => ({ name: path.split("/").pop(), path, isDir: true });
    const file = (path) => ({ name: path.split("/").pop(), path, isDir: false });
    window.__disk = {};
    for (const root of ["ssh://box/srv/app", "/local/app"]) {
      window.__disk[root] = [dir(`${root}/src`), file(`${root}/readme.txt`)];
      window.__disk[`${root}/src`] = [file(`${root}/src/a.txt`)];
    }
    window.__file = file;
    window.__lists = [];
    window.__fail = 0;
    window.__listeners = new Set();
    window.__arm = null;
    window.spark = {
      fs: {
        list: async (path) => {
          window.__lists.push(path);
          if (window.__fail > 0) {
            window.__fail -= 1;
            throw new Error("connection lost");
          }
          return window.__disk[path].map((entry) => ({ ...entry }));
        },
        addWatchRoot: async () => { await window.__arm; },
        removeWatchRoot: async () => {},
        setWatchedDirs: async () => [],
        onChanged: (listener) => {
          window.__listeners.add(listener);
          return () => window.__listeners.delete(listener);
        },
      },
    };
  });
  const show = (cwd) => page.evaluate((next) => window.__show(next), cwd);
  const takeLists = async () => {
    await page.waitForTimeout(150);
    return page.evaluate(() => window.__lists.splice(0).sort());
  };
  const row = (name) => page.getByText(name, { exact: true });
  const REMOTE = "ssh://box/srv/app";
  const LOCAL = "/local/app";

  await show(REMOTE);
  await row("src").waitFor();
  assert.deepEqual(await takeLists(), [REMOTE], "a first SSH mount lists its root once");
  await row("src").click();
  await row("a.txt").waitFor();
  assert.deepEqual(await takeLists(), [`${REMOTE}/src`]);

  await show(null);
  await page.evaluate((root) => {
    window.__disk[root].push(window.__file(`${root}/new-root.txt`));
    window.__disk[`${root}/src`].push(window.__file(`${root}/src/new-nested.txt`));
  }, REMOTE);
  await show(REMOTE);
  await row("new-root.txt").waitFor();
  await row("new-nested.txt").waitFor();
  assert.deepEqual(await takeLists(), [REMOTE, `${REMOTE}/src`], "each open folder is listed once");
  console.log("ok - a cached SSH tree lists each open folder once and shows what changed while away");

  await show(null);
  await page.evaluate((root) => {
    window.__fail = 1;
    window.__disk[root].push(window.__file(`${root}/after-failure.txt`));
  }, REMOTE);
  await show(REMOTE);
  await row("readme.txt").waitFor();
  await row("after-failure.txt").waitFor();
  assert.deepEqual(await takeLists(), [REMOTE, REMOTE, `${REMOTE}/src`], "one more read, after the failed one");
  console.log("ok - a failed SSH read keeps the cached tree and is tried once more");

  await show(LOCAL);
  await row("src").waitFor();
  await row("src").click();
  await row("a.txt").waitFor();
  await show(null);
  await takeLists();
  await page.evaluate(() => { window.__arm = new Promise((resolve) => { window.__armed = resolve; }); });
  await show(LOCAL);
  assert.deepEqual(await takeLists(), [LOCAL, `${LOCAL}/src`], "the read before the watcher is armed");
  // Written after that read and before the watcher runs: no event names it.
  await page.evaluate((root) => {
    window.__disk[`${root}/src`].push(window.__file(`${root}/src/in-the-gap.txt`));
    window.__armed();
  }, LOCAL);
  await row("in-the-gap.txt").waitFor();
  assert.deepEqual(await takeLists(), [LOCAL, `${LOCAL}/src`], "the read once it is armed");
  await page.evaluate((root) => {
    window.__disk[root].push(window.__file(`${root}/watched.txt`));
    for (const listener of window.__listeners) listener({ root, dirs: [root] });
  }, LOCAL);
  await row("watched.txt").waitFor();
  assert.deepEqual(await takeLists(), [LOCAL], "a watcher event lists the folder it names");
  console.log("ok - a local tree still reconciles once its watcher is armed, and on its events");
  await page.close();
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-refresh-scope-"));
  let browser;
  try {
    const branches = await bundle(directory, "branches", BRANCHES);
    const tree = await bundle(directory, "tree", TREE);
    browser = await launchBrowser();
    await branchChecks(browser, branches);
    await treeChecks(browser, tree);
    console.log("PASS a workspace switch re-reads only what may have changed");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
