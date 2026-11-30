// Agent session search with a typo: when a search finds nothing, each word
// the index has never seen is replaced by the closest indexed word, and the
// answer says which words were replaced.
//
//   node scripts/test-session-search-typos.cjs
//
// The transcripts are small fixtures written into a temp folder; no real
// transcript or index is read.

"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

// The agent tool's handler reads the workspace list from storage; a stub
// keeps the bundle off Electron.
const stubStorage = {
  name: "stub-storage",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/storage$/ }, () => ({ path: "storage", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "export const loadState = async () => ({ workspaces: [] });",
      loader: "js",
    }));
  },
};

async function load(work) {
  const outfile = path.join(work, "session-search-typos-test.cjs");
  await esbuild.build({
    plugins: [stubStorage],
    stdin: {
      contents: [
        'export * from "./src/main/session-search/session-index";',
        'export * from "./src/shared/session-search";',
        'export { provideAgentSessionSearch, sessionSearchTools } from "./src/main/preview-tools/session-search";',
      ].join("\n"),
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  return require(outfile);
}

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();

function writeSession(root, folder, prompts) {
  const id = crypto.randomUUID();
  const cwd = `/work/${folder}`;
  const records = prompts.flatMap(([user, reply], index) => [
    { type: "user", cwd, timestamp: at(index * 2), message: { role: "user", content: user } },
    {
      type: "assistant",
      timestamp: at(index * 2 + 1),
      message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: reply }] },
    },
  ]);
  const file = path.join(root, `-work-${folder}`, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return id;
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "codara-session-typos-test-"));
  try {
    const m = await load(work);
    const root = path.join(work, "projects");
    const ids = {
      deployA: writeSession(root, "a", [["Please deploy the staging server", "Deployed staging."]]),
      deployB: writeSession(root, "b", [["Can we deploy tonight?", "Yes, deploy after the tests."]]),
      zebraParser: writeSession(root, "c", [["The zebra parser drops lines", "Fixed the parser."]]),
      zebraOnly: writeSession(root, "d", [["Zebra stripes on the button", "Styled."]]),
      parser: writeSession(root, "e", [["Rewrite the config parser", "The parser is rewritten."]]),
      parsec: writeSession(root, "f", [["One parsec is far", "Indeed."]]),
      yogurt: writeSession(root, "g", [["Купи йогурт", "Куплю."]]),
      logos: writeSession(root, "h", [["Ο λόγος", "Ναι."]]),
    };
    const index = await m.SessionIndex.open(path.join(work, "index", "sessions.sqlite"), "linux");
    try {
      await index.sync([{ agent: "claude", dir: root }], new Set(["claude"]), { checkpoint: async () => undefined });
      const search = (query, extra = {}) =>
        index.search({ query, agents: ["claude"], scopeKeys: null, limit: 20, offset: 0, now: Date.now(), snippetTokens: 10, ...extra });
      const sessions = (result) => result.hits.map((hit) => hit.sessionId).sort();
      const deploySessions = [ids.deployA, ids.deployB].sort();

      check("the right word finds its sessions and is never corrected", () => {
        const result = search("deploy");
        assert.deepEqual(sessions(result), deploySessions);
        assert.equal(result.correction, null);
        assert.deepEqual(result.unknownWords, []);
      });

      for (const [kind, typo] of [["transposed", "depoly"], ["missing", "deply"], ["wrong", "deplpy"]]) {
        check(`a ${kind} letter finds the sessions of the right word and says so`, () => {
          const result = search(typo);
          assert.deepEqual(sessions(result), deploySessions);
          assert.deepEqual(result.correction, { query: "deploy", replaced: [{ from: typo, to: "deploy" }] });
          assert.ok(result.hits.every((hit) => hit.snippet?.toLowerCase().includes("\u0001deploy")), "snippets mark the corrected word");
        });
      }

      check("a typo of a word not last in the query is matched exactly", () => {
        const result = search("depoly tonight");
        assert.deepEqual(sessions(result), [ids.deployB]);
        assert.deepEqual(result.correction?.replaced, [{ from: "depoly", to: "deploy" }]);
      });

      check("in several words only the word that matched nothing is replaced", () => {
        const result = search("zebra prser");
        assert.deepEqual(sessions(result), [ids.zebraParser]);
        assert.deepEqual(result.correction, { query: "zebra parser", replaced: [{ from: "prser", to: "parser" }] });
      });

      check("the neighbour more sessions hold wins", () => {
        const result = search("parsex");
        assert.deepEqual(result.correction?.replaced, [{ from: "parsex", to: "parser" }]);
        assert.deepEqual(sessions(result), [ids.zebraParser, ids.parser].sort());
      });

      check("a closer word missing from the scope gives the next one its turn", () => {
        const result = search("parsex", { scopeKeys: [m.sessionCwdKey("/work/f", "linux")] });
        assert.deepEqual(sessions(result), [ids.parsec]);
        assert.deepEqual(result.correction?.replaced, [{ from: "parsex", to: "parsec" }]);
      });

      check("a replacement is never a word only sessions outside the scope hold", () => {
        const result = search("staging parsex", { scopeKeys: [m.sessionCwdKey("/work/a", "linux")] });
        assert.deepEqual(sessions(result), [ids.deployA]);
        assert.equal(result.correction, null);
      });

      check("a word with no close match keeps the correction of the others, matching any word", () => {
        const result = search("depoly qqxzvw");
        assert.deepEqual(sessions(result), deploySessions);
        assert.deepEqual(result.correction, { query: "deploy qqxzvw", replaced: [{ from: "depoly", to: "deploy" }] });
        assert.deepEqual(result.unknownWords, ["qqxzvw"]);
      });

      check("only a search of every folder says which words the index lacks", () => {
        const scoped = search("qqxzvw", { scopeKeys: [m.sessionCwdKey("/work/a", "linux")] });
        assert.deepEqual(scoped.hits, []);
        assert.deepEqual(scoped.unknownWords, []);
      });

      check("words outside Latin script are folded as the index folds them", () => {
        const result = search("йогрут");
        assert.deepEqual(sessions(result), [ids.yogurt]);
        assert.deepEqual(result.correction?.replaced, [{ from: "йогрут", to: "йогурт" }]);
        const known = search("йогурт");
        assert.equal(known.correction, null);
        assert.deepEqual(known.unknownWords, []);
        assert.equal(m.foldSessionTerm("Йогурт"), "йогурт");
        assert.equal(m.foldSessionTerm("ΛΌΓΟΣ"), "λόγοσ");
        assert.ok(m.sessionTermNeighbours("йогрт").includes("йогурт"), "a missing Cyrillic letter is offered");
        const greek = search("λογος");
        assert.deepEqual(sessions(greek), [ids.logos]);
        assert.deepEqual(greek.correction?.replaced, [{ from: "λογος", to: "λόγοσ" }]);
      });

      check("a search that already has results is never changed", () => {
        const prefix = search("dep");
        assert.equal(prefix.correction, null);
        assert.deepEqual(sessions(prefix), deploySessions);
        // Every word is real, no session holds both: the any-word answer, not a correction.
        const apart = search("parsec staging");
        assert.equal(apart.correction, null);
        assert.deepEqual(apart.unknownWords, []);
        assert.deepEqual(sessions(apart), [ids.deployA, ids.parsec].sort());
      });

      check("a word with no close match still returns nothing and says so", () => {
        const result = search("qqxzvw");
        assert.deepEqual(result.hits, []);
        assert.equal(result.correction, null);
        assert.deepEqual(result.unknownWords, ["qqxzvw"]);
        assert.equal(m.sessionSearchAgentNote(0, result.correction, result.unknownWords), "No session matched. Try fewer or other words. No indexed word is close to: qqxzvw.");
      });

      check("short words and numbers are never corrected", () => {
        assert.deepEqual(m.sessionTermNeighbours("ab"), []);
        assert.deepEqual(m.sessionTermNeighbours("4096"), []);
        assert.equal(search("zz").correction, null);
      });

      check("the agent note names the replaced words", () => {
        const result = search("zebra prser");
        assert.equal(
          m.sessionSearchAgentNote(result.hits.length, result.correction, result.unknownWords),
          'Nothing matched the words as typed, so these are results for "zebra parser" (replaced "prser" with "parser").',
        );
        assert.equal(m.sessionSearchAgentNote(2, null, []), null);
      });

      check("neighbours cover one dropped, added, changed or swapped letter, accents folded", () => {
        const near = new Set(m.sessionTermNeighbours("depoly"));
        for (const word of ["deploy", "deoly", "deppoly", "depold"]) assert.ok(near.has(word), word);
        assert.ok(!near.has("depoly"));
        assert.equal(m.foldSessionTerm("Déployé"), "deploye");
      });
      // codara_session_search (server.js) forwards to this handler unchanged.
      const tool = m.sessionSearchTools["session.search"];
      const host = { scopeToCaller: async () => undefined, getRun: async () => null };
      const callTool = async (query) => {
        m.provideAgentSessionSearch(async (input) => {
          const result = search(input.query);
          return {
            scope: "all",
            correction: result.correction,
            unknownWords: result.unknownWords,
            hits: result.hits.map((hit) => ({ agent: hit.agent, sessionId: hit.sessionId, title: hit.title, snippet: null, cwd: hit.cwd, lastAt: null, messageCount: hit.messageCount })),
          };
        });
        return tool.run({ query }, "session.search", host);
      };
      const fixed = await callTool("depoly");
      check("the agent tool says which word it replaced", () => {
        assert.equal(fixed.ok, true);
        assert.equal(fixed.searchedFor, "deploy");
        assert.deepEqual(fixed.replaced, [{ from: "depoly", to: "deploy" }]);
        assert.match(fixed.note, /"depoly" with "deploy"/);
        assert.deepEqual(fixed.sessions.map((hit) => hit.sessionId).sort(), deploySessions);
      });
      const plain = await callTool("deploy");
      const missing = await callTool("qqxzvw");
      check("the agent tool leaves a found search alone and names a word it could not place", () => {
        assert.equal(plain.searchedFor, undefined);
        assert.equal(plain.note, undefined);
        assert.deepEqual(missing.sessions, []);
        assert.equal(missing.note, "No session matched. Try fewer or other words. No indexed word is close to: qqxzvw.");
      });
    } finally {
      index.close();
    }
    console.log(`\n${passed} session search typo checks passed`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
