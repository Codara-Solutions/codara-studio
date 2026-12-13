import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";
import { codaraPiAccountRootDir, inspectPiProfileStatus } from "./orchestration/pi-account-auth-store";
import { PiAccountProfileRegistry } from "./orchestration/pi-account-profiles";
import { piPackageRootsForBinary, resolveInstalledPiRuntime } from "./orchestration/pi-runtime";
import { preparePiLogin, readObject } from "./pi-login-snapshot";

// The app's full inspection can also reconcile deletions and expired grants.
// The shell may only read the selected accounts, never repair or renew them.
async function activeProfiles() {
  const root = codaraPiAccountRootDir();
  const snapshot = await new PiAccountProfileRegistry(root).snapshot();
  snapshot.profiles = snapshot.profiles.filter((profile) =>
    (profile.provider === "openai-codex" || profile.provider === "xai") &&
    profile.id === snapshot.defaults[profile.provider] && profile.identityFingerprint);
  const statuses = await Promise.all(snapshot.profiles.filter((profile) => profile.cora !== "none")
    .map((profile) => inspectPiProfileStatus(root, profile)));
  return { snapshot, statuses };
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
  return preparePiLogin("", process.cwd(), activeProfiles);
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
    if (login) env.PI_CODING_AGENT_DIR = login.dir;
    const args = [...(login?.args ?? []), ...extension];
    if (mode === "node") args.unshift(binary);
    child = spawn(mode === "node" ? process.execPath : binary, args, { env, stdio: "inherit" });
    await once(child, "exit");
    return child.exitCode ?? (child.signalCode ? 128 + constants.signals[child.signalCode] : 1);
  } finally {
    await login?.release();
  }
}

run().then((code) => { process.exitCode = code; }, () => {
  console.error("Could not start Pi.");
  process.exitCode = 1;
});
