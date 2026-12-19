// Finding things in a Cora chat and across old chats.
//
//   node scripts/test-chat-search.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const CHAT = path.join(ROOT, "src", "renderer", "src", "components", "chat");

async function loadSearch() {
  const out = await esbuild.build({
    entryPoints: [path.join(CHAT, "conversation-search.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  const S = await loadSearch();

  test("rows match case-insensitively, in order, and a blank query matches nothing", () => {
    const rows = ["Run npm test", "nothing here", "NPM install", ""];
    assert.deepEqual(S.findMatchingRows(rows, "npm"), [0, 2]);
    assert.deepEqual(S.findMatchingRows(rows, "  NPM "), [0, 2]);
    assert.deepEqual(S.findMatchingRows(rows, "   "), []);
    assert.deepEqual(S.findMatchingRows(rows, "absent"), []);
  });

  test("stepping wraps both ways and starts from the right end", () => {
    assert.equal(S.stepMatch(-1, 1, 3), 0);
    assert.equal(S.stepMatch(-1, -1, 3), 2);
    assert.equal(S.stepMatch(2, 1, 3), 0);
    assert.equal(S.stepMatch(0, -1, 3), 2);
    assert.equal(S.stepMatch(1, 1, 3), 2);
    assert.equal(S.stepMatch(0, 1, 0), -1);
  });

  const run = (id, title, messages) => ({
    id,
    title,
    humanMessages: messages.map((message, i) => ({ id: `${id}-${i}`, message })),
  });
  const runs = [
    run("a", "Fix the login page", ["please fix login"]),
    run("b", "Markdown audit", ["run `npm run typecheck` and report", "done"]),
    run("c", "Untitled", []),
  ];

  test("history matches titles first, then message text with a snippet", () => {
    assert.deepEqual(S.filterChatHistory(runs, "").map((m) => m.run.id), ["a", "b", "c"]);
    const title = S.filterChatHistory(runs, "LOGIN");
    assert.deepEqual(title.map((m) => m.run.id), ["a"]);
    assert.equal(title[0].snippet, undefined);
    const body = S.filterChatHistory(runs, "typecheck");
    assert.deepEqual(body.map((m) => m.run.id), ["b"]);
    assert.match(body[0].snippet, /npm run typecheck/);
    assert.deepEqual(S.filterChatHistory(runs, "zzz"), []);
  });

  test("snippets are trimmed around the hit", () => {
    const long = `${"a ".repeat(100)}needle${" b".repeat(100)}`;
    const [match] = S.filterChatHistory([run("d", "x", [long])], "needle");
    assert.ok(match.snippet.startsWith("…") && match.snippet.endsWith("…"));
    assert.ok(match.snippet.length < 130, match.snippet);
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
