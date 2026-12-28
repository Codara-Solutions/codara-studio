"use strict";

// Which data folder `npm run dev` uses. By default a dev build gets a home of
// its own, so trying a change never touches the workspaces, settings and
// logins of the Codara Studio someone works in. See CONTRIBUTING.md.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseEnv } = require("node:util");

const REAL_DATA_FLAG = "--real-data";
const REAL_DATA_ENV = "CODARA_DEV_REAL_DATA";

function asksForRealData(env, root) {
  if (env[REAL_DATA_ENV] !== undefined) return env[REAL_DATA_ENV] === "1";
  try {
    return parseEnv(fs.readFileSync(path.join(root, ".env.local"), "utf8"))[REAL_DATA_ENV] === "1";
  } catch {
    return false;
  }
}

// A Studio terminal exports its own SPARK_HOME_DIR, so there that variable
// says where the terminal came from, not what the developer chose.
function namesAHome(env) {
  return Boolean(env.CODARA_HOME_DIR?.trim() || env.SPARK_USER_DATA_DIR?.trim() || (!env.SPARK_PANE_ID && env.SPARK_HOME_DIR?.trim()));
}

/** `env` for a Studio on `home`, without the session, accounts and wrappers of the Studio whose terminal this may be. */
function separateEnv(env, home) {
  const next = { ...env };
  if (env.SPARK_PANE_ID) {
    const ownedByPane = (dir) => /[\\/]\.cache[\\/]spark[\\/]/.test(dir) || Boolean(env.SPARK_HOME_DIR && dir.startsWith(env.SPARK_HOME_DIR + path.sep));
    for (const key of Object.keys(next)) {
      if (/^(SPARK_|CODARA_|CLAUDE|CODEX_HOME$|GROK_HOME$)/.test(key)) delete next[key];
      else if (key === "ZDOTDIR" && ownedByPane(next[key])) delete next[key];
      else if (key.toUpperCase() === "PATH") next[key] = next[key].split(path.delimiter).filter((dir) => !ownedByPane(dir)).join(path.delimiter);
    }
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"]) {
      if (env[`SPARK_PERSONAL_${key}`]) next[key] = env[`SPARK_PERSONAL_${key}`];
    }
  }
  return {
    ...next,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: path.join(home, "app"),
    // Otherwise the first start copies an older install's data in here.
    SPARK_SKIP_LEGACY_MIGRATION: "1",
  };
}

/** The environment and electron-vite arguments of a dev run, and the line that says which data it uses. */
function planDevHome({ env, args, root, userHome = os.homedir() }) {
  const rest = args.filter((arg) => arg !== REAL_DATA_FLAG);
  if (rest.length !== args.length || (!namesAHome(env) && asksForRealData(env, root))) {
    return { env: { ...env }, args: rest, message: "Using your real Codara Studio data." };
  }
  if (namesAHome(env)) return { env: { ...env }, args: rest, message: null };
  const home = path.join(userHome, ".codarastudio-dev");
  return {
    env: separateEnv(env, home),
    args: rest,
    message: `Using separate dev data in ${home}. For your real workspaces: npm run dev -- ${REAL_DATA_FLAG}`,
  };
}

module.exports = { planDevHome, separateEnv };
