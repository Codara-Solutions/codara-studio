"use strict";

// A local stand-in for the installed Pi receives the real interactive PTY.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const esbuild = require("esbuild");

async function main() {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pi google ")));
  const studio = join(home, "studio");
  const root = join(studio, "integrations", "pi", "google");
  const cli = join(home, "fake-pi.cjs");
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODARA_HOME_DIR: studio, PI_CODING_AGENT_DIR: join(home, ".pi"),
    PI_OFFLINE: "1", FAKE_PI_LOGIN: cli, FAKE_VERSION: "1.10.0", GEMINI_API_KEY: "FAKE_key",
  });
  try {
    await fs.mkdir(studio);
    await fs.writeFile(cli, `
      const fs = require("node:fs");
      const path = require("node:path");
      const env = process.env;
      if (!process.stdin.isTTY || !process.stdout.isTTY || env.GEMINI_API_KEY ||
          env.PI_CODING_AGENT_DIR !== process.cwd() || process.argv.slice(2).join(" ") !== "auth login google-ai-ultra") process.exit(1);
      console.error("FAKE_secret");
      const auth = { type: "oauth", access: env.FAKE_LOGIN_VALUE || "FAKE_secret", refresh: "FAKE_refresh", dpopKey: {}, expires: 1 };
      fs.writeFileSync("auth.json", env.FAKE_BAD ? "{FAKE_secret" : JSON.stringify({ "google-ai-ultra": auth }), { mode: 0o600 });
      if (env.FAKE_WAIT) {
        fs.writeFileSync(path.join(env.HOME, "ready"), "");
        setTimeout(() => process.exit(1), 10000);
      }
    `);
    const outfile = join(home, "test.cjs");
    await esbuild.build({
      stdin: { contents: 'export * from "./pi-google"; export * from "./pi-google-profile";', resolveDir: resolve(__dirname, "../src/main") },
      outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
      alias: { "@shared": resolve(__dirname, "../src/shared") },
      plugins: [{ name: "local", setup(build) {
        build.onResolve({ filter: /^node-pty$/ }, () => ({ path: require.resolve("node-pty"), external: true }));
        build.onResolve({ filter: /^(electron|\.\/orchestration\/pi-runtime-electron)$/ },
          ({ path }) => ({ path, namespace: "mock" }));
        build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `
          export const app = {};
          export const electronAsNodeInterpreter = () => process.execPath;
          export async function resolveUserPiRuntime() {
            return { source: process.env.FAKE_SOURCE || "user", entrypoint: process.env.FAKE_PI_LOGIN, version: process.env.FAKE_VERSION };
          }` }));
      } }],
    });
    const { piGoogle, activePiGoogleDir } = require(outfile);
    const run = async (action) => {
      const result = await piGoogle(action);
      assert.doesNotMatch(JSON.stringify(result), /FAKE_|auth\.json/);
      return result;
    };
    const active = () => activePiGoogleDir(studio);
    const login = (label) => run({ kind: "login", label });
    const remove = (id) => run({ kind: "remove", id });
    assert.equal(await active(), undefined);
    assert.ok((await run(null)).error);
    assert.ok((await login("../user")).error);
    process.env.FAKE_SOURCE = "bundled";
    assert.equal((await login("Work")).available, false);
    delete process.env.FAKE_SOURCE;
    process.env.FAKE_VERSION = "1.7.0";
    assert.equal((await login("Work")).available, false);
    await assert.rejects(fs.stat(root), { code: "ENOENT" });
    process.env.FAKE_VERSION = "1.9.0";
    const first = await login("Work");
    assert.equal(first.error, undefined);
    const work = first.active;
    const dir = join(root, work);
    assert.equal(await active(), dir);
    const original = await fs.readFile(join(dir, "auth.json"), "utf8");
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
      assert.equal((await fs.stat(join(root, "profiles.json"))).mode & 0o777, 0o600);
    }
    assert.ok((await login("work")).error);
    const second = await login("Personal");
    assert.notEqual(work, second.active);
    assert.equal(await active(), join(root, second.active));
    assert.ok((await run({ kind: "use", id: "../user" })).error);
    assert.equal((await run({ kind: "use", id: work })).active, work);
    assert.equal(await active(), dir);
    assert.equal((await run({ kind: "list" })).profiles.length, 2);
    console.log("PASS installed Pi, interactive sign-in, isolated Google profiles and switching");

    process.env.FAKE_BAD = "1";
    assert.ok((await run({ kind: "reconnect", id: work })).error);
    delete process.env.FAKE_BAD;
    assert.equal(await fs.readFile(join(dir, "auth.json"), "utf8"), original);
    process.env.FAKE_WAIT = "1";
    const ready = require("node:fs").watch(home, (_, file) => {
      if (file === "ready") void run({ kind: "cancel" });
    });
    const signingIn = login("Cancelled");
    assert.ok((await run({ kind: "use", id: second.active })).error);
    const cancelled = await signingIn;
    ready.close();
    delete process.env.FAKE_WAIT;
    assert.equal(cancelled.error, undefined);
    assert.equal(cancelled.active, work);
    assert.equal((await fs.readdir(root)).length, 3);
    process.env.FAKE_LOGIN_VALUE = "FAKE_updated";
    assert.equal((await run({ kind: "reconnect", id: work })).error, undefined);
    assert.match(await fs.readFile(join(dir, "auth.json"), "utf8"), /FAKE_updated/);
    assert.doesNotMatch(await fs.readFile(join(root, "profiles.json"), "utf8"), /FAKE_/);
    await fs.rename(join(dir, "auth.json"), join(home, "expired.json"));
    assert.equal(await active(), undefined);
    assert.equal((await run({ kind: "reconnect", id: work })).error, undefined);
    assert.equal(await active(), dir);
    if (process.platform !== "win32") {
      const moved = join(home, "personal.json");
      await fs.rename(join(dir, "auth.json"), moved);
      await fs.symlink(moved, join(dir, "auth.json"));
      assert.equal(await active(), undefined);
      assert.ok((await run({ kind: "use", id: work })).error);
      assert.ok((await remove(work)).error);
      assert.match(await fs.readFile(moved, "utf8"), /FAKE_updated/);
      await fs.unlink(join(dir, "auth.json"));
      await fs.rename(moved, join(dir, "auth.json"));

      const personal = join(home, "personal-pi");
      await fs.rename(dir, personal);
      await fs.symlink(personal, dir, "dir");
      assert.ok((await remove(work)).error);
      assert.match(await fs.readFile(join(personal, "auth.json"), "utf8"), /FAKE_updated/);
      await fs.unlink(dir);
      await fs.rename(personal, dir);
    }
    await run({ kind: "use", id: null });
    assert.equal(await active(), undefined);
    await run({ kind: "use", id: work });
    const foreignId = "00000000-0000-0000-0000-000000000001";
    await fs.mkdir(join(root, foreignId));
    assert.ok((await remove(foreignId)).error);
    assert.ok((await fs.stat(join(root, foreignId))).isDirectory());
    assert.ok((await remove("../user")).error);
    assert.equal((await run({ kind: "list" })).profiles.length, 2);
    assert.equal(await active(), dir);

    process.env.FAKE_SOURCE = "bundled";
    const remaining = await remove(second.active);
    assert.equal(remaining.error, undefined);
    assert.equal(remaining.available, false);
    assert.deepEqual(remaining.profiles, [{ id: work, label: "Work" }]);
    assert.equal(remaining.active, work);
    assert.equal(await active(), dir);
    await assert.rejects(fs.stat(join(root, second.active)), { code: "ENOENT" });
    delete process.env.FAKE_SOURCE;
    const third = await login("Other");
    const unselected = await remove(third.active);
    assert.equal(unselected.error, undefined);
    assert.equal(unselected.active, undefined);
    assert.deepEqual(unselected.profiles, remaining.profiles);
    assert.equal(await active(), undefined);
    await assert.rejects(fs.stat(join(root, third.active)), { code: "ENOENT" });
    assert.ok((await remove(third.active)).error);
    console.log("PASS selected and unselected removal, unknown profiles and unsafe paths");
    await assert.rejects(fs.stat(process.env.PI_CODING_AGENT_DIR), { code: "ENOENT" });
    await fs.writeFile(join(root, "profiles.json"), '{"active":"../user", "profiles":[]}');
    assert.equal(await active(), undefined);
    assert.ok((await run({ kind: "list" })).error);
    console.log("PASS failed reconnect, cancellation, deselection and malformed state");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
