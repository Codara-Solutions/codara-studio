#!/usr/bin/env node
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..", "src");
const compiled = { exports: {} };
const { outputFiles } = esbuild.buildSync({
  stdin: { contents: 'export * from "./shared/session-results"; export * from "./main/session-result-file";', resolveDir: root },
  write: false, platform: "node", format: "cjs", bundle: true, alias: { "@shared": path.join(root, "shared") },
});
new Function("module", "require", outputFiles[0].text)(compiled, require);
const { sessionResults, resultPath, sessionResultFile, isResultLink } = compiled.exports;
const messages = [
  { role: "user", text: "Start from input.png", at: 1 },
  { role: "assistant", text: "Before ![old](shots/v1.png).", at: 2 },
  { role: "user", text: "Adjust spacing.", at: 3 },
  { role: "assistant", text: [
    "Updated ![new](shots/v2.png) and [report](reports/spacing%20guide.md).",
    "Live [preview](https://app.example.org/latest)",
    "Decision: keep the header.",
    "Blocker: missing device.",
    "Tests failed on tablet.",
    "See `src/view.ts:3`, `shots/v2.png`.",
  ].join("\n"), at: 4 },
];
const turns = [{ index: 2, files: [{ path: "src/view.ts" }, { path: "layout.css" }, { path: ".env" }],
  steps: [{ kind: "command", status: "error", title: "npm run lint", output: "never retain me" }] }];
const cmds = ["sed -n 2p scripts/test-agent.cjs; tail /tmp/test.log", "head /tmp/fake-home/agent-test/pi.log",
  "rg 'npm test' scripts", "npm run typecheck", "npx playwright test spec.ts", "npm run typecheck"];
const rejected = sessionResults(messages.slice(0, 2), [{ index: 0, steps: cmds.map((title, i) => ({
  kind: "command", status: i === 5 ? "done" : "error", title,
})) }])[0].items.filter(item => item.kind === "failed");
assert.deepEqual(rejected, [{ kind: "failed", text: "npx playwright test spec.ts" }]);
const groups = sessionResults(messages, turns);
assert.equal(groups.length, 2);
assert.equal(groups[1].request, "Adjust spacing.");
assert.deepEqual(groups[0].items, [{ kind: "image", text: "shots/v1.png" }]);
assert.deepEqual(groups[1].items.map(item => [item.kind, item.text]), [
  ["image", "shots/v2.png"], ["report", "reports/spacing guide.md"], ["deployment", "https://app.example.org/latest"],
  ["decision", "keep the header."], ["blocker", "missing device."], ["failed", "Tests failed on tablet."],
  ["file", "src/view.ts"], ["failed", "npm run lint"], ["file", "layout.css"],
]);
assert.deepEqual(sessionResults(messages.slice(0, 2)), groups.slice(0, 1));
const pr = "https://github.com/Test/demo-ui/pull/572";
const run = "https://github.com/Test/demo-ui/actions/runs/38/job/93";
const links = sessionResults([{ role: "assistant", at: 5, text: [
  "Release [PR #572](" + pr + ") is live at https://app.example.org/latest.",
  "See " + pr + "/files and " + run + ".",
  "See https://github.com.example.org/Test/demo-ui/pull/2.",
  "Do not include https://github.com/Test/demo-ui/pull/7?code=x.",
].join("\n") }])[0].items;
assert.deepEqual(links, [
  { kind: "pull-request", text: pr }, { kind: "deployment", text: "https://app.example.org/latest" },
  { kind: "pull-request", text: pr + "/files" }, { kind: "workflow-run", text: run },
]);
assert.ok(links.every(isResultLink));
assert.deepEqual(groups[1].items.filter(isResultLink), [links[1]]);
const refused = ["../no.png", "repo/../no.md", "//share/screen.png", "\\\\share\\no.jpg", "file:///x.png",
  "ssh://host/home/a.png", "reports/credentials.json", "x/.git/config", ".env.local", "a/.ssh/config",
  "a\u202e.md", "data:text/html", "https://host/share.png", "a\0.txt", "foo:bar.png"];
for (const name of refused) assert.equal(resultPath(name), false, name);
const hostile = refused.concat(["[file](%2e%2e/x.md)", "[url](javascript:bad.png)", "Live https://user:pwd@example.org",
  "Preview [site](https://example.org/?code=x)", "```\noutput.md\n```"]).join("\n");
assert.deepEqual(sessionResults([{ role: "assistant", text: hostile, at: 5 }]), []);

const scripts = Array.from({ length: 30 }, (_, i) => "scripts/task-" + i + ".py");
const crowded = sessionResults([{ role: "assistant", at: 6,
  text: [...scripts, "final.md", "Preview https://example.org", "final.md"].join("\n") }])[0].items;
assert.equal(crowded.length, 24);
assert.equal(crowded.filter(item => item.kind === "report").length, 1);
assert.ok(crowded.some(item => item.kind === "deployment"));

async function checkFiles() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "studio-result-"));
  const cwd = path.join(tmp, "workspace");
  const read = (file, base = cwd) => sessionResultFile(cwd, base, file, true, async () => {});
  try {
    await fs.mkdir(cwd);
    await fs.mkdir(path.join(cwd, "nested"));
    await fs.writeFile(path.join(cwd, "report.md"), "example".repeat(900));
    await fs.writeFile(path.join(cwd, "screen.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    await fs.writeFile(path.join(tmp, "outside.md"), "outside");
    const report = await read("report.md");
    assert.equal(report.path, await fs.realpath(path.join(cwd, "report.md")));
    assert.ok(report.excerpt.length <= 4097 && report.excerpt.endsWith("…"));
    assert.match((await read("screen.png")).image, /^data:image\/png;base64,/);
    assert.equal(await read(path.join(tmp, "outside.md")), null);
    assert.equal(await read("report.md", "ssh://host/project"), null);
    assert.equal(await read("nested"), null);
    assert.equal(await read("unknown"), null);
    assert.equal(await sessionResultFile(cwd, cwd, "report.md", false, async () => { throw Error("sandbox"); }), null);
    if (process.platform !== "win32") {
      await fs.symlink(tmp, path.join(cwd, "link"));
      assert.equal(await read("link/outside.md"), null);
      await fs.symlink("report.md", path.join(cwd, ".env"));
      await fs.symlink(".env", path.join(cwd, "alias.md"));
      assert.equal(await read("alias.md"), null);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
checkFiles().then(() => console.log("session results passed")).catch(error => { console.error(error); process.exitCode = 1; });
