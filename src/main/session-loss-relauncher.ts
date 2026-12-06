import { NO_RELAUNCH_EXIT_CODE, relauncherDeps, runRelauncher, type RelauncherConfig } from "./session-loss-relaunch";

/**
 * The session-loss helper (session-loss-relaunch.ts), started detached by
 * Studio's quit handler, or by scripts/dev.cjs in "decide" mode. Built as a
 * self-contained script (electron.vite.config.ts) and run as plain Node, so
 * it must not import electron. Exit code 0: relaunched (or, in "decide"
 * mode, go ahead); NO_RELAUNCH_EXIT_CODE otherwise.
 */
async function main(): Promise<number> {
  let config: RelauncherConfig;
  try {
    config = JSON.parse(process.argv[2] ?? "") as RelauncherConfig;
  } catch {
    return NO_RELAUNCH_EXIT_CODE;
  }
  const echo = config.mode === "decide" ? (line: string) => process.stderr.write(`[dev] ${line}\n`) : undefined;
  const deps = relauncherDeps(config, echo);
  const result = await runRelauncher(config, deps);
  deps.log(result.why);
  return result.relaunched ? 0 : NO_RELAUNCH_EXIT_CODE;
}

void main().then(
  (code) => process.exit(code),
  () => process.exit(NO_RELAUNCH_EXIT_CODE),
);
