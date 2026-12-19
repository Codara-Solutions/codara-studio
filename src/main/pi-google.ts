import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node-pty";
import { lock } from "proper-lockfile";
import type { PiGoogleAction, PiGoogleState } from "@shared/pi-google";
import { codaraHome } from "./codara-home";
import { processEnvWithoutElectronViteDev } from "./env-sanitize";
import { writeFileAtomic } from "./fs-atomic";
import { withAccountSelectionLock } from "./orchestration/account-selection-lock";
import { comparePiVersions } from "./orchestration/pi-runtime";
import { electronAsNodeInterpreter, resolveUserPiRuntime } from "./orchestration/pi-runtime-electron";
import { assertCodaraOwnedWrite } from "./outside-write-guard";
import { googleProfileDir, googleProfiles, piGoogleRoot, validGoogleLabel } from "./pi-google-profile";

class LoginIssue extends Error {}
let pending: { controller: AbortController; result: Promise<PiGoogleState>; login: boolean } | undefined;

// Pi requires an interactive terminal. Only Pi sees its OAuth URL and callback.
function signIn(entrypoint: string, dir: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const env = processEnvWithoutElectronViteDev();
  for (const key of Object.keys(env)) {
    if (/^(SPARK_|CODARA_|NODE_OPTIONS$|PI_CODING_AGENT_DIR$|GOOGLE_|GEMINI_)/i.test(key)) delete env[key];
  }
  const child = spawn(electronAsNodeInterpreter(), [entrypoint, "auth", "login", "google-ai-ultra"], {
    cwd: dir, env: { ...env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: dir },
  });
  child.onData(() => {});
  return new Promise((resolve) => {
    const stop = () => {
      try { child.kill(); } catch { /* Already exited. */ }
      finish(false);
    };
    const timer = setTimeout(stop, 11 * 60_000);
    function finish(ok: boolean) {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve(ok);
    }
    signal.addEventListener("abort", stop, { once: true });
    child.onExit(({ exitCode, signal }) => finish(!signal && exitCode === 0));
  });
}

async function change(action: PiGoogleAction, signal?: AbortSignal): Promise<PiGoogleState> {
  const runtime = await resolveUserPiRuntime().catch(() => undefined);
  const available = runtime?.source === "user" && comparePiVersions(runtime.version, "1.9.0") >= 0;
  const state: PiGoogleState = { profiles: [], available };
  try {
    const root = await piGoogleRoot(codaraHome());
    const saved = await googleProfiles(root);
    Object.assign(state, saved);
    if (action?.kind === "list") return { ...state, signingIn: !!pending?.login };
    if (action?.kind === "cancel") return state;
    if (action?.kind !== "login" && action?.kind !== "reconnect" && action?.kind !== "use" && action?.kind !== "remove") {
      throw new LoginIssue("Unknown Pi account action.");
    }
    assertCodaraOwnedWrite(root);
    const writeSelection = (profiles: PiGoogleState["profiles"], active?: string) =>
      writeFileAtomic(join(root, "profiles.json"), JSON.stringify({ profiles, active }), { mode: 0o600 });
    const updateSavedLogin = (id: string, replacement: string | null) => withAccountSelectionLock(root, async () => {
      // Another Studio process may have removed the profile during browser consent.
      const current = await googleProfiles(root);
      if (!current.profiles.some((p) => p.id === id)) throw new LoginIssue("Unknown Pi profile.");
      const dir = await googleProfileDir(root, id, true);
      const target = join(dir, "auth.json");
      assertCodaraOwnedWrite(dir);
      // Pi refreshes under this lock, which lives inside the profile directory.
      const release = await lock(target, { realpath: false, stale: 30_000, retries: { retries: 5, minTimeout: 100 } });
      try {
        signal?.throwIfAborted();
        if (replacement !== null) {
          await rename(replacement, target);
          return { ...current, available };
        }
        await rm(target, { force: true });
      } finally {
        await release().catch(() => undefined);
      }
      // Keep the entry retryable until all its local files have been removed.
      await rm(dir, { recursive: true, force: true });
      const profiles = current.profiles.filter((p) => p.id !== id);
      const active = current.active === id ? undefined : current.active;
      await writeSelection(profiles, active);
      return { profiles, active, available };
    });
    if (action.kind === "remove") return await updateSavedLogin(action.id, null);
    const save = (active?: string, label?: string) => withAccountSelectionLock(root, async () => {
      // Another Studio process may have added a profile during browser consent.
      const { profiles } = await googleProfiles(root);
      if (active && label) {
        requireNewLabel(profiles, label);
        profiles.push({ id: active, label });
      } else if (active) {
        if (!profiles.some((p) => p.id === active)) throw new LoginIssue("Unknown Pi profile.");
        await googleProfileDir(root, active);
      }
      signal?.throwIfAborted();
      await writeSelection(profiles, active);
      return { profiles, active, available };
    });
    if (action.kind === "use" && action.id === null) return saved.active ? await save() : state;
    if (!available || !runtime) throw new LoginIssue("Google AI Ultra requires Pi 1.9 or later.");
    if (action.kind === "login") requireNewLabel(saved.profiles, action.label);
    else if (!saved.profiles.some((p) => p.id === action.id)) throw new LoginIssue("Unknown Pi profile.");
    if (action.kind === "use") return await save(action.id ?? undefined);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const dir = join(root, id);
    await mkdir(dir, { mode: 0o700 });
    let keep = false;
    try {
      if (!signal || !await signIn(runtime.entrypoint, dir, signal)) {
        throw new LoginIssue("Pi couldn’t complete Google sign-in. Try again or use /login in Pi.");
      }
      await googleProfileDir(root, id);
      const auth = join(dir, "auth.json");
      const grant = JSON.parse(await readFile(auth, "utf8"))?.["google-ai-ultra"];
      if (grant?.type !== "oauth" || !grant.access || !grant.refresh || !grant.dpopKey || !Number.isFinite(grant.expires)) {
        throw new LoginIssue("Pi didn’t save a Google login.");
      }
      if (action.kind === "reconnect") return await updateSavedLogin(action.id, auth);
      const result = await save(id, action.label);
      keep = true;
      return result;
    } finally {
      if (!keep) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (!signal?.aborted) state.error = error instanceof LoginIssue ? error.message : "Couldn’t open Pi’s Google profiles.";
    return state;
  }
}

function requireNewLabel(profiles: PiGoogleState["profiles"], label: string) {
  if (!validGoogleLabel(label) || label !== label.trim()) {
    throw new LoginIssue("Enter a name of up to 64 characters, starting with a letter or number.");
  }
  if (profiles.some((p) => p.label.toLowerCase() === label.toLowerCase())) {
    throw new LoginIssue("That name is in use. Choose another or reconnect the saved profile.");
  }
}

export async function piGoogle(action: PiGoogleAction): Promise<PiGoogleState> {
  if (action?.kind === "list") return change(action);
  if (pending) {
    if (action?.kind !== "cancel") return { ...await change({ kind: "list" }), error: "Another Pi account change is in progress." };
    if (pending.login) pending.controller.abort();
    return pending.result;
  }
  const controller = new AbortController();
  const result = change(action, controller.signal).finally(() => { pending = undefined; });
  pending = { controller, result, login: action?.kind === "login" || action?.kind === "reconnect" };
  return result;
}
