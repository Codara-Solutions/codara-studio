// What each live Cora worker is doing now: the writer's activity
// (src/main/orchestration/worker-feed.ts), with only changes pushed.
//
//   node scripts/test-worker-activity.cjs

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const electronStub = {
  name: "electron-stub",
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "export const BrowserWindow = { getAllWindows: () => [] };",
      loader: "js",
    }));
  },
};
const sharedAlias = {
  name: "shared-alias",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
    }));
  },
};

let failures = 0;
function check(name, condition, detail) {
  if (!condition) failures += 1;
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${condition || detail === undefined ? "" : ` - ${detail}`}`);
}

async function load(dir, entry, name) {
  const outfile = path.join(dir, name);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    plugins: [electronStub, sharedAlias],
  });
  return require(outfile);
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-worker-activity-"));
  try {
    const shared = await load(dir, path.join(ROOT, "src", "shared", "worker-feed.ts"), "shared.cjs");
    const writerModule = await load(dir, path.join(ROOT, "src", "main", "orchestration", "worker-feed.ts"), "main.cjs");
    targets(shared);
    await writer(writerModule, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.log(`worker activity: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("worker activity: all checks passed");
}

function targets(shared) {
  const target = shared.workerActivityTarget;
  check("a file is named by its base name", target({ file_path: "/repo/src/rail/CleanupToast.tsx", content: "x".repeat(9000) }) === "CleanupToast.tsx");
  check("a command is kept, flattened", target({ command: "npm test \n  -- merged-fold" }) === "npm test -- merged-fold");
  check("a search keeps its pattern", target({ pattern: "foldCount" }) === "foldCount");
  const long = target({ command: "x".repeat(400) });
  check("a long target is clipped to one row", long.length === 120 && long.endsWith("…"), String(long.length));
  check("a search names its pattern, not the folder", target({ pattern: "foldCount", path: "src" }) === "foldCount");
  check("a page keeps its host and path only", target({ url: "https://example.com/a/b?sig=abc123&token=x#frag" }) === "https://example.com/a/b");
  const scrubbed = target({ command: "curl -H 'Authorization: Bearer sk-abcdefghijklmnop1234567890' https://example.com" });
  check("a credential in a command is replaced", !scrubbed.includes("sk-abcdefghijklmnop1234567890"), scrubbed);
  check("no known field, no target", target({ content: "secret-ish body" }) === undefined && target("text") === undefined && target(null) === undefined);
}

async function writer(mod, dir) {
  const pushed = [];
  let clock = Date.parse("2026-11-17T12:00:00.000Z");
  const open = (attemptId) =>
    mod.createWorkerFeedWriter({
      runId: "run-1",
      attemptId,
      path: path.join(dir, `${attemptId}.jsonl`),
      publish: () => undefined,
      publishActivity: (activity) => pushed.push(activity),
      partialIntervalMs: 0,
      now: () => new Date((clock += 1000)),
    });
  const feed = open("a1");
  check("a new session is starting", pushed.at(-1)?.step?.kind === "starting");
  feed.tool("call-1", "Bash", { command: "npm test", env: { TOKEN: "never sent" } });
  const tool = pushed.at(-1);
  check(
    "a tool call pushes its name and target only",
    tool.step.kind === "tool" && tool.step.tool === "Bash" && tool.step.target === "npm test" && !JSON.stringify(tool).includes("never sent"),
    JSON.stringify(tool),
  );
  const count = pushed.length;
  feed.result("call-1", "ok", false);
  check("a result sends it back to thinking", pushed.at(-1).step.kind === "thinking" && pushed.length === count + 1);
  feed.textDelta("Look");
  feed.textDelta("ing at it");
  feed.textDelta(" now.");
  check("a reply is one push, not one per delta", pushed.at(-1).step.kind === "reply" && pushed.length === count + 2);
  feed.endMessage();
  check("an ended reply goes back to thinking", pushed.at(-1).step.kind === "thinking");
  feed.steer("Also cover the empty list.", "user");
  check("a message to the worker is not a step", pushed.at(-1).step.kind === "thinking" && pushed.length === count + 3);
  // Overlapping calls: the newest one still open shows until none is.
  feed.tool("p1", "read", { path: "src/one.ts" });
  feed.tool("p2", "read", { path: "src/two.ts" });
  feed.result("p2", "ok", false);
  check("with a call still open, a result shows that call", pushed.at(-1).step.target === "one.ts", JSON.stringify(pushed.at(-1).step));
  feed.result("p1", "ok", false);
  check("once none is open, back to thinking", pushed.at(-1).step.kind === "thinking");
  check("seq only rises", pushed.every((entry, index) => index === 0 || entry.seq > pushed[index - 1].seq));

  const other = open("a2");
  other.tool("c", "read", { path: "src/a.ts" });
  const live = mod.readWorkerActivity("run-1");
  check(
    "a read gives each live worker's current step",
    live.length === 2 && live.find((entry) => entry.attemptId === "a2").step.target === "a.ts",
    JSON.stringify(live.map((entry) => entry.attemptId)),
  );
  check("another run reads none of them", mod.readWorkerActivity("run-2").length === 0);

  const beforeClose = pushed.length;
  await feed.close();
  check("closing pushes the end, and only that", pushed.at(-1).attemptId === "a1" && pushed.at(-1).step === null && pushed.length === beforeClose + 1);
  feed.tool("late", "Bash", { command: "echo late" });
  check("a call after the end is no step", pushed.length === beforeClose + 1 && !mod.readWorkerActivity("run-1").some((entry) => entry.attemptId === "a1"));
  check("an ended worker leaves the read", mod.readWorkerActivity("run-1").map((entry) => entry.attemptId).join() === "a2");

  // A relaunch of the same attempt: the old session ending never drops the new one.
  const relaunched = open("a2");
  relaunched.tool("c2", "edit", { path: "src/b.ts" });
  const pushedBefore = pushed.length;
  await other.close();
  check(
    "the old session closing tells the renderer nothing",
    pushed.slice(pushedBefore).every((entry) => entry.attemptId !== "a2" || entry.step !== null),
    JSON.stringify(pushed.slice(pushedBefore)),
  );
  const after = mod.readWorkerActivity("run-1");
  check("a relaunch keeps its entry when the old session closes", after.length === 1 && after[0].step.target === "b.ts", JSON.stringify(after));
  await relaunched.close();
  check("nothing live, nothing read", mod.readWorkerActivity("run-1").length === 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
