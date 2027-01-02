// codara_feedback_send (src/main/feedback/agent.ts) and the questions it
// waits on (src/main/feedback/approvals.ts), against a local fake of the
// feedback service (tests/e2e/fixtures/feedback-service.cjs).
//
// Invariant: an agent's report reaches the service only after the person
// pressed Send on a question showing that exact text. The one exception is a
// structured problem report while the person chose Send automatically. A "no",
// no answer, a closed window or an agent that stopped waiting sends nothing,
// and a late click acts for nobody.
//
//   node scripts/test-feedback-agent.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { startFeedbackService } = require("../tests/e2e/fixtures/feedback-service.cjs");

const ROOT = path.resolve(__dirname, "..");

async function load(entry) {
  const output = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
    plugins: [
      {
        name: "shared",
        setup(build) {
          build.onResolve({ filter: /^@shared\// }, (args) => ({
            path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
          }));
        },
      },
    ],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", output.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const REPORT = { area: "sessions", issue: "flaky", affected: "both", summary: "Chat freezes after resume" };
const REPORT_TEXT = "[Studio issue] sessions · flaky · affects both\nchat freezes after resume";

// "Ask me every time", through the real question queue.
async function problemReportsAsk({ reportStudioIssue, FeedbackAsks }) {
  const setup = () => {
    const world = { mode: "ask", saved: {}, sent: [], shown: [], onShow: () => {}, windowOpen: true, timeoutMs: 2_000, sendResult: { ok: true, id: "fake-id" } };
    const asks = new FeedbackAsks({
      show: (request) => {
        if (!world.windowOpen) return false;
        world.shown.push(request.message);
        setImmediate(() => world.onShow((value) => asks.answer(request.id, value)));
        return true;
      },
      close: () => {},
    });
    world.report = (params = REPORT, signal) => reportStudioIssue(params, {
      store: { read: async () => world.saved, update: async (patch) => { world.saved = { ...world.saved, ...patch }; } },
      mode: async () => world.mode,
      ask: (message, onShown) => asks.ask(
        { action: "send", agent: "Claude Code", workspaceName: null, kind: "other", message, problemReport: true },
        { timeoutMs: world.timeoutMs, signal, onShown },
      ),
      send: async (message) => { world.sent.push(message); return world.sendResult; },
      signal,
    });
    return world;
  };
  const yes = (answer) => answer("yes");
  const no = (answer) => answer("no");

  // Yes: exactly the text shown is sent, once a day.
  let w = setup();
  w.onShow = yes;
  assert.deepEqual(await w.report(), { sent: true, id: "fake-id", summaryIncluded: true });
  assert.deepEqual([w.shown, w.sent], [[REPORT_TEXT], [REPORT_TEXT]]);
  assert.equal((await w.report()).reason, "duplicate");
  assert.equal(w.shown.length, 1);

  // No: nothing sent, and not asked again that day, reworded, or after
  // switching to Send automatically. The next day it may ask again.
  w = setup();
  w.onShow = no;
  assert.equal((await w.report()).reason, "declined");
  assert.equal((await w.report()).reason, "already_asked");
  assert.equal((await w.report({ ...REPORT, summary: "Session closes after switching tabs" })).reason, "already_asked");
  w.mode = "auto";
  assert.equal((await w.report()).reason, "already_asked");
  assert.deepEqual([w.shown.length, w.sent.length], [1, 0]);
  assert.ok(!JSON.stringify(w.saved).includes("freezes"));
  w.mode = "ask";
  w.saved.issueReports.day = "2001-01-01";
  w.onShow = yes;
  assert.equal((await w.report()).sent, true);

  // No answer: nothing sent, and the problem is not raised again that day.
  w = setup();
  w.timeoutMs = 15;
  assert.equal((await w.report()).reason, "no_answer");
  assert.equal((await w.report()).reason, "already_asked");
  assert.deepEqual([w.shown.length, w.sent.length], [1, 0]);

  // No window: nobody was asked, so it counts against nothing.
  w = setup();
  w.windowOpen = false;
  assert.equal((await w.report()).reason, "no_answer");
  assert.equal(w.saved.issueReports, undefined);
  w.windowOpen = true;
  w.onShow = yes;
  assert.equal((await w.report()).sent, true);

  // The agent stops waiting: nothing sent.
  w = setup();
  const stop = new AbortController();
  w.onShow = () => stop.abort();
  assert.equal((await w.report(REPORT, stop.signal)).sent, false);
  assert.equal(w.sent.length, 0);

  // The choice changes while the question is open. Never wins over a yes;
  // Send automatically does not turn a no or silence into a yes.
  for (const [mode, answer, reason] of [["never", "yes", "disabled"], ["auto", "no", "declined"], ["auto", null, "no_answer"]]) {
    w = setup();
    w.timeoutMs = answer ? 2_000 : 15;
    w.onShow = (reply) => { w.mode = mode; if (answer) reply(answer); };
    assert.equal((await w.report()).reason, reason);
    assert.equal(w.sent.length, 0, `${mode} after ${answer}`);
  }
  w = setup();
  w.onShow = (reply) => { w.mode = "auto"; reply("yes"); };
  assert.equal((await w.report()).sent, true);

  // One question at a time, three a day; a failed send may be retried.
  w = setup();
  w.onShow = yes;
  const together = await Promise.all(["chat", "git"].map((area) => w.report({ ...REPORT, area })));
  assert.deepEqual(together.map((reply) => reply.reason ?? "sent").sort(), ["busy", "sent"]);
  w.sendResult = { ok: false, error: "offline" };
  assert.equal((await w.report({ ...REPORT, area: "docs" })).reason, "offline");
  w.sendResult = { ok: true, id: "fake-id" };
  assert.equal((await w.report({ ...REPORT, area: "docs" })).sent, true);
  assert.equal((await w.report({ ...REPORT, area: "usage" })).reason, "ask_limit");
  assert.equal(w.shown.length, 3);

  // The same report does not go again the next day, and goes again after a week.
  w = setup();
  w.mode = "auto";
  const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  assert.equal((await w.report()).sent, true);
  const [[key]] = Object.entries(w.saved.issueReports.recent);
  w.saved.issueReports = { ...w.saved.issueReports, day: daysAgo(1), recent: { [key]: daysAgo(1) } };
  assert.equal((await w.report()).reason, "duplicate");
  w.saved.issueReports = { ...w.saved.issueReports, day: daysAgo(7), recent: { [key]: daysAgo(7) } };
  assert.equal((await w.report()).sent, true);

  // Unasked: a problem reworded again and again goes twice, and five reports
  // go in a day, also when two arrive together.
  w = setup();
  w.mode = "auto";
  assert.equal((await w.report()).sent, true);
  assert.equal((await w.report({ ...REPORT, summary: "Session closes after switching tabs" })).sent, true);
  assert.equal((await w.report({ ...REPORT, summary: "Session stuck after resume" })).reason, "duplicate");
  for (const area of ["chat", "git"]) assert.equal((await w.report({ ...REPORT, area })).sent, true);
  const last = await Promise.all(["usage", "files"].map((area) => w.report({ ...REPORT, area })));
  assert.deepEqual(last.map((reply) => reply.reason ?? "sent").sort(), ["day_limit", "sent"]);
  assert.deepEqual([w.shown.length, w.sent.length], [0, 5]);

  // Never: no question and nothing sent.
  w = setup();
  w.mode = "never";
  assert.equal((await w.report()).reason, "disabled");
  assert.deepEqual([w.shown.length, w.sent.length], [0, 0]);
}

// agent-tool.ts and admin-tool.ts as the app wires them, with the windows,
// the preferences and the network replaced.
async function modesReachTheTool() {
  const world = (globalThis.__feedbackTest = { mode: "ask", asked: [], sent: [], answer: "yes", saved: {} });
  const fakes = {
    "../preferences-store": "export const loadPreferences = async () => ({ agentProblemReports: globalThis.__feedbackTest.mode });",
    "../storage": "export const loadState = async () => ({ workspaces: [] });",
    "../preview-tools/workspace-status": "export const callerWorkspace = async () => ({ refusal: {} });",
    "./asks": "export const feedbackAsks = () => ({ ask: async (request, options) => { const w = globalThis.__feedbackTest; w.asked.push(request); options.onShown?.(); return w.answer; } });",
    "./admin-token": "export const feedbackAdminToken = async () => null;",
    "./service": `const w = globalThis.__feedbackTest;
      export const feedbackStore = () => ({ read: async () => w.saved, update: async (patch) => { w.saved = { ...w.saved, ...patch }; } });
      export const sendStudioFeedback = async (draft, source) => { w.sent.push([source, draft.message]); return { ok: true, id: "fake-id" }; };`,
  };
  const output = await esbuild.build({
    stdin: {
      contents: 'export { runAgentFeedbackSend } from "./agent-tool"; export { feedbackAdminConfigured } from "./admin-tool";',
      resolveDir: path.join(ROOT, "src/main/feedback"),
      loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "cjs", logLevel: "silent",
    plugins: [{
      name: "fakes",
      setup(build) {
        build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, "src/shared", `${args.path.slice(8)}.ts`) }));
        build.onResolve({ filter: /^\./ }, (args) => (Object.hasOwn(fakes, args.path) ? { path: args.path, namespace: "fake" } : undefined));
        build.onLoad({ filter: /.*/, namespace: "fake" }, (args) => ({ contents: fakes[args.path] }));
      },
    }],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", output.outputFiles[0].text)(mod, mod.exports, require);
  const { runAgentFeedbackSend, feedbackAdminConfigured } = mod.exports;
  const written = { kind: "bug", message: "The rail flickers." };
  for (const mode of ["never", "ask", "auto"]) {
    for (const answer of ["yes", "no", null]) {
      Object.assign(world, { mode, answer, asked: [], sent: [], saved: {} });
      assert.equal((await runAgentFeedbackSend(written, {})).sent, answer === "yes");
      assert.deepEqual(world.asked.map((ask) => [ask.message, ask.problemReport]), [[written.message, undefined]], `${mode}: written feedback always asks`);
      assert.deepEqual(world.sent, answer === "yes" ? [["agent", written.message]] : []);

      Object.assign(world, { asked: [], sent: [] });
      const goes = mode === "auto" || (mode === "ask" && answer === "yes");
      assert.equal((await runAgentFeedbackSend(REPORT, {})).sent, goes, `${mode}, ${answer}`);
      assert.deepEqual(world.asked.map((ask) => [ask.message, ask.problemReport]), mode === "ask" ? [[REPORT_TEXT, true]] : []);
      assert.deepEqual(world.sent, goes ? [["agent", REPORT_TEXT]] : []);
    }
    // Written text cannot ride on the automatic path.
    Object.assign(world, { asked: [], sent: [] });
    assert.equal((await runAgentFeedbackSend({ ...REPORT, ...written }, {})).sent, false);
    assert.deepEqual([world.asked, world.sent], [[], []]);
    const status = await feedbackAdminConfigured();
    assert.equal(status.reportMode, mode === "never" ? undefined : mode);
    assert.equal(Boolean(status.issueCategories), mode !== "never");
  }
  delete globalThis.__feedbackTest;
}

async function main() {
  const { agentSendFeedback, AgentFeedbackParamsError } = await load("src/main/feedback/agent.ts");
  const { FeedbackAsks } = await load("src/main/feedback/approvals.ts");
  const { sendFeedback } = await load("src/main/feedback/client.ts");
  const { reportStudioIssue } = await load("src/main/feedback/issues.ts");
  let saved = {};
  const sent = [];
  const automatic = {
    store: { read: async () => saved, update: async patch => { saved = { ...saved, ...patch }; } },
    mode: async () => "auto",
    ask: async () => assert.fail("Send automatically must not ask"),
    send: async message => { sent.push(message); return { ok: true, id: "fake-id" }; },
  };
  const sample = { area: "sessions", issue: "flaky", affected: "both" };
  assert.equal((await reportStudioIssue(sample, { ...automatic, mode: async () => "never" })).reason, "disabled");
  for (const bad of [{ message: "private" }, { area: "workspace name" }, { issue: "free text" }, { affected: "name" }]) {
    assert.equal((await reportStudioIssue({ ...sample, ...bad }, automatic)).sent, false);
  }
  assert.equal(sent.length, 0);
  const pair = await Promise.all([1, 2].map(() => reportStudioIssue({ ...sample, callerClient: "private" }, automatic)));
  assert.equal(pair.filter(reply => reply.sent).length, 1);
  assert.deepEqual(sent, ["[Studio issue] sessions · flaky · affects both"]);
  for (const area of ["models", "worktrees", "docs"]) await reportStudioIssue({ ...sample, area }, automatic);
  assert.equal((await reportStudioIssue({ ...sample, area: "git" }, automatic)).sent, true);
  assert.equal(sent.length, 5);
  saved = {};
  const slow = { ...sample, summary: "Pressing Enter in Pi Chat does nothing." };
  assert.equal((await reportStudioIssue(slow, automatic)).summaryIncluded, true);
  assert.equal(sent.at(-1), "[Studio issue] sessions · flaky · affects both\npressing enter in pi chat does nothing");
  assert.equal((await reportStudioIssue({ ...slow, summary: slow.summary.toLowerCase() }, automatic)).reason, "duplicate");
  assert.equal((await reportStudioIssue({ ...sample, summary: "Session closes after switching tabs" }, automatic)).sent, true);
  assert.ok(!JSON.stringify(saved).includes("pressing"));
  for (const summary of ["Email dev@example.test", "Opening /tmp/fake-home failed", "The Acme workspace is slow", "https://example.test", "FAKE_KEY_1234", "send\nprivate", "x".repeat(301)]) {
    saved = {};
    const filtered = await reportStudioIssue({ ...sample, summary }, automatic);
    assert.equal(filtered.summaryIncluded, false);
    assert.equal(sent.at(-1), "[Studio issue] sessions · flaky · affects both");
  }
  const next = { ...sample, issue: "broken" };
  const failed = { ...automatic, send: async () => ({ ok: false, error: "offline" }) };
  assert.equal((await reportStudioIssue(next, failed)).sent, false);
  assert.equal((await reportStudioIssue(next, automatic)).sent, true);
  const separate = ["usage", "chat"].map(area => ({ ...sample, area }));
  await Promise.all(separate.map(issue => reportStudioIssue(issue, automatic)));
  for (const issue of separate) assert.equal((await reportStudioIssue(issue, automatic)).reason, "duplicate");

  await problemReportsAsk({ reportStudioIssue, FeedbackAsks });
  await modesReachTheTool();

  const service = await startFeedbackService();
  const env = { CODARA_FEEDBACK_URL: service.url };
  const shown = [];
  const closed = [];
  let windowOpen = true;
  const asks = new FeedbackAsks({
    show: (request) => (windowOpen ? (shown.push(request), true) : false),
    close: (payload) => closed.push(payload),
  });
  const deps = (signal) => ({
    caller: async () => ({ agent: "Claude Code", workspaceName: "web" }),
    ask: (request, abort) => asks.ask(request, { timeoutMs: 2_000, signal: abort }),
    send: (draft) =>
      sendFeedback(
        { ...draft, source: "agent", appVersion: "1.4.2", platform: "linux-x64" },
        { env },
      ),
    signal,
  });
  // Answers the next question as soon as it is shown.
  const answerNext = (value) => {
    const seen = shown.length;
    const timer = setInterval(() => {
      if (shown.length > seen) {
        clearInterval(timer);
        assert.equal(asks.answer(shown.at(-1).id, value), true);
      }
    }, 2);
  };

  try {
    // Yes: the question shows the exact text and who asks; then it is sent.
    answerNext("yes");
    const yes = await agentSendFeedback({ kind: "bug", message: "  The rail flickers.\n" }, deps());
    assert.deepEqual(yes, { sent: true, id: service.state.items[0].id });
    assert.deepEqual(
      { ...shown.at(-1), id: undefined, expiresAt: undefined },
      { action: "send", agent: "Claude Code", workspaceName: "web", kind: "bug", message: "The rail flickers.", id: undefined, expiresAt: undefined },
    );
    const body = JSON.parse(service.state.requests.at(-1).body);
    assert.equal(body.source, "agent");
    assert.equal(body.message, "The rail flickers.");
    assert.ok(!("contact" in body), "an agent never sends a contact");

    // No: nothing reaches the service.
    const before = service.state.requests.length;
    answerNext("no");
    const no = await agentSendFeedback({ kind: "idea", message: "Pin tabs." }, deps());
    assert.deepEqual([no.sent, no.reason], [false, "declined"]);
    assert.equal(service.state.requests.length, before);

    // No answer before the timeout: nothing sent, the card is closed, and a
    // late click is refused.
    const quick = new FeedbackAsks({ show: (request) => (shown.push(request), true), close: (payload) => closed.push(payload) });
    const timedOut = await agentSendFeedback(
      { kind: "other", message: "Hello" },
      { ...deps(), ask: (request) => quick.ask(request, { timeoutMs: 20 }) },
    );
    assert.deepEqual([timedOut.sent, timedOut.reason], [false, "no_answer"]);
    assert.equal(closed.at(-1).reason, "expired");
    assert.equal(quick.answer(shown.at(-1).id, "yes"), false, "a late Send acts for nobody");
    assert.equal(service.state.requests.length, before);

    // The agent stops waiting: the question is withdrawn.
    const controller = new AbortController();
    const pending = agentSendFeedback({ kind: "bug", message: "Gone" }, deps(controller.signal));
    while (asks.list().length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    const withdrawnId = asks.list()[0].id;
    controller.abort();
    assert.deepEqual([(await pending).sent, (await pending).reason], [false, "no_answer"]);
    assert.deepEqual(closed.at(-1), { id: withdrawnId, reason: "withdrawn" });
    assert.equal(asks.list().length, 0);

    // No window to ask in: nothing sent.
    windowOpen = false;
    const noWindow = await agentSendFeedback({ kind: "bug", message: "Hidden" }, deps());
    assert.deepEqual([noWindow.sent, noWindow.reason], [false, "no_answer"]);
    windowOpen = true;
    assert.equal(service.state.requests.length, before);

    const shownBefore = shown.length;
    // Bad input is refused before any question.
    for (const params of [{ kind: "rant", message: "x" }, { kind: "bug" }, { kind: "bug", message: "  " }, { kind: "bug", message: "x".repeat(4001) }, { kind: "bug", message: "nul \u0000" }]) {
      await assert.rejects(agentSendFeedback(params, deps()), AgentFeedbackParamsError);
    }
    assert.equal(shown.length, shownBefore);

    // A failure comes back as a sentence, not a throw.
    answerNext("yes");
    service.state.next.push("rate_limited");
    const limited = await agentSendFeedback({ kind: "bug", message: "Again" }, deps());
    assert.deepEqual(limited, { sent: false, reason: "rate_limited", note: "Too many reports were sent from here. Try again in 25 minutes." });
  } finally {
    await service.close();
  }
  console.log("test-feedback-agent: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
