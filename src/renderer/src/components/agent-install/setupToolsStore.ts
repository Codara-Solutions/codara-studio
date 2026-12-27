// One view of main's setup service (src/main/onboarding.ts), shared by the
// guide, Settings and New session, so an install started in one of them
// shows its progress in the others.

import { useEffect, useSyncExternalStore } from "react";
import { isOnboardingServiceUnavailable, type SetupInstallStatus, type SetupSnapshot, type SetupToolId } from "@shared/onboarding";
import { checkAgentCliUpdates } from "../agent-cli-updates/agentCliUpdatesStore";

/** Sent when a tool turned up, for lists that only read again when the window gets focus. */
export const AGENT_TOOLS_CHANGED = "spark:agent-tools-changed";
const POLL_MS = 800;

export interface SetupToolsState {
  snapshot: SetupSnapshot | null;
  checking: boolean;
  error: string | null;
  /** The running app predates this window's setup service. */
  unavailable: boolean;
}

let state: SetupToolsState = { snapshot: null, checking: false, error: null, unavailable: false };
let checking: { rebuildPath: boolean; result: Promise<void> } | null = null;
let poll: number | undefined;
const listeners = new Set<() => void>();

function update(next: Partial<SetupToolsState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function fail(error: unknown): void {
  if (isOnboardingServiceUnavailable(error)) update({ unavailable: true });
  else update({ error: error instanceof Error ? error.message : String(error) });
}

function setInstall(install: SetupInstallStatus | null): void {
  if (state.snapshot) update({ snapshot: { ...state.snapshot, install } });
}

function settle(): void {
  window.clearInterval(poll);
  poll = undefined;
  // A check that began before the install finished would miss it.
  update({ checking: true });
  void (checking?.result ?? Promise.resolve()).then(() => checkSetupTools());
}

function watch(): void {
  if (poll !== undefined) return;
  let pending = false;
  poll = window.setInterval(() => {
    if (pending) return;
    pending = true;
    void window.spark.onboarding.installStatus().then((install) => {
      if (poll === undefined) return;
      setInstall(install);
      if (install?.state !== "running") settle();
    }).catch(fail).finally(() => { pending = false; });
  }, POLL_MS);
}

/**
 * `rebuildPath` starts the login shell to read PATH again. Without it the
 * check is a quiet one: it leaves `checking` alone, so Recheck stays usable.
 */
export function checkSetupTools(rebuildPath = true): Promise<void> {
  if (checking) {
    if (checking.rebuildPath || !rebuildPath) return checking.result;
    update({ checking: true });
    return checking.result.then(() => checkSetupTools());
  }
  const result = (async () => {
    if (!window.spark.onboarding) return update({ unavailable: true });
    update(rebuildPath ? { checking: true, error: null } : { error: null });
    try {
      const snapshot = await window.spark.onboarding.check(rebuildPath);
      const before = state.snapshot?.tools;
      update({ snapshot });
      if (before && snapshot.tools.some((tool) => tool.installed && before.some((old) => old.id === tool.id && !old.installed))) {
        void checkAgentCliUpdates().catch(() => undefined);
        window.dispatchEvent(new Event(AGENT_TOOLS_CHANGED));
      }
      if (snapshot.install?.state === "running") watch();
    } catch (error) {
      fail(error);
    }
  })().finally(() => {
    checking = null;
    if (rebuildPath) update({ checking: false });
  });
  checking = { rebuildPath, result };
  return result;
}

export async function installSetupTool(tool: SetupToolId): Promise<void> {
  setInstall({ tool, state: "running", message: "Starting the installer…", output: "" });
  update({ error: null });
  watch();
  try {
    const install = await window.spark.onboarding.install(tool);
    setInstall(install);
    if (poll !== undefined) settle();
  } catch (error) {
    fail(error);
    // Another window's installer may be the one that is running.
    window.clearInterval(poll);
    poll = undefined;
    void checkSetupTools();
  }
}

export function useSetupTools(): SetupToolsState {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => state,
  );
  useEffect(() => {
    void checkSetupTools();
    // Coming back from a terminal where the tool was installed by hand. Every
    // return to the window gets here, so none starts a login shell.
    const check = () => void checkSetupTools(false);
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, []);
  return current;
}
