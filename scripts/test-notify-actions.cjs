"use strict";

// Drive the real conditional GET adapter and one-shot timer without gh.
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");
const { installFakeClock } = require("./fake-clock.cjs");
const root = path.resolve(__dirname, "..");
const bundle = buildSync({
  stdin: { contents: [
    'export * from "./src/main/notify/actions-watch";',
    'export * from "./src/main/github-conditional";',
    'export * from "./src/main/notify/policy";',
  ].join("\n"), resolveDir: root },
  alias: { "@shared": path.join(root, "src/shared") },
  bundle: true, platform: "node", format: "cjs", write: false,
});
const mod = {};
new Function("module", "require", bundle.outputFiles[0].text)(mod, require);
const { parseActionsRun, createActionsWatches, createConditionalGitHubReader, createBurstFilter } = mod.exports;

const run = { repo: "acme/api", id: "321" };
const url = "https://github.com/acme/api/actions/runs/321";
assert.deepEqual(parseActionsRun(url + "/job/44?check_suite_focus=true#step:1:1"), run);
assert.deepEqual(parseActionsRun("321", "Acme/API"), run);
for (const bad of [url + "/other", url + "/..", url.replace("github.com", "github.com@bad.test"),
  url.replace("api", ".."), url.replace("api", "a%2fb"), "321", "--help", "0", 321, null]) {
  assert.equal(parseActionsRun(bad), null);
}
assert.equal(parseActionsRun("321", "acme/.."), null);

const grouped = createBurstFilter();
const event = { kind: "automation.step", target: { type: "workspace", workspaceId: "w" }, title: "Test", body: "One" };
assert.equal(grouped(event, 0), false);
assert.equal(grouped({ ...event, sourceKey: "another" }, 1), true);
assert.equal(grouped({ ...event, body: "Two" }, 1), false);
assert.equal(grouped(event, 5000), false);
assert.equal(grouped({ ...event, target: { type: "run", runId: "other" } }, 5001), false);
const auth = { ...event, kind: "terminal.agent.needs-input", signInAccount: "codex:one" };
assert.equal(grouped(auth, 6000), false);
assert.equal(grouped({ ...auth, body: "Other plugin" }, 6100), true);
assert.equal(grouped({ ...auth, signInAccount: "codex:two" }, 6200), false);
for (const kind of [auth.kind, "session.relay", "worktree.setup-approval", "git.actions-approval"]) {
  assert.equal(grouped({ ...auth, kind, approval: true }, 6200), false);
}

async function main() {
  const clock = installFakeClock();
  const notices = [], inbox = [], requests = [];
  const dest = { workspaceId: "w", label: "Tests", origin: { conversationId: "chat-1" }, queue: text => !!inbox.push(text) };
  let answer;
  const reader = createConditionalGitHubReader(async args => {
    requests.push(args);
    const body = await answer(args.at(-1));
    return { stdout: "HTTP/2 200 OK\r\nETag: example\r\n\r\n" + JSON.stringify(body) };
  });
  const watches = createActionsWatches({ reader, changed() {}, publish: n => notices.push(n) });
  const data = { ...run, id: 321, status: "in_progress" };
  const complete = { ...data, status: "completed", conclusion: "success" };
  answer = () => data;
  watches.start(run, dest);
  watches.start(run, dest);
  await clock.advance(0);
  assert.equal(watches.list().length, 1);
  assert.equal(watches.list()[0].status, "Running");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].slice(0, 4), ["api", "--include", "--method", "GET"]);
  assert.equal(requests[0].at(-1), "repos/acme/api/actions/runs/321");
  answer = () => { throw new Error("offline"); };
  await clock.advance(60_000);
  assert.match(watches.list()[0].status, /Retrying/);
  answer = () => complete;
  await clock.advance(180_000);
  assert.deepEqual(inbox, ["GitHub Actions passed · " + url]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].origin.conversationId, "chat-1");
  assert.equal(notices[0].kind, "git.actions-complete");
  assert.equal(clock.pending(), 0);

  let reviewers = [];
  answer = path => path.endsWith("pending_deployments") ? [{ reviewers }] : { ...data, status: "waiting" };
  watches.start(run, dest);
  await clock.advance(0);
  assert.equal(watches.list()[0].status, "Waiting");
  reviewers = [{}];
  await clock.advance(120_000);
  assert.equal(notices.length, 2);
  assert.equal(notices[1].kind, "git.actions-approval");
  assert.equal(inbox.length, 2);

  let release;
  answer = () => new Promise(resolve => { release = resolve; });
  watches.start(run, dest);
  watches.cancel(watches.list()[0].id);
  answer = () => ({ ...complete, conclusion: "failure" });
  watches.start(run, { workspaceId: "w2", label: "Without a session" });
  release(complete);
  await clock.advance(180_000);
  assert.equal(notices.length, 3);
  assert.equal(notices[2].kind, "git.actions-failed");
  assert.equal(notices[2].soundKind, "failed");
  assert.equal(notices[2].target.workspaceId, "w2");
  assert.equal(inbox.length, 2);
  assert.equal(clock.pending(), 0);
  clock.uninstall();
  console.log("PASS Actions run URL, GET only, retry, approval, single delivery, cancellation and alert grouping");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
