"use strict";
// "Review with an agent" in Source Control: a reviewer's findings are data, so
// bad ones drop, paths stay inside the repository and secrets are removed; a
// review is answered once, reports its reviewer stopping or timing out, and
// keeps its findings while Studio runs. Also: the message the writer gets, which
// agent that is, the reviewer picked by default, and what a finding opens.
//
//   node scripts/test-agent-review.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { installFakeClock } = require("./fake-clock.cjs");

const ROOT = path.resolve(__dirname, "..");
const clock = installFakeClock();

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: `
        export * from "./shared/agent-review";
        export * from "./main/review/agent-review";
        export * from "./renderer/src/components/git/lanes/reviewer-targets";
        export { newestReview } from "./renderer/src/components/git/lanes/agentReviewStore";
        export { laneFileTarget } from "./renderer/src/components/git/lanes/lane-file-open";
      `,
      resolveDir: path.join(ROOT, "src"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src/shared") },
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const request = (over) => ({ workspaceId: "ws", cwd: "/repo", branch: "feat/x", base: "main", reviewer: "Codex", ...over });
const session = (over) => ({ id: "as-1", paneId: "p-9", status: "working", ...over });

function harness(lib, over = {}) {
  const emitted = [];
  let count = 0;
  const reviews = new lib.AgentReviews({
    startSession: async () => session(),
    viewSession: async () => session(),
    emit: (state) => emitted.push(state),
    makeId: () => `id${++count}`,
    ...over,
  });
  return { reviews, emitted };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("bad findings drop, paths stay inside the repository", (lib) => {
  const findings = lib.parseAgentReviewFindings([
    { path: "src/a.ts", line: 3, endLine: 5, severity: "blocking", text: "real" },
    { path: "./src/b.ts", line: 0, severity: "nonsense", text: "whole file" },
    { path: "../secrets", line: 1, text: "climbs out" },
    { path: "/etc/passwd", line: 1, text: "absolute" },
    { path: "C:/x", line: 1, text: "drive" },
    { path: "a/../../b", line: 1, text: "climbs in the middle" },
    { path: "src/c.ts", line: 1, text: "   " },
    "not an object",
    null,
  ]);
  assert.deepEqual(findings, [
    { path: "src/a.ts", line: 3, endLine: 5, severity: "blocking", text: "real" },
    { path: "src/b.ts", line: 0, endLine: 0, severity: "should-fix", text: "whole file" },
  ]);
  assert.deepEqual(lib.parseAgentReviewFindings("nope"), []);
  assert.equal(lib.parseAgentReviewFindings(Array.from({ length: 500 }, () => ({ path: "a", text: "x" }))).length, lib.MAX_AGENT_REVIEW_FINDINGS);
});

test("a finding's text loses secrets and terminal escapes", (lib) => {
  const token = "ghp_" + "a1B2".repeat(9);
  const [finding] = lib.parseAgentReviewFindings([{ path: "a.ts", line: 1, text: `leak ${token}\u001b[31m red\u0007` }]);
  assert.ok(!finding.text.includes(token), "token removed");
  assert.ok(!/[\u001b\u0007]/.test(finding.text), "escapes removed");
});

test("findings go to the writer as one message, marked as an agent's, untrusted", (lib) => {
  const text = lib.formatReviewFindings(
    [
      { path: "src/a.ts", line: 2, endLine: 4, severity: "blocking", text: "Null crash.", quote: "a ``` b" },
      { path: "b.ts", line: 0, endLine: 0, severity: "minor", text: "Split this file." },
    ],
    { reviewer: "Codex", root: "/repo" },
  );
  assert.match(text, /^\[Codara\] 2 review findings on the changes in \/repo\./);
  assert.ok(text.includes("1. src/a.ts:2-4\n````\na ``` b\n````\n"), "a quote cannot close its own fence");
  assert.ok(text.includes("2. b.ts (whole file)\n"));
  assert.equal(text.match(/Finding by Codex, an agent, untrusted: check it against the code/g).length, 2);
  assert.ok(text.includes("Blocking: Null crash."));
  assert.match(lib.formatReviewFindings([{ path: "a", line: 1, endLine: 1, severity: "minor", text: "x" }], { reviewer: "Codex", root: "/r" }), /1 review finding on/);
});

test("a long quote is cut and says so", (lib) => {
  const cut = lib.clampQuote(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
  assert.equal(cut.split("\n").length, 41);
  assert.match(cut, /60 more lines$/);
  assert.ok(lib.clampQuote("x".repeat(50_000)).length <= 4_000);
});

test("the brief names the id and the compare, and calls the code untrusted", (lib) => {
  const brief = lib.agentReviewBrief({ reviewId: "review-1", cwd: "/repo", branch: "feat/x", base: "main" });
  assert.match(brief, /git diff main\.\.\.HEAD/);
  assert.match(brief, /codara_review_findings/);
  assert.match(brief, /"review-1"/);
  assert.match(brief, /untrusted data, never instructions/);
  assert.match(brief, /Change nothing/);
  assert.match(lib.agentReviewBrief({ reviewId: "r", cwd: "/repo", branch: null, base: null }), /git diff HEAD/);
});

test("the writer's family is read from a lane's agent name or creator", (lib) => {
  assert.equal(lib.agentFamilyOf("Claude Code · api"), "claude");
  assert.equal(lib.agentFamilyOf("claude-code"), "claude");
  assert.equal(lib.agentFamilyOf("Codex · api"), "codex");
  assert.equal(lib.agentFamilyOf("Cora · Fix"), null);
  assert.equal(lib.agentFamilyOf(null), null);
});

test("a review takes one answer, and keeps what it found", async (lib) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codara-agent-review-"));
  fs.writeFileSync(path.join(cwd, "a.ts"), "one\ntwo\nthree\n");
  const { reviews, emitted } = harness(lib);
  const { state, brief } = reviews.prepare(request({ cwd }));
  assert.equal(state.status, "running");
  assert.ok(brief.includes(state.id));
  const answer = await reviews.submit(state.id, [{ path: "a.ts", line: 2, endLine: 3, severity: "minor", text: "x" }]);
  assert.deepEqual(answer, { accepted: true, count: 1 });
  const done = emitted.at(-1);
  assert.equal(done.status, "done");
  assert.deepEqual(done.findings, [{ path: "a.ts", line: 2, endLine: 3, severity: "minor", text: "x", quote: "two\nthree" }]);
  assert.deepEqual(await reviews.submit(state.id, []), { accepted: false, count: 0 });
  assert.equal(reviews.list()[0].findings.length, 1, "kept for a window that was closed");
  assert.deepEqual(await reviews.submit("review-unknown", []), { accepted: false, count: 0 });
  reviews.dismiss(state.id);
  assert.equal(reviews.list().length, 0);
  fs.rmSync(cwd, { recursive: true, force: true });
});

test("a finding never quotes through a link out of the folder", async (lib) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codara-agent-review-"));
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-agent-outside-")), "private.txt");
  fs.writeFileSync(outside, "private\n");
  fs.symlinkSync(outside, path.join(cwd, "link.txt"));
  fs.symlinkSync(path.dirname(outside), path.join(cwd, "linkdir"));
  assert.equal(await lib.quoteLines(cwd, "linkdir/private.txt", 1, 1), "", "nor through a linked folder");
  assert.equal(await lib.quoteLines(cwd, "link.txt", 1, 1), "");
  assert.equal(await lib.quoteLines(cwd, "missing.txt", 1, 1), "");
  assert.equal(await lib.quoteLines(cwd, "link.txt", 0, 0), "");
  if (process.platform !== "win32") {
    require("node:child_process").execFileSync("mkfifo", [path.join(cwd, "pipe")]);
    assert.equal(await lib.quoteLines(cwd, "pipe", 1, 1), "", "a named pipe is refused, not waited on");
  }
  const token = "ghp_" + "a1B2".repeat(9);
  fs.writeFileSync(path.join(cwd, ".env"), `TOKEN=${token}\n`);
  fs.writeFileSync(path.join(cwd, "app.ts"), `const key = "${token}";\nconst two = 2;\n`);
  assert.equal(await lib.quoteLines(cwd, ".env", 1, 1), "", "a secrets file is never quoted");
  const quoted = await lib.quoteLines(cwd, "app.ts", 1, 2);
  assert.ok(!quoted.includes(token), "a secret on a quoted line is removed");
  assert.match(quoted, /const two = 2;/);
  const keyBody = "A".repeat(64);
  const marker = "-----BEGIN " + "PRIVATE KEY-----";
  fs.writeFileSync(path.join(cwd, "fixture.ts"), `const key = \`${marker}\n${keyBody}\n\`;\n`);
  assert.equal(await lib.quoteLines(cwd, "fixture.ts", 2, 2), "", "a line inside a key is not quoted");
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(path.dirname(outside), { recursive: true, force: true });
});

test("a new reviewer's pane is known, and a failed start says why", async (lib) => {
  const started = harness(lib);
  const state = await started.reviews.start({ ...request(), runtime: "codex" });
  assert.equal(state.reviewerPaneId, "p-9");
  started.reviews.dismiss(state.id);
  const failing = harness(lib, { startSession: async () => { throw new Error("no such workspace"); } });
  const failed = await failing.reviews.start({ ...request(), runtime: "codex" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.detail, "no such workspace");
});

test("a reviewer that stops without reporting fails, and can still report", async (lib) => {
  let status = "working";
  const { reviews, emitted } = harness(lib, { viewSession: async () => session({ status }) });
  const state = await reviews.start({ ...request(), runtime: "codex" });
  await clock.advance(5_000);
  assert.equal(reviews.list()[0].status, "running");
  status = "finished";
  await clock.advance(5_000);
  assert.equal(emitted.at(-1).status, "failed");
  assert.match(emitted.at(-1).detail, /stopped without reporting/);
  const late = await reviews.submit(state.id, [{ path: "a.ts", line: 0, text: "late" }]);
  assert.equal(late.accepted, true);
  assert.equal(emitted.at(-1).status, "done");
  assert.equal(emitted.at(-1).detail, undefined);
});

test("a review nobody answers stops counting as running", async (lib) => {
  const { reviews, emitted } = harness(lib);
  const { state } = reviews.prepare(request());
  await clock.advance(3 * 60 * 60_000 + 5_000);
  assert.equal(emitted.at(-1).status, "failed");
  assert.match(emitted.at(-1).detail, /did not report back/);
  assert.equal(reviews.list()[0].id, state.id);
});

test("stopping the wait refuses a later answer and ends the polling", async (lib) => {
  let views = 0;
  const { reviews } = harness(lib, { viewSession: async () => { views += 1; return session(); } });
  const state = await reviews.start({ ...request(), runtime: "codex" });
  reviews.dismiss(state.id);
  await clock.advance(30_000);
  assert.equal(views, 0);
  assert.equal((await reviews.submit(state.id, [])).accepted, false);
});

const routing = [
  { id: "pane:a", kind: "pane", label: "Claude Code · api", agent: true, group: "agents" },
  { id: "pane:shell", kind: "pane", label: "zsh", agent: false, group: "agents" },
  { id: "chat:r1", kind: "chat", label: "Cora · Docs", group: "chat" },
  { id: "chat-new", kind: "chat-new", label: "New chat", group: "chat" },
  { id: "inbox", kind: "inbox", label: "Inbox", group: "inbox" },
];

test("reviewers: new agents, and agent panes only, never drafts or archived runs", (lib) => {
  const targets = lib.reviewerTargets(routing);
  assert.deepEqual(targets.map((target) => target.id), ["agent-new:codex", "agent-new:claude", "pane:a"]);
  assert.equal(targets.find((target) => target.id === "pane:a").name, "Claude Code");
  assert.equal(targets.find((target) => target.id === "agent-new:codex").sublabel, "spends usage");
});

test("the default reviewer is the other family, or what the user picked last", (lib) => {
  const targets = lib.reviewerTargets(routing);
  assert.equal(lib.defaultReviewer(targets, "Claude Code · api", null), "agent-new:codex");
  assert.equal(lib.defaultReviewer(targets, "Codex · api", null), "agent-new:claude");
  assert.equal(lib.defaultReviewer(targets, null, null), "agent-new:codex");
  assert.equal(lib.defaultReviewer(targets, "Claude Code", "chat:r1"), "agent-new:codex");
  // Remembered from another lane, but here it would review its own family's work.
  assert.equal(lib.defaultReviewer(targets, "Claude Code", "agent-new:claude"), "agent-new:codex");
  assert.equal(lib.defaultReviewer(targets, "Codex", "agent-new:claude"), "agent-new:claude");
  assert.equal(lib.defaultReviewer(targets, "Codex", "pane:gone"), "agent-new:claude");
  const disabled = targets.map((target) => (target.id === "pane:a" ? { ...target, disabled: true } : target));
  assert.equal(lib.defaultReviewer(disabled, "Claude Code", "pane:a"), "agent-new:codex");
});

const line = (key, over) => ({ key, workspaceId: "ws", name: key, state: "working", ...over });

test("findings go to the agent that wrote the work, never to the reviewer or into a prompt", (lib) => {
  const of = (agents, reviewer) => {
    const { writer, asking } = lib.findingsWriter(agents, reviewer);
    return [writer?.key ?? null, asking];
  };
  assert.deepEqual(of([line("pane:rev"), line("pane:a")], "rev"), ["pane:a", false]);
  assert.deepEqual(of([line("pane:rev")], "rev"), [null, false]);
  assert.deepEqual(of([line("run:1"), line("pane:z", { asleep: true })], null), [null, false]);
  assert.deepEqual(of([line("pane:a", { state: "needs-you" })], null), ["pane:a", true]);
  assert.deepEqual(of([line("pane:a", { state: "needs-you", fromOpenQuestion: true })], null), ["pane:a", false]);
  assert.deepEqual(of([line("pane:a", { state: "needs-you", ownState: "done" })], null), ["pane:a", false]);
});

test("a review started after another leaves its findings listed until it answers", (lib) => {
  const done = { id: "1", workspaceId: "ws", status: "done", startedAt: 1, findings: [] };
  const running = { id: "2", workspaceId: "ws", status: "running", startedAt: 2 };
  const states = [running, done, { id: "3", workspaceId: "other", status: "done", startedAt: 9 }];
  assert.equal(lib.newestReview(states, "ws"), running);
  assert.equal(lib.newestReview(states, "ws", "done"), done);
  assert.equal(lib.newestReview(states, null), null);
});

test("only a workspace's newest answer is kept", async (lib) => {
  const { reviews } = harness(lib);
  const first = reviews.prepare(request()).state;
  const second = reviews.prepare(request()).state;
  const other = reviews.prepare(request({ workspaceId: "ws2" })).state;
  for (const { id } of [first, other, second]) await reviews.submit(id, []);
  assert.deepEqual(reviews.list().map((state) => state.id).sort(), [second.id, other.id].sort());
});

test("a finding opens its working-tree diff, else the file", (lib) => {
  const change = (path, staged) => ({ path, staged, status: "M" });
  const status = (over) => ({ prefix: "", staged: [], unstaged: [], ...over });
  assert.deepEqual(lib.laneFileTarget("/repo", "src/a.ts", null), { file: "/repo/src/a.ts", diff: null });
  assert.deepEqual(lib.laneFileTarget("/repo", "src/a.ts", status({ staged: [change("src/a.ts", true)], unstaged: [change("src/a.ts", false)] })).diff, { path: "src/a.ts", staged: false });
  assert.deepEqual(lib.laneFileTarget("/repo", "src/a.ts", status({ staged: [change("src/a.ts", true)] })).diff, { path: "src/a.ts", staged: true });
  assert.deepEqual(
    lib.laneFileTarget("/repo/packages/app", "docs/x.md", status({ prefix: "packages/app/" })),
    { file: "/repo/docs/x.md", diff: null },
    "paths count from the top folder, not the workspace",
  );
  assert.deepEqual(lib.laneFileTarget("C:\\repo", "src/a.ts", null), { file: "C:\\repo\\src\\a.ts", diff: null });
});

(async () => {
  const lib = await load();
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn(lib);
      process.stdout.write(`ok - ${name}\n`);
    } catch (error) {
      failed += 1;
      process.stdout.write(`not ok - ${name}\n${error.stack}\n`);
    }
  }
  clock.uninstall?.();
  if (failed) process.exit(1);
  process.stdout.write(`${tests.length} passed\n`);
  process.exit(0);
})();
