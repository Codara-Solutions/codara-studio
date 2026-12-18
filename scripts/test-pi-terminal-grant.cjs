"use strict";

// A terminal-only subscription may lend Pi one access token. A stale card,
// another account, a System login or a metered API key must never stand in.
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "studio-pi-terminal-"));
const studio = path.join(home, ".codarastudio");
const codex = path.join(home, ".codex");
const grok = path.join(home, ".grok");
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, CODARA_HOME_DIR: studio, SPARK_HOME_DIR: studio,
  CODEX_HOME: codex, GROK_HOME: grok, CODARA_DISABLE_KEYCHAIN: "1",
  XAI_API_KEY: "FAKE_metered_xai", OPENAI_API_KEY: "FAKE_metered_openai",
});

const id = randomUUID();
const account = "FAKE_user";
const hash = (name) => createHash("sha256").update(name).digest("hex");
const row = (provider) => ({
  provider, id: randomUUID(), identityFingerprint: hash(account), cora: "none", cli: { kind: "managed", profileId: id },
});
const jwt = (claims) => "FAKE." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature";
const now = Math.floor(Date.now() / 1000);
const exp = now + 3600;

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
}

async function main() {
  const outfile = path.join(home, "grant.cjs");
  await esbuild.build({
    stdin: { resolveDir: root, contents: [
      'export * from "./src/main/pi-terminal-grant"',
      'export * from "./src/main/pi-session-launch"',
      'export * from "./src/main/pi-session-directories"',
      'export * from "./src/shared/pi-session-account"',
    ].join("\n") }, outfile, bundle: true,
    plugins: [{
      name: "no-application", setup(build) {
        build.onResolve({ filter: /\/pi-subscription-auth$/ }, () => ({ path: "pi", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents:
          'exports.refreshPiSubscriptionProfileCredential = async () => { throw new Error("unexpected refresh"); };' }));
      },
    }],
    platform: "node", format: "cjs", alias: { "@shared": path.join(root, "src/shared") }, external: ["electron"],
  });
  const { terminalPiGrant, piLoginArgs, piSessionAccountAvailable } = require(outfile);
  const codexRow = row("openai-codex");
  const grokRow = row("xai");
  const codexFile = path.join(studio, "codex-cli", "accounts", id, "home", "auth.json");
  const grokFile = path.join(studio, "grok-cli", "accounts", id, "auth.json");
  const codexJwt = (chatgpt_account_id, exp) => jwt({ "https://api.openai.com/auth": { chatgpt_account_id }, exp });
  const tokens = {
    account_id: account, access_token: codexJwt(account, exp), refresh_token: "FAKE_refresh", id_token: jwt({ exp }),
  };
  const chat = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens };
  const key = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";
  const slot = {
    auth_mode: "oidc", key: jwt({ sub: account, exp }), user_id: account, principal_id: account,
    expires_at: new Date(exp * 1000).toISOString(), refresh_token: "FAKE_refresh",
  };
  write(path.join(codex, "auth.json"), chat);
  write(path.join(grok, "auth.json"), { [key]: slot });
  for (const profile of [codexRow, grokRow]) {
    assert.equal(await terminalPiGrant(profile), null);
    assert.equal(await terminalPiGrant({ ...profile, cli: { kind: "system" } }), null);
    assert.equal(await terminalPiGrant({ ...profile, cli: { kind: "managed", profileId: "personal" } }), null);
  }
  assert.equal(fs.existsSync(studio), false);
  console.log("PASS missing managed accounts stay missing and never use System logins");

  write(codexFile, chat);
  write(grokFile, { [key]: slot });
  assert.deepEqual(await terminalPiGrant(codexRow), {
    type: "oauth", access: tokens.access_token, accountId: account, expires: exp * 1000, refresh: "",
  });
  assert.deepEqual(await terminalPiGrant(grokRow), {
    type: "oauth", access: slot.key, expires: exp * 1000 - 300_000, refresh: "",
  });
  for (const profile of [codexRow, grokRow]) {
    for (const change of [{ cora: "linked" }, { identityFingerprint: undefined }, { identityFingerprint: hash("FAKE_other") },
      { cli: { kind: "none" } }, { cli: { kind: "managed", profileId: randomUUID() } }, { provider: "anthropic" }]) {
      assert.equal(await terminalPiGrant({ ...profile, ...change }), null);
    }
  }
  const connection = { provider: "openai-codex", cliProfileId: id, coraHalf: "none",
    terminal: { connected: true, expired: false } };
  assert.equal(piSessionAccountAvailable(connection), true);
  assert.equal(piSessionAccountAvailable({ ...connection, builtIn: true }), false);
  assert.equal(piSessionAccountAvailable({ ...connection, provider: "anthropic" }), false);
  assert.equal(piSessionAccountAvailable({ ...connection, terminal: { connected: true, expired: true } }), false);
  const inspect = async () => ({
    snapshot: { profiles: [codexRow, grokRow], defaults: { "openai-codex": codexRow.id, xai: grokRow.id } },
    statuses: [],
  });
  const automatic = await piLoginArgs("", home, inspect);
  const pinned = await piLoginArgs(grokRow.id, home, inspect);
  try {
    const { reapPiSessionDirectories } = require(outfile);
    const root = path.join(studio, "pi-session-snapshots");
    assert.equal(path.dirname(automatic.dir), root);
    const dead = require("node:child_process").spawnSync(process.execPath, ["-e", ""]).pid;
    const stale = fs.mkdtempSync(path.join(root, `session-${dead}-`));
    write(path.join(stale, "auth.json"), {});
    const unrelated = path.join(root, "other", "auth.json");
    write(unrelated, {});
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(root).mode & 0o077, 0);
      fs.symlinkSync(codex, path.join(root, `session-${dead}-abcdef`), "dir");
      fs.symlinkSync(codex, path.join(stale, "extensions"), "dir");
    }
    await reapPiSessionDirectories(studio);
    assert.equal(fs.existsSync(stale), false);
    assert.ok(fs.existsSync(unrelated));
    assert.ok(fs.existsSync(codexFile));
    assert.deepEqual(automatic.added, ["openai-codex"]); // Existing xAI API key takes precedence.
    assert.deepEqual(pinned.added, ["xai"]);
    for (const login of [automatic, pinned]) {
      const file = fs.readFileSync(path.join(login.dir, "auth.json"), "utf8");
      assert.doesNotMatch(file, /FAKE_refresh|FAKE_metered/);
      assert.equal(JSON.parse(file)[login.added[0]].refresh, "");
    }
  } finally {
    await automatic.release();
    await pinned.release();
  }
  assert.equal(fs.readFileSync(codexFile, "utf8"), JSON.stringify(chat));
  assert.equal(fs.readFileSync(grokFile, "utf8"), JSON.stringify({ [key]: slot }));
  console.log("PASS only live access and Pi expiry are borrowed for the exact managed account");

  for (const raw of [
    { ...chat, auth_mode: "apikey" }, { ...chat, OPENAI_API_KEY: "FAKE_metered" }, "{broken",
    ...[{ account_id: "FAKE_other" }, { access_token: codexJwt("FAKE_other", exp) },
      { access_token: codexJwt(account, now - 1) }, { access_token: codexJwt(account) },
      { access_token: jwt({ exp }) }].map((change) => ({ ...chat, tokens: { ...tokens, ...change } })),
  ]) {
    write(codexFile, raw);
    assert.equal(await terminalPiGrant(codexRow), null);
  }
  for (const change of [
    { auth_mode: "api_key" }, { user_id: "FAKE_other" }, { principal_id: "FAKE_other" }, { oidc_client_id: "other" },
    { key: jwt({ sub: "FAKE_other", exp }) }, { key: jwt({ sub: account }) }, { key: "FAKE_api_key" },
    { key: jwt({ sub: account, exp: now + 60 }) }, { key: jwt({ sub: account, exp, nbf: now + 1800 }) },
  ]) {
    write(grokFile, { [key]: { ...slot, ...change } });
    assert.equal(await terminalPiGrant(grokRow), null);
  }
  write(grokFile, { "https://auth.x.ai::unrelated": slot });
  assert.equal(await terminalPiGrant(grokRow), null);
  console.log("PASS mismatched claims, stale tokens, other OAuth clients and API keys are refused");

  if (process.platform !== "win32") {
    const linked = randomUUID();
    fs.symlinkSync(grok, path.join(studio, "grok-cli", "accounts", linked), "dir");
    assert.equal(await terminalPiGrant({ ...grokRow, cli: { kind: "managed", profileId: linked } }), null);
    write(codexFile, chat);
    fs.chmodSync(codexFile, 0o644);
    assert.equal(await terminalPiGrant(codexRow), null);
    console.log("PASS linked System homes and non-private files are refused");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(home, { recursive: true, force: true }));
