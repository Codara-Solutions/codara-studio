#!/usr/bin/env node
"use strict";

// Pure-Node checks of the phone's workspace tree (parents, worktrees, pull
// requests, agent status, wire budget), sessions.search (parameters, path and
// SSH redaction, per-device budget), which sessions each agent may resume, and
// terminal.closeDesktop beside the detach-only terminal.close.
//
//   node scripts/test-remote-access-mobile-v2.cjs

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let failures = 0;
const check = (name, condition, detail) => {
  if (!condition) {
    failures += 1;
    if (detail !== undefined) console.log(`     got: ${JSON.stringify(detail)}`);
  }
  console.log(`${condition ? "PASS" : "FAIL"} ${name}`);
};

// Compares what goes on the wire, where undefined fields are absent.
const same = (actual, expected) => isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);

async function bundle(entry, outName, dir) {
  const outfile = path.join(dir, outName);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["sodium-native", "@hyperswarm/secret-stream", "ws"],
  });
  return require(outfile);
}

function makeFakeStream(rpc, keyByte = 7) {
  const handlers = { data: [], close: [], error: [], drain: [] };
  const decoder = new rpc.FrameDecoder();
  const outbox = [];
  return {
    remotePublicKey: Buffer.alloc(32, keyByte),
    outbox,
    destroyed: false,
    ended: false,
    write(buf) {
      for (const frame of decoder.push(buf)) outbox.push(frame);
      return true;
    },
    end() { this.ended = true; handlers.close.forEach((h) => h()); },
    destroy() { this.destroyed = true; handlers.close.forEach((h) => h()); },
    on(event, handler) { handlers[event].push(handler); },
    inject(buf) { handlers.data.forEach((h) => h(buf)); },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const makePrEntry = (workspaceId, number, phase) => ({
  workspaceId, watching: true, pullRequest: { workspaceId, number, phase, checks: "passing", title: `PR ${number}` },
});

const makeWorkspace = (id, name, cwd, copyBranch) => ({
  id, name, cwd, color: "#5865f2", workers: [],
  ...(copyBranch ? { copyBranch: { repoCwd: "/work/codara-studio", city: name, ...copyBranch } } : {}),
});

const makeActivity = (workspaceId, paneId, runtime, state, overrides) => ({
  paneId, workspaceId, tabId: `t-${paneId}`, tabTitle: runtime, runtime, state,
  sessionSince: 1700000000000, turnStartedAt: 1700000050000,
  tool: null, prompt: null, message: null, question: null, accountProfileId: null,
  ...overrides,
});

const makeNote = (workspaceId, status, note, updatedAt, label) => ({
  key: `worktree:${workspaceId}`,
  workspaceId,
  entry: { status, note, updatedAt, by: { kind: "agent", label }, checkpoints: [] },
});

const makeSearchHit = (overrides) => ({
  key: `${overrides.agent}:${overrides.sessionId}`,
  title: "Untitled", originalTitle: null, pinned: false, branch: null, matches: [], snippet: null, snippetRole: null,
  cwd: "/Users/alice/dev/codara-studio", cwdExists: true, model: null, messageCount: 1, startedAt: null, lastAt: 1700000500000,
  ...overrides,
});

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codara-remote-mobile-v2-"));
  const cacheRoot = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const bundleDir = fs.mkdtempSync(path.join(cacheRoot, "remote-mobile-v2-"));

  try {
    const railProj = await bundle(path.join(ROOT, "src", "main", "remote-access", "workspace-rail-projection.ts"), "workspace-rail-projection.cjs", bundleDir);
    const sessionRemote = await bundle(path.join(ROOT, "src", "main", "remote-access", "session-search-remote.ts"), "session-search-remote.cjs", bundleDir);
    const rpc = await bundle(path.join(ROOT, "src", "main", "remote-access", "rpc.ts"), "rpc.cjs", bundleDir);
    const remoteAccess = await bundle(path.join(ROOT, "src", "main", "remote-access", "index.ts"), "remote-access.cjs", bundleDir);

    // 1. Workspace rail tree enrichment
    {
      const workspaces = [
        makeWorkspace("ws-proj", "Codara Studio", "/work/codara-studio"),
        makeWorkspace("ws-wt-open", "feat-mobile", "/work/worktrees/feat-mobile", {
          branch: "feat/mobile-v2", baseBranch: "main", createdAt: "2026-11-23T10:00:00Z",
          createdBy: { kind: "agent", client: "claude-code", fromWorkspaceName: "Codara Studio" },
        }),
        makeWorkspace("ws-wt-merged", "fix-old", "/work/worktrees/fix-old", {
          branch: "fix/old", baseBranch: "main", createdAt: "2026-11-22T10:00:00Z", createdBy: { kind: "user" },
        }),
        makeWorkspace("ws-orphan-wt", "orphan-wt", "/work/worktrees/orphan", {
          repoCwd: "/work/not-in-rail", branch: "feat/orphan", createdAt: "2026-11-22T12:00:00Z",
        }),
      ];
      const baseInfos = workspaces.map((ws) => ({ id: ws.id, name: ws.name, path: ws.cwd, color: ws.color }));
      const longNote = "x".repeat(220);
      const enrich = (input) =>
        railProj.enrichRemoteWorkspaces({ workspaces, baseInfos, railOrder: ["ws-proj"], budgetBytes: 384 * 1024, ...input });
      const enriched = enrich({
        pullRequests: [makePrEntry("ws-wt-open", 327, "open"), makePrEntry("ws-wt-merged", 320, "merged")],
        agentStates: [
          { workspaceId: "ws-proj", tabId: "t1", paneId: "p1", runtime: "codex", state: "working" },
          { workspaceId: "ws-proj", tabId: "t2", paneId: "p2", runtime: "claude", state: "blocked" },
          { workspaceId: "ws-wt-open", tabId: "t3", paneId: "p3", runtime: "antigravity", state: "working" },
        ],
        agentActivities: [
          makeActivity("ws-proj", "p2", "claude", "blocked", { stateSince: 1700000100000, question: "Approve migration?" }),
          makeActivity("ws-wt-open", "p3", "antigravity", "working", { stateSince: 1700000200000, workingSince: 1700000150000 }),
        ],
        agentNotes: {
          "worktree:ws-wt-open": makeNote("ws-wt-open", "in_progress", longNote, 1700000300000, "Antigravity"),
          "worktree:ws-wt-merged": makeNote("ws-wt-merged", "done", "Landed cleanly", 1700000400000, "Codex"),
        },
      });

      const [proj, wtOpen, wtMerged, orphan] = enriched;
      const tree = enriched.map(({ parentWorkspaceId, worktree, pullRequest }) => ({ parentWorkspaceId, worktree, pullRequest }));
      check(
        "enrichRemoteWorkspaces links parentWorkspaceId, worktree metadata, merged flag, and PR badge",
        same(tree, [
          {},
          {
            parentWorkspaceId: "ws-proj",
            worktree: {
              branch: "feat/mobile-v2", baseBranch: "main", createdAt: "2026-11-23T10:00:00Z",
              createdBy: { kind: "agent", client: "claude-code", fromWorkspaceName: "Codara Studio" }, merged: false,
            },
            pullRequest: { number: 327, phase: "open", checks: "passing" },
          },
          {
            parentWorkspaceId: "ws-proj",
            worktree: { branch: "fix/old", baseBranch: "main", createdAt: "2026-11-22T10:00:00Z", createdBy: { kind: "user" }, merged: true },
            pullRequest: { number: 320, phase: "merged", checks: "passing" },
          },
          { worktree: { branch: "feat/orphan", createdAt: "2026-11-22T12:00:00Z", merged: false } },
        ]),
        tree,
      );

      const { note: openNote, ...openStatus } = wtOpen.agentStatus;
      const statuses = [proj.agentStatus, openStatus, wtMerged.agentStatus, orphan.agentStatus ?? null];
      check(
        "enrichRemoteWorkspaces picks most urgent agentStatus, carries worktree note fallback, and truncates notes to <= 160 chars",
        same(statuses, [
          { state: "needs-you", label: "Claude Code", since: 1700000100000, note: "Approve migration?" },
          { state: "working", label: "Antigravity", since: 1700000150000 },
          { state: "done", label: "Codex", since: 1700000400000, note: "Landed cleanly" },
          null,
        ]) && openNote.startsWith("xxx") && openNote.length <= 160,
        { statuses, openNote },
      );

      const baseBytes = 2 + baseInfos.reduce((sum, info) => sum + Buffer.byteLength(JSON.stringify(info), "utf8") + 1, 0);
      const tight = enrich({
        pullRequests: [makePrEntry("ws-wt-open", 327, "open")],
        agentNotes: { "worktree:ws-wt-open": makeNote("ws-wt-open", "in_progress", longNote, 1700000300000, "Claude Code") },
        budgetBytes: baseBytes + 20,
      });
      const tightBytes = Buffer.byteLength(JSON.stringify(tight), "utf8");
      check(
        "enrichRemoteWorkspaces sheds optional metadata before dropping workspaces under tight wire budget",
        tight.length === baseInfos.length && tightBytes <= baseBytes + 20,
        { count: tight.length, expected: baseInfos.length, tightBytes, budget: baseBytes + 20 },
      );

      const asleep = enrich({
        agentStates: [{ workspaceId: "ws-proj", tabId: "t1", paneId: "p1", runtime: "omp", state: "blocked" }],
        agentNotes: { "pane:p2": { ...makeNote("ws-wt-open", "blocked", "Which port?", 1700000300000, "Codex"), key: "pane:p2" } },
        sleepingPaneIds: new Set(["p1", "p2"]),
      });
      check(
        "a sleeping agent never needs you on the phone, by its state or by its note",
        asleep[0].agentStatus?.state === "idle" && asleep[0].agentStatus.label === "Oh My Pi" &&
          asleep[1].agentStatus?.state === "idle" && asleep[1].agentStatus.note === "Which port?",
        asleep,
      );

      const childOnly = enrich({
        baseInfos: [baseInfos[1]],
        agentStates: [{ workspaceId: "ws-wt-open", tabId: "t9", paneId: "p9", runtime: null, state: "idle" }],
      });
      check(
        "enrichRemoteWorkspaces strips dangling parentWorkspaceId and skips runtime-less agentStates rows",
        childOnly.length === 1 && childOnly[0].parentWorkspaceId === undefined && childOnly[0].agentStatus === undefined,
        childOnly,
      );
    }

    // 2. sessions.search param validation & hit sanitization
    {
      const validDefault = sessionRemote.parseRemoteSessionSearchParams({});
      const validFull = sessionRemote.parseRemoteSessionSearchParams({
        query: "mobile rail", scope: "project", workspaceId: "ws-1",
        agents: ["claude", "antigravity", "claude"], limit: 50, offset: 10,
      });
      const invalidCases = [
        null, [], { unknownKey: 1 }, { query: "a".repeat(513) }, { scope: "global" },
        { scope: "workspace" }, { scope: "project" }, { workspaceId: "" }, { workspaceId: "ws-\u0000bad" },
        { agents: ["bash"] }, { agents: ["claude", "codex", "grok", "pi", "omp", "antigravity", "claude"] }, { agents: ["cora"] },
        { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { offset: -1 }, { offset: 501 },
      ];
      check(
        "parseRemoteSessionSearchParams accepts valid requests, dedupes agents, and rejects malformed or extra keys",
        same([validDefault, validFull], [
          { scope: "all", limit: 30, offset: 0 },
          { query: "mobile rail", scope: "project", workspaceId: "ws-1", agents: ["claude", "antigravity"], limit: 50, offset: 10 },
        ]) && invalidCases.every((bad) => sessionRemote.parseRemoteSessionSearchParams(bad) === null),
        { validDefault, validFull },
      );

      check(
        "safeCwdBasename rejects SSH paths and URL schemes",
        sessionRemote.safeCwdBasename("ssh://prod/srv/app") === undefined &&
          sessionRemote.safeCwdBasename("file:///Users/alice/.ssh") === undefined &&
          sessionRemote.safeCwdBasename("https://example.com/repo") === undefined &&
          sessionRemote.safeCwdBasename("/Users/alice/dev/codara-studio") === "codara-studio",
      );

      const projected = sessionRemote.projectRemoteSessionSearchResult(
        {
          hits: [
            makeSearchHit({
              agent: "claude", sessionId: "sess-1", title: "Fix\u0007 auth\nflow", originalTitle: "Fix\u0007 auth\nflow",
              pinned: true, branch: "feat/auth", snippet: `Check \u0001token\u0002 validation ${"z".repeat(300)}`,
              snippetRole: "assistant", model: "claude-opus", messageCount: 14, startedAt: 1700000000000,
            }),
            makeSearchHit({
              agent: "antigravity", sessionId: "conv-unbound", title: "Unbound chat",
              snippet: "General question", snippetRole: "user", cwd: null, kept: true,
              messageCount: 3, lastAt: 1700000600000,
            }),
            makeSearchHit({
              agent: "antigravity", sessionId: "conv-outside", title: "Outside project chat",
              snippet: "Discussed secret path", snippetRole: "user", cwd: "/Users/alice/private/secret-folder",
              messageCount: 3, lastAt: 1700000600000,
            }),
            makeSearchHit({
              agent: "claude", sessionId: "sess-ssh", title: "Remote SSH session",
              cwd: "ssh://box/srv/app", messageCount: 2,
            }),
            makeSearchHit({
              agent: "codex", sessionId: "codex-no-folder", title: "Session without a folder",
              cwd: null, messageCount: 2,
            }),
            makeSearchHit({ agent: "antigravity", sessionId: "continue", title: "Synthetic continue pointer" }),
            makeSearchHit({ agent: "claude", sessionId: "bad;id", title: "Unsafe id" }),
          ],
          hasMore: false,
          tookMs: 12,
          status: { enabled: true, phase: "idle", sessions: 42 },
        },
        [
          { id: "ws-studio", name: "Codara Studio", cwd: "/Users/alice/dev/codara-studio" },
          { id: "ws-ssh", name: "Remote", cwd: "ssh://box/srv/app" },
        ],
        384 * 1024,
        "darwin",
      );

      const serialized = JSON.stringify(projected);
      check(
        "projectRemoteSessionSearchResult excludes non-workspace/SSH hits, keeps unbound antigravity, and redacts host paths",
        same(projected, {
          hits: [
            {
              key: "claude:sess-1", agent: "claude", sessionId: "sess-1", title: "Fix auth flow", pinned: true, branch: "feat/auth",
              snippet: `Check token validation ${"z".repeat(216)}\u2026`, snippetRole: "assistant",
              workspaceId: "ws-studio", workspaceName: "Codara Studio", cwdLabel: "codara-studio", cwdExists: true,
              model: "claude-opus", messageCount: 14, startedAt: 1700000000000, lastAt: 1700000500000,
            },
            {
              key: "antigravity:conv-unbound", agent: "antigravity", sessionId: "conv-unbound", title: "Unbound chat", pinned: false,
              snippet: "General question", snippetRole: "user", cwdExists: true, kept: true, messageCount: 3, lastAt: 1700000600000,
            },
          ],
          hasMore: false, tookMs: 12, enabled: true, indexing: false, totalIndexed: 42,
        }) && !serialized.includes("/Users/alice") && !serialized.includes("secret-folder") && !serialized.includes("ws-ssh"),
        projected,
      );

      for (const [platform, root, child] of [["linux", "/Users/test/app", "/Users/test/app/src/UI"], ["win32", "C:\\Dev\\App", "c:\\dev\\app\\src\\UI"]]) {
        const nested = sessionRemote.projectRemoteSessionSearchResult({
          hits: [child, root, root + "/../private", root + "/a:b"].map((cwd, i) => makeSearchHit({ agent: "pi", sessionId: "nest-" + i, cwd })),
          status: {}, hasMore: false, tookMs: 1,
        }, [{ id: "local", name: "Local", cwd: root }], 4096, platform);
        check("nested " + platform + " sessions use a relative resume folder and exclude traversal",
          isDeepStrictEqual(nested.hits.map((hit) => hit.relativeCwd), platform === "win32" ? ["src/UI", undefined] : ["src/UI", undefined, "a:b"]));
      }

      const tinyBudget = sessionRemote.projectRemoteSessionSearchResult(
        {
          hits: Array.from({ length: 10 }, (_, idx) =>
            makeSearchHit({
              agent: "codex", sessionId: `sess-${idx}`, title: `Session ${idx} ${"a".repeat(80)}`,
              snippet: "b".repeat(120), snippetRole: "user", messageCount: 2, lastAt: 1700000000000 + idx,
            }),
          ),
          hasMore: false,
          tookMs: 5,
          status: { enabled: true, phase: "indexing", sessions: 10 },
        },
        [{ id: "ws-studio", name: "Codara Studio", cwd: "/Users/alice/dev/codara-studio" }],
        1200,
        "darwin",
      );
      check(
        "projectRemoteSessionSearchResult strictly respects wire byte budget and marks hasMore=true",
        tinyBudget.hits.length > 0 &&
          tinyBudget.hits.length < 10 &&
          tinyBudget.hasMore === true &&
          tinyBudget.indexing === true &&
          Buffer.byteLength(JSON.stringify(tinyBudget), "utf8") <= 1200,
        { count: tinyBudget.hits.length, bytes: Buffer.byteLength(JSON.stringify(tinyBudget), "utf8") },
      );
    }

    // 3. Resume session ownership verification (strict workspace & account scope)
    {
      const diskByRuntime = {
        claude: [{ sessionId: "claude-local-1" }],
        codex: [{ sessionId: "codex-local-1" }],
        grok: [{ sessionId: "grok-local-1" }],
      };
      const here = { cwd: "/work/studio" };
      const below = { cwd: "/work/studio/sub" };
      const elsewhere = { cwd: "/work/worktrees/feat" };
      const noFolder = { cwd: null };
      // [agent, session id, the indexed record, may resume in /work/studio]
      const cases = [
        ["claude", "claude-local-1", null, true],
        ["claude", "claude-other-account", here, false],
        ["claude", "claude-other-ws", elsewhere, false],
        ["claude", "pi-exact", null, false],
        ["claude", "abc; touch /tmp/pwn", here, false],
        ["codex", "codex-local-1", null, true],
        ["codex", "codex-sub", below, true],
        ["codex", "codex-other-ws", elsewhere, false],
        ["codex", "codex-outside", { cwd: "/etc/secret" }, false],
        ["codex", "codex-ssh", { cwd: "ssh://box/work/studio" }, false],
        ["grok", "grok-local-1", null, true],
        ["grok", "grok-exact", here, true],
        ["grok", "grok-sub", below, false],
        ["grok", "grok-other-ws", elsewhere, false],
        ["pi", "pi-disk-1", null, true],
        ["pi", "pi-exact", here, true],
        ["pi", "pi-sub", below, false],
        ["pi", "pi-other-ws", elsewhere, false],
        ["pi", "nonexistent-session", null, false],
        ["omp", "omp-disk-1", null, true],
        ["omp", "omp-exact", here, true],
        ["omp", "omp-sub", below, false],
        ["omp", "omp-no-folder", noFolder, false],
        ["omp", "pi-disk-1", null, false],
        ["antigravity", "agy-conv-1", below, true],
        ["antigravity", "agy-unbound", noFolder, true],
        ["antigravity", "agy-open", here, false],
        ["antigravity", "agy-open-unbound", noFolder, false],
        ["antigravity", "agy-unknown", here, false],
        ["antigravity", "agy-missing", here, false],
        ["antigravity", "agy-other-ws", elsewhere, false],
        ["antigravity", "continue", here, false],
        ["shell", "claude-local-1", null, false],
      ];
      const indexedByKey = new Map(cases.map(([agent, id, record]) => [`${agent}:${id}`, record]));
      const verify = (profile, resumeSessionId) =>
        sessionRemote.verifyRemoteResumeSession({
          profile,
          resumeSessionId,
          cwd: "/work/studio",
          workspaceRoot: "/work/studio",
          claudeStateDir: "/home/u/.claude-work",
          listWorkerSessions: async (runtime) => diskByRuntime[runtime] ?? [],
          findSessionFile: async (agent, _cwd, id) => (id === `${agent}-disk-1` ? "/home/u/session.jsonl" : null),
          lookupIndexedSession: async (agent, id) => indexedByKey.get(`${agent}:${id}`) ?? null,
          antigravityConversationHeld: async (id) => id === "agy-unknown" ? null : id === "agy-missing" ? "missing" : id.startsWith("agy-open"),
          platform: "linux",
        });

      const wrong = [];
      for (const [agent, id, , allowed] of cases) {
        if ((await verify(agent, id)) !== (allowed ? id : null)) wrong.push([agent, id]);
      }
      check(
        "verifyRemoteResumeSession accepts this workspace's sessions across all 6 agent runtimes and rejects cross-workspace, cross-account Claude, wrong agent, synthetic continue, and injection shapes",
        wrong.length === 0,
        wrong,
      );
    }

    // 4. sessions.search RPC dispatch, error redaction, and per-device rate limiting
    {
      let nextId = 1;
      const callOn = async (stream, method, params) => {
        const id = nextId++;
        stream.inject(rpc.encodeFrame({ id, method, params }));
        for (let i = 0; i < 6; i += 1) await flush();
        return stream.outbox.find((frame) => frame.id === id);
      };

      const connect = async (keyByte, onStream) => {
        const stream = makeFakeStream(rpc, keyByte);
        onStream(stream);
        await callOn(stream, "hello", {
          protocol: rpc.RPC_PROTOCOL_VERSION,
          device: { publicKey: "claimed", name: "Phone", role: "phone", version: "1" },
        });
        return stream;
      };
      const connectSession = (keyByte, services) =>
        connect(keyByte, (stream) => new rpc.RpcSession(stream, {
          device: { publicKey: "pk", name: "Studio", role: "computer", version: "0.0.0" },
          listWorkspaces: async () => [],
          createTerminal: async () => { throw new Error("not used"); },
          ...services,
        }));

      const errStream = await connectSession(49, {
        searchSessions: async (input) => {
          if (input.workspaceId === "missing-ws") throw new Error("Unknown workspace: missing-ws");
          throw new Error("SQLITE_ERROR: /Users/alice/.codara/search.db corrupted");
        },
      });
      const unknownWsErr = await callOn(errStream, "sessions.search", { scope: "workspace", workspaceId: "missing-ws" });
      const redactedErr = await callOn(errStream, "sessions.search", { query: "boom" });
      check(
        "sessions.search maps Unknown workspace and redacts unexpected internal errors",
        unknownWsErr?.error?.code === "unknown-workspace" &&
          redactedErr?.error?.code === "internal" &&
          redactedErr.error.message === "Could not search sessions." &&
          !redactedErr.error.message.includes("SQLITE"),
        { unknownWsErr, redactedErr },
      );

      const closes = [];
      const hides = [];
      const closeStream = await connectSession(50, {
        peerDevice: { publicKey: "claimed", name: "Phone" },
        terminalLeases: { detachSubscriber() {} },
        studioTerminalLeases: {
          detachSubscriber() {},
          close: (...args) => hides.push(args),
          closeDesktop: async (terminalId, _subscriber, attachmentId, force) => {
            closes.push([terminalId, attachmentId, force]);
            return force ? { closed: true } : { closed: false, reason: "working" };
          },
        },
      });
      const target = { terminalId: "studio-p1", attachmentId: "sta-1" };
      const hidden = await callOn(closeStream, "terminal.close", { ...target, requestId: "request-1" });
      const refusedClose = await callOn(closeStream, "terminal.closeDesktop", target);
      const forcedClose = await callOn(closeStream, "terminal.closeDesktop", { ...target, force: true });
      const badCloses = [];
      for (const params of [{ terminalId: "studio-p1" }, { ...target, force: "yes" }, { ...target, requestId: "request-1" }, null]) {
        badCloses.push(await callOn(closeStream, "terminal.closeDesktop", params));
      }
      const noStore = await callOn(errStream, "terminal.closeDesktop", target);
      check(
        "terminal.closeDesktop passes force through, refuses malformed params, and terminal.close never reaches it",
        hidden?.ok === true && hides.length === 1 &&
          same([refusedClose.result, forcedClose.result], [{ closed: false, reason: "working" }, { closed: true }]) &&
          same(closes, [["studio-p1", "sta-1", false], ["studio-p1", "sta-1", true]]) &&
          badCloses.every((reply) => reply?.error?.code === "invalid-params") &&
          noStore?.error?.code === "unknown-method",
        { hidden, refusedClose, forcedClose, badCloses, noStore },
      );

      let clock = Date.parse("2026-11-23T15:00:00.000Z");
      let searchCalls = 0;
      const service = new remoteAccess.RemoteAccessService({
        remoteDir: path.join(tmpRoot, "remote"),
        deviceName: "Session Search Rate Test",
        appVersion: "test",
        now: () => clock,
        listWorkspaces: async () => [],
        searchSessions: async (input) => {
          searchCalls += 1;
          return { hits: [], hasMore: false, tookMs: 1, enabled: true, indexing: false, totalIndexed: input.limit ?? 30 };
        },
        createTerminal: async () => { throw new Error("not used"); },
        log: () => {},
      });
      const connectDevice = (keyByte) => connect(keyByte, (stream) => service.onAuthorizedStream(stream));

      try {
        const phoneA = await connectDevice(41);
        const burst = [];
        for (let i = 0; i < sessionRemote.SESSION_SEARCH_BURST; i += 1) {
          burst.push(await callOn(phoneA, "sessions.search", { query: "test", scope: "all" }));
        }
        const limited = await callOn(phoneA, "sessions.search", { query: "over" });
        const reconnectedA = await connectDevice(41);
        const stillLimited = await callOn(reconnectedA, "sessions.search", { query: "reconnect" });
        const phoneB = await connectDevice(42);
        const otherPhoneOk = await callOn(phoneB, "sessions.search", { query: "other" });
        const badParams = await callOn(phoneB, "sessions.search", { scope: "workspace" });
        clock += sessionRemote.SESSION_SEARCH_REFILL_MS;
        const refilled = await callOn(reconnectedA, "sessions.search", { query: "refilled" });

        await callOn(reconnectedA, "sessions.search", { query: "drain-again" });
        await service.revokeDevice(Buffer.alloc(32, 41).toString("base64"));
        const freshA = await connectDevice(41);
        const afterRevoke = await callOn(freshA, "sessions.search", { query: "fresh" });

        check(
          "sessions.search enforces device-scoped burst/refill rate limiting across reconnects and clears bucket on revokeDevice",
          burst.every((r) => r?.ok === true) &&
            limited?.error?.code === "rate-limited" &&
            stillLimited?.error?.code === "rate-limited" &&
            otherPhoneOk?.ok === true &&
            badParams?.error?.code === "invalid-params" &&
            refilled?.ok === true &&
            afterRevoke?.ok === true &&
            searchCalls === sessionRemote.SESSION_SEARCH_BURST + 3,
          { searchCalls, expected: sessionRemote.SESSION_SEARCH_BURST + 3, limited: limited?.error, afterRevoke: afterRevoke?.ok },
        );
      } finally {
        await service.setEnabled(false).catch(() => undefined);
      }
    }

    // 5. Renderer & production wiring source guards
    {
      const previewRpcSource = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "Preview", "previewRpc.ts"), "utf8");
      const productionSource = fs.readFileSync(path.join(ROOT, "src", "main", "remote-access", "production.ts"), "utf8");
      const appSource = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "App.tsx"), "utf8");
      check(
        "previewRpc honors fresh: true and closeDesktopPane closes one pane, by the plan, in a local workspace",
        previewRpcSource.includes("const fresh = params.fresh === true;") &&
          previewRpcSource.includes("fresh ? { fresh: true } : undefined") &&
          /closeDesktopPane: async \(input\) => \{\s*await requireLocalWorkspace\(input\.workspaceId\);[\s\S]{0,160}"closePane"/.test(productionSource) &&
          /planPhoneClose\([\s\S]{0,300}tabs\.closeTerminalPaneInWorkspace\(workspaceId, plan\.tabId, paneId\)/.test(appSource),
      );
      const createSource = appSource.slice(appSource.indexOf("setCreateAgentTerminalFn((input)"), appSource.indexOf("setCloseAgentTerminalFn((tabId)"));
      const refusedAt = createSource.indexOf("if (refused) return { refused };");
      check(
        "a phone's resume names its session to the window, which refuses an open one before minting a pane",
        productionSource.includes("resume: { runtime: request.profile, sessionId: resumeSessionId }") &&
          /if \(result\?\.refused\) throw [^\n]*REMOTE_SESSION_ALREADY_OPEN/.test(productionSource) &&
          createSource.includes("phoneResumeRefusal(everyLayout(), resume, agentTerminalPlacementsRef.current.values())") &&
          refusedAt > 0 && refusedAt < createSource.indexOf("tabs.newAgentTerminalTab") &&
          !createSource.includes("await "),
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
