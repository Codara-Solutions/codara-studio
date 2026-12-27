import type { FindTranscript } from "./studio-events";

/** Claude's hook names its file, so only the agents without one are looked up. */
export const findChatTranscript: FindTranscript = async (runtime, sessionId, cwd) => {
  switch (runtime) {
    case "codex": {
      const { locateCodexRollout } = await import("../orchestration/codex-sessions");
      return (await locateCodexRollout({ sessionId }))?.path ?? null;
    }
    case "pi": return (await import("../pi-session-tracker")).findPiSessionFile(cwd, sessionId);
    case "omp": return (await import("../omp-session-tracker")).findOmpSessionFile(cwd, sessionId);
    default: return null;
  }
};
