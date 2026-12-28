#!/usr/bin/env node
"use strict";

// `npm run dev` keeps a dev build away from real data unless asked.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { planDevHome } = require("./dev-home.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "dev-home-"));
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
const userHome = path.join(root, "user");
const real = path.join(userHome, ".codarastudio");
const dev = path.join(userHome, ".codarastudio-dev");
fs.mkdirSync(userHome);
const plan = (env, args = []) => planDevHome({ env, args, root, userHome });

const plain = plan({ PATH: "/usr/bin", SPARK_TERMINAL_NOTIFY_LOG: "0" }, ["--watch"]);
assert.equal(plain.env.CODARA_HOME_DIR, dev);
assert.equal(plain.env.SPARK_HOME_DIR, dev);
assert.equal(plain.env.SPARK_USER_DATA_DIR, path.join(dev, "app"));
assert.equal(plain.env.SPARK_TERMINAL_NOTIFY_LOG, "0");
assert.deepEqual(plain.args, ["--watch"]);

// Typed in a terminal of the Studio someone works in: nothing of it leaks.
const pane = {
  SPARK_PANE_ID: "p1",
  SPARK_HOME_DIR: real,
  SPARK_AGENT_ARGS_DIR: path.join(real, "integrations"),
  SPARK_NO_SHELL_INTEGRATION: "1",
  SPARK_PANE_TOKEN: "FAKE_token",
  CLAUDE_CONFIG_DIR: path.join(real, "claude-cli", "live", "home"),
  SPARK_PERSONAL_CLAUDE_CONFIG_DIR: "/custom/claude",
  CODEX_HOME: path.join(real, "codex-cli", "a"),
  ZDOTDIR: "/z",
  PATH: [path.join(real, "bin"), "/usr/bin"].join(path.delimiter),
};
const fromPane = plan(pane).env;
assert.equal(fromPane.SPARK_HOME_DIR, dev);
assert.equal(fromPane.CLAUDE_CONFIG_DIR, "/custom/claude");
assert.equal(fromPane.CODEX_HOME, undefined);
assert.equal(fromPane.PATH, "/usr/bin");
assert.ok(!JSON.stringify(fromPane).includes(real + path.sep));
assert.equal(fromPane.SPARK_PANE_TOKEN, undefined);
assert.equal(fromPane.SPARK_NO_SHELL_INTEGRATION, undefined);
assert.equal(fromPane.ZDOTDIR, "/z");
// What the developer typed there stays.
const typed = plan({ ...pane, SPARK_CODEX_NOTIFY: "0", CLAUDE_CONFIG_DIR: "/mine" }).env;
assert.equal(typed.SPARK_CODEX_NOTIFY, "0");
assert.equal(typed.CLAUDE_CONFIG_DIR, "/mine");

// Real data on request: the flag (not passed on), the variable, .env.local.
const flagged = plan(pane, ["--real-data", "--watch"]);
assert.deepEqual(flagged.env, pane);
assert.deepEqual(flagged.args, ["--watch"]);
assert.equal(plan({ CODARA_DEV_REAL_DATA: "1" }).env.CODARA_HOME_DIR, undefined);
fs.writeFileSync(path.join(root, ".env.local"), "CODARA_DEV_REAL_DATA=1\n");
assert.equal(plan({}).env.CODARA_HOME_DIR, undefined);
assert.equal(plan({ CODARA_DEV_REAL_DATA: "0" }).env.CODARA_HOME_DIR, dev);
fs.rmSync(path.join(root, ".env.local"));

// A terminal of the dev Studio passes the dev home on: still the default
// there, and still possible to leave.
const devPane = { ...plain.env, SPARK_PANE_ID: "p2", SPARK_AGENT_ARGS_DIR: path.join(dev, "integrations"), CLAUDE_CONFIG_DIR: path.join(dev, "claude-cli", "live", "home") };
assert.equal(plan(devPane).env.CODARA_HOME_DIR, dev);
const left = plan(devPane, ["--real-data"]).env;
assert.ok(!JSON.stringify(left).includes(dev));
const named = plan({ ...devPane, CODARA_HOME_DIR: real }).env;
assert.equal(named.CODARA_HOME_DIR, real);
assert.ok(!JSON.stringify(named).includes(dev));

// A home the developer names is used, with a browser profile of its own, also
// from a Studio terminal. A real-data run leaves the environment as it is.
const mine = path.join(root, "mine");
const homes = (env) => ["CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR"].map((key) => env[key]);
for (const base of [{}, pane]) {
  for (const key of ["CODARA_HOME_DIR", "SPARK_HOME_DIR"]) {
    assert.deepEqual(homes(plan({ ...base, [key]: mine }).env), [mine, mine, path.join(mine, "app")]);
  }
  assert.deepEqual(homes(plan({ ...base, SPARK_USER_DATA_DIR: mine }).env), [mine, mine, mine]);
  const all = { ...base, CODARA_HOME_DIR: mine, SPARK_HOME_DIR: mine, SPARK_USER_DATA_DIR: path.join(mine, "p") };
  assert.deepEqual(homes(plan(all).env), homes(all));
}
const namedInPane = plan({ ...pane, CODARA_HOME_DIR: mine, SPARK_SKIP_LEGACY_MIGRATION: "1" }).env;
assert.ok(!JSON.stringify(namedInPane).includes(real + path.sep));
assert.equal(namedInPane.SPARK_SKIP_LEGACY_MIGRATION, "1");
// The real folder keeps the profile, and with it the lock, of the installed app.
assert.deepEqual(plan({ CODARA_HOME_DIR: real }).env, { CODARA_HOME_DIR: real });
fs.mkdirSync(mine);
fs.writeFileSync(path.join(mine, "spark-state.json"), "{}");
assert.throws(() => plan({ CODARA_HOME_DIR: mine }), /already holds/);
fs.mkdirSync(path.join(mine, "app"));
assert.equal(plan({ CODARA_HOME_DIR: mine }).env.SPARK_USER_DATA_DIR, path.join(mine, "app"));
assert.deepEqual(plan({ CODARA_HOME_DIR: mine }, ["--real-data"]).env, { CODARA_HOME_DIR: mine });

// Studio would drop a profile inside a repository and use the installed one.
fs.mkdirSync(path.join(userHome, ".git"));
assert.throws(() => plan({}), /Git repository/);
assert.throws(() => plan({ SPARK_USER_DATA_DIR: path.join(userHome, "x") }), /Git repository/);
assert.equal(plan({ ...pane, CODARA_HOME_DIR: mine }).env.CODARA_HOME_DIR, mine);
assert.equal(plan({}, ["--real-data"]).env.CODARA_HOME_DIR, undefined);

console.log("PASS npm run dev uses its own data folder unless asked for the real one");
