// test-runner: heavy (peaks near 300 MB, like test-source-lanes)
"use strict";
// A lane's size split (src/shared/lane-size.ts, DESIGN.md "Source Control",
// "Branch size split"): the path rule as a table, the parts always adding up
// to the total the lane shows, and the read in src/main/git-lanes.ts against a
// throwaway repository: binary files count zero, untracked files are split
// too, and the split comes from the one numstat the lane already ran, with no
// extra git process.
//
//   node scripts/test-lane-size.cjs

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

// Every git the lane read starts goes through execFile; this records its arguments.
const gitCalls = [];
const execFile = (...args) => {
  if (args[0] === "git") gitCalls.push(args[1]);
  return childProcess.execFile(...args);
};
execFile[util.promisify.custom] = (...args) => {
  if (args[0] === "git") gitCalls.push(args[1]);
  return util.promisify(childProcess.execFile)(...args);
};
const countingRequire = (name) =>
  name === "node:child_process" || name === "child_process" ? { ...childProcess, execFile } : require(name);

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: `
        export * from "./main/git-lanes";
        export * from "./shared/lane-size";
      `,
      resolveDir: path.join(ROOT, "src"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src/shared") },
    external: ["ssh2", "cpu-features"],
    plugins: [{
      name: "no-electron",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = {};", loader: "js" }));
      },
    }],
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, countingRequire);
  return mod.exports;
}

const TABLE = [
  // code
  ["src/main/git-lanes.ts", "code"],
  ["index.js", "code"],
  ["src/latest.ts", "code"],
  ["src/contest/inspect.py", "code"],
  ["requirements.txt", "code"],
  ["Makefile", "code"],
  ["src/testing.ts", "code"],
  ["src/builder/index.ts", "code"],
  ["build/installer.nsh", "code"],
  ["extensions/chrome/build/pack.mjs", "code"],
  ["src/build/index.ts", "code"],
  ["app/docs/page.tsx", "code"],
  ["src/components/docs/DocsPanel.tsx", "code"],
  // tests: folders
  ["tests/e2e/source-lanes.spec.ts", "tests"],
  ["test/helpers.js", "tests"],
  ["src/__tests__/app.tsx", "tests"],
  ["pkg/testdata/input.json", "tests"],
  ["src/__mocks__/fs.ts", "tests"],
  ["src/components/__snapshots__/Row.tsx.snap", "tests"],
  ["e2e/login.ts", "tests"],
  ["Spec/models.rb", "tests"],
  ["tests/fixtures/package-lock.json", "tests"],
  ["tests/fixtures/README.md", "tests"],
  // tests: names
  ["src/app.test.ts", "tests"],
  ["src/app.spec.tsx", "tests"],
  ["pkg/server_test.go", "tests"],
  ["lib/user-spec.js", "tests"],
  ["test_models.py", "tests"],
  ["scripts/test-source-lanes.cjs", "tests"],
  ["conftest.py", "tests"],
  ["src/main/java/com/acme/WidgetTest.java", "tests"],
  ["Acme.Tests/WidgetTests.cs", "tests"],
  ["src/output.snap", "tests"],
  ["C:\\repo\\src\\app.test.ts", "tests"],
  // docs
  ["README.md", "docs"],
  ["DESIGN.md", "docs"],
  ["docs/architecture.md", "docs"],
  ["docs/diagram.svg", "docs"],
  ["Documentation/setup.txt", "docs"],
  ["guide/intro.mdx", "docs"],
  ["notes/test-plan.md", "docs"],
  ["api/index.rst", "docs"],
  ["LICENSE", "docs"],
  ["CHANGELOG", "docs"],
  ["LICENSE.txt", "docs"],
  ["COPYING", "docs"],
  ["docs/examples/demo.test.ts", "tests"],
  // generated
  ["package-lock.json", "generated"],
  ["web/yarn.lock", "generated"],
  ["pnpm-lock.yaml", "generated"],
  ["Cargo.lock", "generated"],
  ["bun.lockb", "generated"],
  ["go.sum", "generated"],
  ["docs/package-lock.json", "generated"],
  ["dist/index.js", "generated"],
  ["packages/ui/dist/main.css", "generated"],
  ["vendor/jquery.min.js", "generated"],
  ["static/app.min.css", "generated"],
  ["static/app.js.map", "generated"],
  ["src/api.generated.ts", "generated"],
  ["src/__generated__/schema.ts", "generated"],
  ["proto/widget.pb.go", "generated"],
  ["proto/widget_pb2.py", "generated"],
  ["dist/README.md", "generated"],
];

function git(cwd, ...args) {
  return childProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

const SUBCOMMANDS = new Set(["rev-parse", "merge-base", "diff", "ls-files", "status", "show", "log", "cat-file"]);
const sum = (size, key) => Object.values(size).reduce((total, part) => total + part[key], 0);

(async () => {
  const api = await load();

  // The path rule
  const wrong = TABLE.filter(([file, kind]) => api.laneFileKind(file) !== kind).map(([file, kind]) => `${file}: wanted ${kind}, got ${api.laneFileKind(file)}`);
  assert.deepEqual(wrong, [], "every path in the table gets its kind");

  // The parts always add up to the total, over random files.
  let seed = 7;
  const random = (limit) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % limit);
  for (let round = 0; round < 200; round++) {
    const files = Array.from({ length: random(30) }, () => {
      const [file] = TABLE[random(TABLE.length)];
      const binary = random(10) === 0;
      return { path: file, additions: binary ? 0 : random(500), deletions: binary ? 0 : random(500) };
    });
    const size = api.laneSize(files);
    assert.equal(sum(size, "additions"), files.reduce((total, file) => total + file.additions, 0));
    assert.equal(sum(size, "deletions"), files.reduce((total, file) => total + file.deletions, 0));
  }
  assert.deepEqual(api.laneSize([]), api.emptyLaneSize());

  // A real checkout: the brief's branch, 10 lines of code, 20 of tests, 5 in a lockfile.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-lane-size-")));
  try {
    process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@example.invalid\n");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    childProcess.execFileSync("git", ["init", "-q", "-b", "main", repo]);
    fs.writeFileSync(path.join(repo, "README.md"), "# widgets\nold line\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");
    const tree = path.join(root, "tree");
    git(repo, "worktree", "add", "-q", "-b", "feat/size", tree);
    const lines = (count, word) => Array.from({ length: count }, (_, index) => `${word} ${index}`).join("\n") + "\n";
    fs.mkdirSync(path.join(tree, "src"));
    fs.writeFileSync(path.join(tree, "src", "widget.ts"), lines(10, "code"));
    fs.writeFileSync(path.join(tree, "src", "widget.test.ts"), lines(20, "test"));
    fs.writeFileSync(path.join(tree, "package-lock.json"), lines(5, "lock"));
    fs.writeFileSync(path.join(tree, "logo.png"), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
    fs.writeFileSync(path.join(tree, "README.md"), "# widgets\n");
    git(tree, "add", "-A");
    git(tree, "commit", "-q", "-m", "size work");
    fs.writeFileSync(path.join(tree, "docs.md"), lines(3, "doc"));

    gitCalls.length = 0;
    const changes = await api.computeLaneChanges(tree, { defaultBase: async () => "main" });
    assert.equal(changes.error, undefined);
    assert.deepEqual(changes.size, {
      code: { additions: 10, deletions: 0 },
      tests: { additions: 20, deletions: 0 },
      docs: { additions: 3, deletions: 1 },
      generated: { additions: 5, deletions: 0 },
    }, "untracked files are split too, and the binary file counts zero");
    assert.equal(sum(changes.size, "additions"), changes.additions, "the parts add up to the lane's +");
    assert.equal(sum(changes.size, "deletions"), changes.deletions, "the parts add up to the lane's -");
    assert.deepEqual(
      gitCalls.map((args) => args.find((arg) => SUBCOMMANDS.has(arg)) ?? args.join(" ")),
      ["rev-parse", "rev-parse", "merge-base", "diff", "diff", "ls-files"],
      "the split adds no git process to the lane's read",
    );
    assert.equal(gitCalls.filter((args) => args.includes("--numstat")).length, 1, "one numstat per lane");

    // Every file counts, also past the files a lane sends to the panel.
    for (let index = 0; index < 210; index++) fs.writeFileSync(path.join(tree, "src", `extra-${index}.test.ts`), "x\n");
    const many = await api.computeLaneChanges(tree, { defaultBase: async () => "main" });
    assert.ok(many.files.length < many.fileCount, "the file list is cut short");
    assert.equal(sum(many.size, "additions"), many.additions, "the split still covers every file");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Large data files (the 1 Dec 2026 report: a branch of big JSON and CSV
  // files read +783,968 on the row where git said 1,330,094): the lane's
  // total is git's own, the row's number is the Code part of it, and an
  // untracked file too big to read marks its part as "at least".
  const big = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-lane-size-big-")));
  process.env.GIT_CONFIG_GLOBAL = path.join(big, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@example.invalid\n");
  try {
    const repo = path.join(big, "repo");
    fs.mkdirSync(repo);
    childProcess.execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const rows = (count, word) => Array.from({ length: count }, (_, index) => `${word},${index},${index * 7}`).join("\n") + "\n";
    fs.mkdirSync(path.join(repo, "data"));
    fs.writeFileSync(path.join(repo, "data", "old.csv"), rows(797, "old"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");
    git(repo, "checkout", "-q", "-b", "feat/prices");
    fs.writeFileSync(path.join(repo, "data", "prices.json"), `[\n${Array.from({ length: 120_000 }, (_, index) => `  {"day": ${index}, "close": ${index * 3}},`).join("\n")}\n]\n`);
    fs.mkdirSync(path.join(repo, "tests", "fixtures"), { recursive: true });
    fs.writeFileSync(path.join(repo, "tests", "fixtures", "ticks.csv"), rows(90_000, "tick"));
    fs.mkdirSync(path.join(repo, "docs"));
    fs.writeFileSync(path.join(repo, "docs", "sample.csv"), rows(15_000, "doc"));
    fs.rmSync(path.join(repo, "data", "old.csv"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "price history");
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "report.py"), rows(12, "line"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "report");

    const shortstat = git(repo, "diff", "--shortstat", "main...HEAD");
    const gitAdded = Number(/(\d+) insertions?/.exec(shortstat)[1]);
    const gitRemoved = Number(/(\d+) deletions?/.exec(shortstat)[1]);
    const lane = await api.computeLaneChanges(repo, { defaultBase: async () => "main" });
    assert.equal(lane.error, undefined);
    assert.equal(lane.additions, gitAdded, `the lane's + is git's (${shortstat})`);
    assert.equal(lane.deletions, gitRemoved, `the lane's − is git's (${shortstat})`);
    assert.equal(lane.uncounted, undefined, "nothing went uncounted");
    assert.deepEqual(lane.size.code, { additions: 120_002 + 12, deletions: 797 }, "the row's number: the JSON and the code, not the fixtures or docs");
    assert.equal(lane.size.tests.additions, 90_000);
    assert.equal(lane.size.docs.additions, 15_000);
    assert.equal(
      api.laneSizeNote(lane.base, 0),
      "Lines changed on this branch since it left main, plus uncommitted changes.",
      "the box says what the number counts",
    );

    // An untracked file too big to read: listed, its lines unknown, its part an "at least".
    fs.writeFileSync(path.join(repo, "data", "dump.json"), rows(20_000, "dump"));
    fs.writeFileSync(path.join(repo, "notes.md"), "one\ntwo\n");
    assert.ok(fs.statSync(path.join(repo, "data", "dump.json")).size > api.UNTRACKED_COUNTED.kilobytes * 1024);
    const capped = await api.computeLaneChanges(repo, { defaultBase: async () => "main" });
    assert.equal(capped.additions, gitAdded + 2, "a small untracked file still counts");
    assert.deepEqual(capped.uncounted, { code: 1 }, "the big one is marked, by kind");
    assert.equal(api.uncountedIn(capped.uncounted, ["code"]), 1);
    assert.equal(api.uncountedIn(capped.uncounted, ["tests", "docs", "generated"]), 0);
    assert.match(api.laneSizeNote(capped.base, 1), /1 untracked file is not counted: over 256 KB or past the first 100\.$/);
    assert.ok(capped.files.some((file) => file.path === "data/dump.json" && file.status === "untracked"), "it still lists");
  } finally {
    fs.rmSync(big, { recursive: true, force: true });
  }

  // Past the first files read, an untracked file is uncounted too.
  const many = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-lane-size-many-")));
  process.env.GIT_CONFIG_GLOBAL = path.join(many, "gitconfig");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@example.invalid\n");
  try {
    const repo = path.join(many, "repo");
    fs.mkdirSync(repo);
    childProcess.execFileSync("git", ["init", "-q", "-b", "main", repo]);
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");
    for (let index = 0; index < api.UNTRACKED_COUNTED.files + 5; index++) fs.writeFileSync(path.join(repo, `n${String(index).padStart(3, "0")}.ts`), "x\n");
    const lane = await api.computeLaneChanges(repo, {});
    assert.equal(lane.additions, api.UNTRACKED_COUNTED.files);
    assert.deepEqual(lane.uncounted, { code: 5 });
  } finally {
    fs.rmSync(many, { recursive: true, force: true });
  }

  console.log("lane size: ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
