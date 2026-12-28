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

const HOME_KEYS = ["CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR"];
const CLI_HOME_KEYS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"];
// What a Studio terminal adds to its environment (pty-manager.ts). Anything
// else was typed or exported by the developer, and stays.
const PANE_KEY = /^SPARK_(?:(?:PANE|HOOK|AGENT|PERSONAL|PI)_.*|FOLLOW_ACTIVE_ACCOUNT)$/;

const inside = (dir, parent) => dir === parent || dir.startsWith(parent + path.sep);

/** The home the developer named, or null. A Studio terminal passes on its own Studio's home: that is not a choice. */
function namedHome(env) {
  const paneHome = env.SPARK_PANE_ID ? env.SPARK_HOME_DIR?.trim() : null;
  for (const key of HOME_KEYS) {
    const value = env[key]?.trim();
    if (value && !(paneHome && inside(value, paneHome))) return value;
  }
  return null;
}

/** `env` without the home, accounts and wrappers of the Studio whose terminal this may be. */
function withoutStudio(env) {
  const next = { ...env };
  for (const key of [...HOME_KEYS, "SPARK_SKIP_LEGACY_MIGRATION"]) delete next[key];
  if (!env.SPARK_PANE_ID) return next;
  const paneHome = env.SPARK_HOME_DIR?.trim();
  const ownedByPane = (dir) => /[\\/]\.cache[\\/]spark[\\/]/.test(dir) || Boolean(paneHome && inside(dir, paneHome));
  for (const key of Object.keys(next)) {
    if (PANE_KEY.test(key)) delete next[key];
    else if (key.toUpperCase() === "PATH") next[key] = next[key].split(path.delimiter).filter((dir) => !ownedByPane(dir)).join(path.delimiter);
  }
  for (const key of CLI_HOME_KEYS) {
    if (!next[key] || !ownedByPane(next[key])) continue;
    delete next[key];
    if (env[`SPARK_PERSONAL_${key}`]) next[key] = env[`SPARK_PERSONAL_${key}`];
  }
  return next;
}

function isInsideGitRepository(dir) {
  for (let at = fs.realpathSync(dir); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return true;
    if (path.dirname(at) === at) return false;
  }
}

/** The environment and electron-vite arguments of a dev run, and the line that says which data it uses. Throws when it has no safe place for them. */
function planDevHome({ env, args, root, userHome = os.homedir() }) {
  const rest = args.filter((arg) => arg !== REAL_DATA_FLAG);
  const named = namedHome(env);
  if (named) return { env: { ...env }, args: rest, message: `Using the data folder your environment names: ${named}` };

  const home = path.join(userHome, ".codarastudio-dev");
  if (rest.length !== args.length || asksForRealData(env, root)) {
    // From a terminal of the dev Studio, whose home is not the real one.
    const fromDev = Boolean(env.SPARK_PANE_ID) && env.SPARK_HOME_DIR?.trim() === home;
    return { env: fromDev ? withoutStudio(env) : { ...env }, args: rest, message: "Using your real Codara Studio data." };
  }
  // Studio refuses a browser profile inside a repository and would fall back
  // to the installed app's (src/main/private-user-data.ts).
  if (isInsideGitRepository(userHome)) {
    throw new Error(
      `${userHome} is inside a Git repository, so Studio will not keep dev logins in ${home}. ` +
        `Set ${HOME_KEYS.join(", ")} to a folder outside it, or use your real data: npm run dev -- ${REAL_DATA_FLAG}`,
    );
  }
  return {
    env: {
      ...withoutStudio(env),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: path.join(home, "app"),
      // Otherwise the first start copies an older install's data in here.
      SPARK_SKIP_LEGACY_MIGRATION: "1",
    },
    args: rest,
    message: `Using separate dev data in ${home}. For your real workspaces: npm run dev -- ${REAL_DATA_FLAG}`,
  };
}

module.exports = { planDevHome };
