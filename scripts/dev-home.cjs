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
const PANE_KEY = /^SPARK_(?:(?:PANE|HOOK|AGENT|PERSONAL|PI)_.*|FOLLOW_ACTIVE_ACCOUNT|NO_SHELL_INTEGRATION)$/;

const inside = (dir, parent) => dir === parent || dir.startsWith(parent + path.sep);

/** The home of the Studio whose terminal this is, or null. SPARK_AGENT_ARGS_DIR is `<home>/integrations` and nobody types it, unlike SPARK_HOME_DIR. */
function terminalHome(env) {
  if (!env.SPARK_PANE_ID) return null;
  return env.SPARK_AGENT_ARGS_DIR ? path.dirname(env.SPARK_AGENT_ARGS_DIR) : env.SPARK_HOME_DIR?.trim() || null;
}

/** The home variables the developer set. A Studio terminal passes on its own Studio's: those are not a choice. */
function namedHomes(env) {
  const paneHome = terminalHome(env);
  const named = {};
  for (const key of HOME_KEYS) {
    const value = env[key]?.trim();
    if (value && !(paneHome && inside(value, paneHome))) named[key] = value;
  }
  return named;
}

/** `env` without the home, accounts and wrappers of the Studio whose terminal this may be. */
function withoutStudio(env) {
  const next = { ...env };
  for (const key of [...HOME_KEYS, "SPARK_SKIP_LEGACY_MIGRATION"]) delete next[key];
  if (!env.SPARK_PANE_ID) return next;
  const paneHome = terminalHome(env);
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
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  for (at = fs.realpathSync(at); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return true;
    if (path.dirname(at) === at) return false;
  }
}

/** The environment and electron-vite arguments of a dev run, and the line that says which data it uses. Throws when it has no safe place for them. */
function planDevHome({ env, args, root, userHome = os.homedir() }) {
  const rest = args.filter((arg) => arg !== REAL_DATA_FLAG);
  const devHome = path.join(userHome, ".codarastudio-dev");
  const named = namedHomes(env);
  const namedHome = named.CODARA_HOME_DIR ?? named.SPARK_HOME_DIR ?? named.SPARK_USER_DATA_DIR;

  const namesRealHome = namedHome !== undefined && path.resolve(namedHome) === path.join(userHome, ".codarastudio");
  if (rest.length !== args.length || asksForRealData(env, root) || namesRealHome) {
    // From a terminal of the dev Studio, whose home is not the real one.
    const fromDev = terminalHome(env) === devHome;
    return {
      env: fromDev ? { ...withoutStudio(env), ...named } : { ...env },
      args: rest,
      message: namedHome ? `Using your data in ${namedHome}, which your environment names.` : "Using your real Codara Studio data.",
    };
  }

  const home = namedHome ?? devHome;
  // Without a profile of its own, Studio shares the installed app's logins and
  // single-instance lock.
  const profile = named.SPARK_USER_DATA_DIR ?? path.join(home, "app");
  // The lock belongs to the profile, not the home: with a new profile on data an
  // installed app uses through its default one, both would write it at once.
  if (namedHome && !named.SPARK_USER_DATA_DIR && fs.existsSync(path.join(home, "spark-state.json")) && !fs.existsSync(profile)) {
    throw new Error(`${home} already holds a Studio's data. To use it: npm run dev -- ${REAL_DATA_FLAG}. Otherwise set CODARA_HOME_DIR to another folder.`);
  }
  // Studio refuses a profile inside a repository and would fall back to the
  // installed app's (src/main/private-user-data.ts).
  if (isInsideGitRepository(profile)) {
    throw new Error(
      `${profile} is inside a Git repository, so Studio will not keep dev logins there. ` +
        `Set CODARA_HOME_DIR to a folder outside it, or use your real data: npm run dev -- ${REAL_DATA_FLAG}`,
    );
  }
  const homeEnv = { CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_USER_DATA_DIR: profile };
  if (namedHome) {
    const skip = env.SPARK_SKIP_LEGACY_MIGRATION;
    return { env: { ...withoutStudio(env), ...homeEnv, ...(skip ? { SPARK_SKIP_LEGACY_MIGRATION: skip } : {}) }, args: rest, message: `Using the data folder your environment names: ${home}` };
  }
  return {
    // Without the last one the first start copies an older install's data in here.
    env: { ...withoutStudio(env), ...homeEnv, SPARK_SKIP_LEGACY_MIGRATION: "1" },
    args: rest,
    message: `Using separate dev data in ${home}. For your real workspaces: npm run dev -- ${REAL_DATA_FLAG}`,
  };
}

module.exports = { planDevHome };
