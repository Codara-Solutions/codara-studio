import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";
import { codaraPiAccountRootDir, inspectPiProfileStatus } from "./orchestration/pi-account-auth-store";
import { PiAccountProfileRegistry } from "./orchestration/pi-account-profiles";
import { piPackageRootsForBinary, resolveInstalledPiRuntime } from "./orchestration/pi-runtime";
import { promisify } from "node:util";
import { activePiGoogleDir } from "./pi-google-profile";
import { codaraHomeDir } from "./orchestration/codara-managed-cli-roots";
import { currentPiGrant, preparePiLogin, readObject } from "./pi-login-snapshot";

// The app's full inspection can also reconcile deletions and expired grants.
// The shell may only read the selected accounts, never repair or renew them.
async function activeProfiles(only?: string) {
  const root = codaraPiAccountRootDir();
  const snapshot = await new PiAccountProfileRegistry(root).snapshot();
  snapshot.profiles = snapshot.profiles.filter((profile) =>
    (!only || profile.provider === only) &&
    profile.id === snapshot.defaults[profile.provider] && profile.identityFingerprint);
  const statuses = await Promise.all(snapshot.profiles.filter((profile) => profile.cora !== "none")
    .map((profile) => inspectPiProfileStatus(root, profile)));
  return { snapshot, statuses };
}

async function googleGrant() {
  const dir = await activePiGoogleDir(codaraHomeDir());
  if (!dir) return null;
  const read = async () => {
    const value = (await readObject(join(dir, "auth.json")))?.["google-ai-ultra"];
    if (!value || typeof value !== "object" || !("type" in value) || value.type !== "oauth" ||
        !("access" in value) || typeof value.access !== "string" || !value.access ||
        !("expires" in value) || typeof value.expires !== "number" || !("dpopKey" in value) || !value.dpopKey) return null;
    return { type: "oauth", access: value.access, expires: value.expires, refresh: "" };
  };
  let grant = await read();
  if (grant && grant.expires <= Date.now() + 300_000) {
    // Only the installed Pi knows its Google client and proof key. Let it
    // refresh under its own credential lock, keeping those out of the pane.
    const entry = process.argv[1];
    if (!entry || !isAbsolute(entry)) return null;
    await promisify(execFile)(process.execPath, [entry, "auth", "check", "--provider", "google-ai-ultra"], {
      cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir }, timeout: 20_000, windowsHide: true,
    });
    if (await activePiGoogleDir(codaraHomeDir()) !== dir) return null;
    grant = await read();
  }
  return grant && grant.expires > Date.now() ? grant : null;
}

// Loaded by the bundled Pi extension. Keep account reads in one place
// so Studio launches and interactive shell launches enforce the same checks.
export async function activePiGrant(provider: string) {
  if (provider === "google-ai-ultra") return googleGrant();
  return currentPiGrant(provider, await activeProfiles(provider));
}

async function automaticLogin(binary: string) {
  const env = process.env;
  const home = env.SPARK_HOME_DIR;
  if (!home || !isAbsolute(home) || (env.CODARA_HOME_DIR && env.CODARA_HOME_DIR !== home) ||
      env.PI_CODING_AGENT_DIR || env.SPARK_PI_ISOLATED || env.CODARA_PI_PROJECT_POLICY ||
      env.OPENAI_BASE_URL || env.XAI_BASE_URL || env.OPENAI_API_KEY || env.XAI_API_KEY ||
      !process.stdin.isTTY || !process.stdout.isTTY) return null;
  if ((await readObject(join(home, "spark-preferences.json")))?.piSessionProfileId) return null;

  // A local executable with the same name must not receive a Studio grant.
  const installed = await resolveInstalledPiRuntime(await piPackageRootsForBinary(binary));
  if (await realpath(installed.entrypoint) !== await realpath(binary)) return null;
  return preparePiLogin("", process.cwd(), activeProfiles, { follow: true });
}

async function run() {
  // Keep the Pi binary out of this process's argv. Session tracking must
  // see just the real Pi process creating a transcript in this directory.
  const binary = process.env.SPARK_PI_BINARY;
  delete process.env.SPARK_PI_BINARY;
  const [mode, ...extension] = process.argv.slice(2);
  if (!binary || !isAbsolute(binary) || extension.length !== 2 || extension[0] !== "--extension") return 1;
  let child: ChildProcess | undefined;
  let interrupted = 0;
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      interrupted = 128 + constants.signals[signal];
      child?.kill(signal);
    });
  }
  const login = await automaticLogin(binary).catch(() => null);
  try {
    if (interrupted) return interrupted;
    const env = { ...process.env };
    if (login) {
      env.PI_CODING_AGENT_DIR = login.dir;
      env.SPARK_PI_FOLLOW_PROVIDERS = login.added.join(",");
    }
    const args = [...(login?.args ?? []), ...extension];
    if (mode === "node") args.unshift(binary);
    child = spawn(mode === "node" ? process.execPath : binary, args, { env, stdio: "inherit" });
    await once(child, "exit");
    return child.exitCode ?? (child.signalCode ? 128 + constants.signals[child.signalCode] : 1);
  } finally {
    await login?.release();
  }
}

if (require.main === module) run().then((code) => { process.exitCode = code; }, () => {
  console.error("Could not start Pi.");
  process.exitCode = 1;
});
