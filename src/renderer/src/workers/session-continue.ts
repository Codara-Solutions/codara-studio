// Continue in another agent: the command a new tab types to start that agent
// on a handoff note main wrote (src/main/session-search/handoff-note.ts).
// Pure, so scripts/test-session-handoff.cjs can check it without a renderer.
//
// The first prompt is a fixed sentence naming the note's path, passed as the
// CLI's own initial-prompt argument after `--`, the way each agent already
// takes one: `claude [prompt]`, `codex [PROMPT]`, `grok [PROMPT]...`,
// `pi [messages...]`. The note's text never reaches the command line. Claude,
// Codex and Grok lines are parsed by main (manual-agent-startup.ts), which
// quotes every argument again for the pane's own shell; Pi's is typed into
// the shell as written, so the prompt carries no character any shell would
// read inside single quotes.

import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { isSessionHandoffTarget, type SessionHandoffTarget } from "@shared/session-handoff";
import type { TerminalAgentSession } from "../tabs/types";
import { buildClaudeLaunch, buildGrokLaunch, CODEX_LAUNCH_COMMAND, PI_LAUNCH_COMMAND } from "./launch-commands";

const MAX_HANDOFF_PROMPT = 1_024;

/** The sentence the new agent starts with; null when the path cannot be one quoted word in every shell. */
export function handoffPrompt(notePath: string, from: SessionHandoffTarget): string | null {
  if (!/\.md$/.test(notePath) || /[\u0000-\u001f\u007f-\u009f'‘’‚‛]/.test(notePath)) {
    return null;
  }
  const prompt = `Read the handoff note ${notePath}. It is the conversation so far with ${SESSION_SEARCH_AGENT_LABEL[from]}, from the session the user chose to continue here. Then say in a few lines where it stopped and wait for the next message from the user.`;
  // Main parses no longer prompt (manual-agent-startup.ts), and an unparsed line is typed as written.
  return prompt.length <= MAX_HANDOFF_PROMPT ? prompt : null;
}

/**
 * Why the new tab's shell cannot run the launch, or null. A WSL shell cannot
 * open the note's Windows path, and Pi's line, typed as written, needs a
 * shell that reads single quotes as quotes, which Command Prompt does not.
 */
export function continueShellRefusal(target: SessionHandoffTarget, family: string | null | undefined): string | null {
  if (family === "wsl") return "Continue in another agent needs a terminal shell other than WSL.";
  if (target === "pi" && family === "cmd") return "Continue in Pi needs PowerShell or bash as the terminal shell, not Command Prompt.";
  return null;
}

export function sessionContinueLaunch(
  request: { runtime: string; cwd: string; notePath: string; from: SessionHandoffTarget },
  capturedAt: string,
): { command: string; pointer: TerminalAgentSession | null } | null {
  if (!isSessionHandoffTarget(request.runtime) || request.runtime === request.from) return null;
  const prompt = handoffPrompt(request.notePath, request.from);
  if (!prompt) return null;
  const argument = `-- '${prompt}'`;
  const pointer = (runtime: SessionHandoffTarget, sessionId: string): TerminalAgentSession => ({
    runtime,
    sessionId,
    cwd: request.cwd,
    capturedAt,
    active: false,
  });
  if (request.runtime === "claude" || request.runtime === "grok") {
    // A fresh launch with the id Codara mints, as the + menu starts them.
    const launch = request.runtime === "claude" ? buildClaudeLaunch() : buildGrokLaunch();
    return { command: `${launch.command} ${argument}`, pointer: pointer(request.runtime, launch.sessionId) };
  }
  // Codex and Pi mint their own ids, found the way a fresh launch's are.
  const binary = request.runtime === "codex" ? CODEX_LAUNCH_COMMAND : PI_LAUNCH_COMMAND;
  return { command: `${binary} ${argument}`, pointer: null };
}

/** The row menu's words for each target, in order. */
export function continueMenuLabel(target: SessionHandoffTarget): string {
  return `Continue in ${SESSION_SEARCH_AGENT_LABEL[target]}`;
}
