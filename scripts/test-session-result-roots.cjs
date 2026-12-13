#!/usr/bin/env node
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

async function check(tmp) {
  const project = path.join(tmp, "Project A");
  const other = path.join(tmp, "Project B");
  const sub = path.join(other, "nested");
  const unrelated = path.join(tmp, "unrelated");
  const cache = path.join(tmp, "app-cache");
  const studio = path.join(tmp, "studio");
  const report = path.join(other, "report.md");
  const outside = path.join(unrelated, "report.md");
  const workspaces = [{ id: "local", cwd: project }, { id: "ssh", cwd: project, remote: {} }];
  const compiled = { exports: {} };
  let work = sub;
  let owner = "local";
  let session = { generationId: "first", remote: false };
  let onInspect;
  const mocks = {
    electron: {
      app: { getPath: () => cache },
      ipcRenderer: { invoke: (channel, ...args) => {
        assert.equal(channel, "catchUp:resultFile");
        return compiled.exports.readSessionResult(...args);
      } },
    },
    "./storage": { loadState: async () => ({ workspaces }) },
    "./codara-home": { codaraHome: () => studio },
    "./orchestration/claude-paths": { claudeConfigDir: () => cache },
    "./orchestration/codex-cli-account-profiles": { defaultPersonalCodexHomeDir: () => cache },
    "./pty-manager": { hibernationSessionInfo: id => {
      onInspect?.();
      return id === "pane" ? session : null;
    } },
    "./terminal-agent-notify": {
      paneWorkCwd: () => work,
      terminalPanePlacement: () => ({ workspaceId: owner }),
    },
  };
  const root = path.join(__dirname, "..", "src");
  const { outputFiles } = esbuild.buildSync({
    stdin: {
      contents: 'export * from "./main/session-result-file-live"; export * from "./main/fs-sandbox"; export * from "./preload/areas/catch-up";',
      resolveDir: root,
    },
    write: false, platform: "node", format: "cjs", bundle: true, external: Object.keys(mocks),
    alias: { "@shared": path.join(root, "shared") },
  });
  new Function("module", "require", outputFiles[0].text)(compiled, name => mocks[name] ?? require(name));
  const { catchUpApi, isAllowedReadPath, setAllowedRoots, showPaneFolder } = compiled.exports;
  for (const dir of [project, sub, path.join(other, ".git"), unrelated, cache, studio]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(project, "report.md"), "workspace");
  await fs.writeFile(report, "second repo");
  await fs.writeFile(path.join(sub, "report.md"), "pane folder");
  await fs.writeFile(path.join(cache, "report.md"), "cache");
  await fs.writeFile(path.join(other, ".env"), "fake");
  await fs.writeFile(outside, "unrelated");
  setAllowedRoots([project, unrelated]);
  const read = (file, cwd = project, pane = "pane") => catchUpApi.resultFile("local", cwd, file, true, pane);
  assert.equal((await catchUpApi.resultFile("local", project, "report.md", true)).excerpt, "workspace");
  assert.equal(await read(report), null);
  assert.equal(await read("report.md", sub), null);
  assert.equal(await read("report.md"), null, "do not show a same-named file in the wrong project");
  assert.equal(isAllowedReadPath(report), false, "reading Results cannot grant a folder");
  assert.deepEqual(showPaneFolder(sub, other, ""), { status: "moved", folder: other });
  assert.equal(await read(report), null, "asking where the pane works cannot grant anything");
  assert.equal(showPaneFolder(sub, other, other).status, "shown");
  assert.equal((await read(report)).excerpt, "second repo");
  assert.equal((await read("report.md")).excerpt, "pane folder");
  assert.equal((await read("report.md", sub)).excerpt, "pane folder");
  assert.deepEqual(await catchUpApi.resultFile("local", sub, report, false, "pane"), { path: report });
  assert.equal(await read(path.join(other, ".env")), null);
  assert.equal(await read("../report.md", sub), null);
  assert.equal(await read(outside), null, "a different open workspace is not the active pane's project");
  assert.equal(await read(outside, unrelated), null, "renderer cwd cannot authorize the other project");
  assert.equal(await read(report, "ssh://host/project"), null);
  assert.equal(await read(report, project, "missing"), null);
  assert.equal(await catchUpApi.resultFile("ssh", project, report, true, "pane"), null);
  if (process.platform !== "win32") {
    await fs.symlink(outside, path.join(other, "outside.md"));
    await fs.symlink(".env", path.join(other, "alias.md"));
    assert.equal(await read(path.join(other, "outside.md")), null);
    assert.equal(await read(path.join(other, "alias.md")), null);
  }
  owner = "another";
  assert.equal(await read(report), null);
  owner = "local";
  session.remote = true;
  assert.equal(await read(report), null);
  session.remote = false;
  let checks = 0;
  onInspect = () => { if (++checks === 3) session = { generationId: "new", remote: false }; };
  assert.equal(await read(report), null, "a replaced terminal cannot receive an in-flight preview");
  onInspect = undefined;
  work = unrelated;
  assert.equal((await read(outside)).excerpt, "unrelated", "an active pane in another open project needs no second grant");
  assert.equal(await read(report), null, "the previous grant does not follow the pane after it moves");
  work = cache;
  assert.equal(isAllowedReadPath(cache), true);
  assert.equal(await read(path.join(cache, "report.md")), null, "static sandbox folders are not project grants");
  work = path.join(unrelated, "credentials");
  await fs.mkdir(work);
  await fs.writeFile(path.join(work, "report.md"), "fake");
  assert.equal(await read("report.md"), null, "changing into a protected folder cannot bypass the name check");
  work = "ssh://host/folder";
  assert.equal(await read("report.md"), null, "a remote cwd cannot resolve to a local workspace file");
  work = null;
  assert.equal(await read(report), null);
  assert.equal((await read("report.md")).excerpt, "workspace");
}

(async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "studio-result-roots-")));
  try { await check(tmp); } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  console.log("session result roots passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
