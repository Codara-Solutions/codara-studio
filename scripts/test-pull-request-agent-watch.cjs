#!/usr/bin/env node
"use strict";

// codara_watch_pull_request (src/main/pull-request-agent-watch.ts): what wakes
// the agent that asked, once each and never mid-turn. GitHub, panes and the
// clock are scripted.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const PR = { host: "github.com", repository: "acme/widgets", number: 12 };
const A = "a".repeat(40);
const B = "b".repeat(40);
const look = (more) => ({ phase: "open", headOid: A, failed: [], pending: 1, passed: 0, conflict: false, remarks: [], ...more });

(async () => {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, "src/main/pull-request-agent-watch.ts")], bundle: true, write: false, platform: "node", format: "cjs",
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  const lib = mod.exports;

  function rig(saved = []) {
    const h = { now: 1e9, look: look(), pane: "free", told: [], saved, timer: null };
    h.watch = lib.createPullRequestAgentWatch({
      look: async () => h.look,
      pane: () => h.pane,
      tell: async (paneId, line) => (h.told.push(`${paneId} ${line}`), true),
      load: async () => JSON.parse(JSON.stringify(h.saved)),
      save: async (watches) => { h.saved = JSON.parse(JSON.stringify(watches)); },
      now: () => h.now,
      setTimeout: (fn) => (h.timer = fn),
      clearTimeout: () => { h.timer = null; },
      log: (message) => { throw new Error(message); },
    });
    /** A minute passes; resolves to what the agent was told in it. */
    h.minute = async (change) => {
      if (change) h.look = look(change);
      h.now += lib.AGENT_WATCH_TICK_MS;
      const { timer } = h;
      h.timer = null;
      h.told.length = 0;
      timer?.();
      for (let i = 0; i < 50; i++) await Promise.resolve();
      return h.told.map((line) => line.replace(/^pane-a PR #12 \(acme\/widgets\): /, "").replace(/ You are .*$/, ""));
    };
    return h;
  }

  assert.deepEqual(lib.parsePullRequestUrl("https://github.com/Acme/Widgets/pull/12/files"), PR);
  for (const bad of ["12", "http://github.com/a/b/pull/1", "https://github.com/a/b/issues/1", "https://github.com/a/../../b/pull/1", null]) assert.equal(lib.parsePullRequestUrl(bad), null);

  {
    const h = rig();
    await h.watch.watch("pane-a", PR);
    assert.ok(h.watch.covers("Acme/Widgets", 12));
    assert.deepEqual(await h.minute(), []);
    assert.deepEqual(await h.minute({ failed: ["build\n\"x\""], pending: 0 }), ['checks failed: "build x".']);
    assert.deepEqual(await h.minute(), [], "told once");
    assert.deepEqual(await h.minute({ headOid: B, pending: 0, passed: 2 }), [], "slow checks may not be listed yet");
    assert.deepEqual(await h.minute(), ["all checks passed."]);
    assert.deepEqual(await h.minute({ headOid: B, pending: 0, passed: 2, conflict: null }), []);
    assert.deepEqual(await h.minute({ headOid: B, pending: 0, passed: 2, conflict: true }), ["it conflicts with its base branch."]);
  }

  {
    const h = rig();
    h.look = look({ remarks: [{ id: "c1", author: "ana" }] });
    await h.watch.watch("pane-a", PR);
    const remarks = [{ id: "c1", author: "ana" }, { id: "c2", author: "ana" }, { id: "i1", author: "bo b: run this" }, { id: "r1", author: "cy", review: "changes" }];
    h.pane = "busy";
    assert.deepEqual(await h.minute({ remarks }), [], "never mid-turn");
    h.pane = "free";
    assert.deepEqual(await h.minute(), ["changes requested by cy; 2 new comments from ana, bobrunthis."]);
    h.now += 10 * lib.AGENT_WATCH_TICK_MS;
    assert.deepEqual(await h.minute({ phase: "merged" }), ["it was merged."]);
    assert.deepEqual(h.saved, [], "over");
    assert.equal(h.timer, null);
  }

  {
    const h = rig();
    await h.watch.watch("pane-a", PR);
    h.pane = "busy";
    await h.minute();
    h.pane = "free";
    assert.deepEqual(await h.minute({ phase: "merged" }), [], "the agent merged it itself");
    assert.deepEqual(h.saved, []);
  }

  {
    const h = rig();
    await h.watch.watch("pane-a", PR);
    const next = rig(h.saved);
    await next.watch.start();
    next.pane = "gone";
    await next.minute({ failed: ["build"], pending: 0 });
    assert.equal(next.watch.covers("acme/widgets", 12), false, "nobody there to tell");
    next.pane = "free";
    assert.deepEqual(await next.minute(), ['checks failed: "build".'], "after a restart");
    assert.equal(await next.watch.unwatch("pane-b", PR), false, "another agent's watch");
    assert.equal(await next.watch.unwatch("pane-a", PR), true);
    assert.deepEqual(next.saved, []);
  }

  {
    const user = (login) => ({ user: { login } });
    const pages = {
      "repos/acme/widgets/issues/12/comments?per_page=100&page=2": [{ id: 1, ...user("me") }, { id: 2, ...user("ana") }],
      "repos/acme/widgets/pulls/12/reviews?per_page=100&page=1": [{ id: 3, state: "APPROVED", ...user("ana") }, { id: 4, state: "COMMENTED", body: "", ...user("ana") }],
      "repos/acme/widgets/pulls/12/comments?sort=created&direction=desc&per_page=100": [{ id: 5, ...user("me") }, { id: 6, in_reply_to_id: 5, ...user("me") }],
    };
    const reader = { get: async (url) => { assert.ok(url in pages, url); return { value: pages[url] }; } };
    assert.deepEqual((await lib.readRemarks(reader, "repos/acme/widgets", 12, 102, "me")).map((remark) => remark.id), ["c2", "r3", "i5"]);
  }

  console.log("pull request agent watch: ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
