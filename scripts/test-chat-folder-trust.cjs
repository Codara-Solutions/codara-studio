// Where Chat may start an agent (src/main/chat-engine/launch-trust.ts): a folder
// nobody trusted asks, the user's answer is kept, and it covers no more than was asked.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { build } = require("esbuild");

const root = path.resolve(__dirname, "..");

async function main() {
  const lab = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-trust-")));
  const home = path.join(lab, "home");
  const at = (...parts) => path.join(home, ...parts);
  for (const dir of ["plain/below", "repo/sub", "other"]) fs.mkdirSync(at(dir), { recursive: true });
  execFileSync("git", ["init", "-q", at("repo")]);
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.CODARA_HOME_DIR = process.env.SPARK_HOME_DIR = path.join(lab, "codara");
  delete process.env.CLAUDE_CONFIG_DIR;
  const outfile = path.join(lab, "trust.cjs");
  try {
    await build({
      stdin: {
        contents: 'export * from "./src/main/chat-engine/launch-trust"; export { FolderTrustError } from "./src/main/chat-engine/driver";',
        resolveDir: root, loader: "ts",
      },
      outfile, bundle: true, platform: "node", format: "cjs", logLevel: "error", alias: { "@shared": path.join(root, "src/shared") },
      plugins: [{ name: "stubs", setup(on) {
        on.onResolve({ filter: /^electron$|\/storage$/ }, (args) => ({ path: args.path, namespace: "stub" }));
        on.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const app = {}; export const loadState = async () => ({ workspaces: [] });" }));
      } }],
    });
    const trust = require(outfile);
    const env = { HOME: home, USERPROFILE: home };
    const claude = (cwd) => trust.requireClaudeTrust(cwd, env);
    const asks = (promise) => assert.rejects(promise, (error) => error instanceof trust.FolderTrustError);

    await asks(claude(home));
    await asks(claude(at("plain")));
    await asks(trust.requireAntigravityTrust(at("plain"), env));
    await asks(trust.requireOwnFolder("omp", at("plain"), []));
    console.log("ok - an unknown folder asks, for every agent that would run its files unasked");

    await trust.trustFolder(home);
    await claude(home);
    await asks(claude(at("plain")));
    await asks(claude(at("repo")));
    console.log("ok - trusting the home folder trusts nothing below it");

    await Promise.all([trust.trustFolder(at("plain")), trust.trustFolder(at("repo", "sub")), trust.trustFolder(at("plain"))]);
    await claude(at("plain"));
    await trust.requireAntigravityTrust(at("plain"), env);
    await trust.requireOwnFolder("omp", at("plain"), []);
    await claude(at("repo"));
    await asks(claude(at("plain", "below")));
    await asks(claude(at("other")));
    const file = path.join(lab, "codara", "chat-engine", "trusted-folders.json");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 3, "answers given together are all kept, once each");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(at(".claude.json")), false, "the user's own Claude config is not written");
    console.log("ok - an answer covers its folder, or its whole repository, and is Studio's own record");

    await assert.rejects(trust.trustFolder(at("gone")), /no longer exists/);
    fs.writeFileSync(file, "{broken");
    await asks(claude(home));
    await trust.trustFolder(home);
    await claude(home);
    console.log("ok - a missing folder is refused and a broken record asks again");
  } finally {
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
