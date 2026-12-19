import type { RuntimeState } from "./types";

// Agent-CLI detection tables shared by the renderer (useTerminalSession's
// live state poller / chip detection) and the main process (the terminal
// agent notifier's stream watcher). One source of truth: a pattern tuned
// for one side automatically benefits the other, and the two sides can
// never drift apart on what "Claude is working" looks like.
//
// Everything in this module is pure data + pure string functions — no DOM,
// no Electron, no Node imports — so it is safe to import from any process.

// Internal-only union of every agent CLI we can detect from terminal output.
// Codara's public surface (App.tsx, TerminalStack.tsx, run-store, etc.) only
// models the runtimes a pane can launch (Claude Code, Codex, Grok, Pi,
// Antigravity);
// anything outside that set is coerced to `null` at the onAgentState boundary
// so the UI accent / tab-type machinery doesn't need to grow new cases for
// each new banner we recognise. Detection is still useful even when coerced:
// the running=true edge fires, which is enough to keep the activity indicator
// in sync.
export type AgentRuntime =
  | "claude"
  | "codex"
  | "aider"
  | "droid"
  | "amp"
  | "opencode"
  | "grok"
  | "hermes"
  | "pi"
  | "omp"
  | "antigravity"
  | "kimi"
  | "kiro"
  | "copilot"
  | "cline";

// Public runtime tag emitted through onAgentState. Mirrors the runtimes the
// rest of the app already knows how to render. The boundary in
// useTerminalSession coerces every other AgentRuntime down to `null`. Pi and
// Antigravity are public for terminal tracking only: each is the user's own
// CLI (`pi`, `agy`) with the user's own sign-in, not one of the account
// families in agent-families.ts.
export type PublicAgentRuntime = "claude" | "codex" | "grok" | "pi" | "omp" | "antigravity";

export const KNOWN_PUBLIC_RUNTIMES: ReadonlySet<AgentRuntime> = new Set([
  "claude",
  "codex",
  "grok",
  "pi",
  "omp",
  "antigravity",
]);

export function coercePublicRuntime(runtime: AgentRuntime): PublicAgentRuntime | null {
  return KNOWN_PUBLIC_RUNTIMES.has(runtime) ? (runtime as PublicAgentRuntime) : null;
}

/**
 * The public runtime screen text alone may arm a pane as. Antigravity is
 * left out: any shell can print agy's greeting (a git log, a grep in this
 * repository), and an armed pane raises alerts and saves a pointer that
 * starts `agy --continue` after a restart. Only the typed `agy` command or
 * a running agy process makes a pane an Antigravity one.
 */
export function screenPublicRuntime(runtime: AgentRuntime | null): PublicAgentRuntime | null {
  const known = runtime ? coercePublicRuntime(runtime) : null;
  return known === "antigravity" ? null : known;
}

// Pi's startup header line followed by its key-hint line. Through 0.87 the
// header reads `pi v0.85.1`; from 0.99 it is a two-row block logo with the
// version beside its top row and the hint beside its bottom row
// (`▀▀█  v1.5.0` then `█▀ █ escape interrupt · …`, live pi 1.5.0 capture). In
// both, only the interrupt hint right after the version makes it a banner.
// Where the block logo cannot draw (Apple Terminal), 1.x writes the text
// wordmark `Pi v1.5.0` instead, hence `[Pp]i`.
const PI_HEADER_RE =
  /\b[Pp]i\s*v\d+\.\d+\.\d+\s+\S+\s+(?:to\s+)?interrupt\b|[▀█]\s*v\d+\.\d+\.\d+\s+[▀█][▀█\s]*\S+\s+(?:to\s+)?interrupt\b/;

// Banner / first-prompt boilerplate patterns. Order is significant: more
// specific patterns sit before broader ones so a vendor that includes a
// generic keyword (e.g. "Grok") in their banner can't be mis-tagged by a
// looser regex below. Patterns must match launch banner text only — they
// should NOT fire on ordinary shell output (file listings, help text,
// README content, log tails). See research/HERDR_LEARNINGS.md §2 for the
// upstream catalogue these came from.
//
// Caveats per herdr:
//   - cline:  detection is unreliable upstream; we keep the banner regex
//             for the running=true edge but expect misses.
//   - copilot: structural-only per herdr (e.g. `esc to cancel` for the
//              working signal). We rely on the banner alone for now.
//
// Whitespace caveat (verified against a live Claude Code v2.1.170 capture,
// 2026-06-10): Ink frequently encodes the gaps BETWEEN words as cursor-forward
// moves (`ESC[1C`) rather than literal spaces — the banner arrives as
// `Claude<ESC[1C>Code<ESC[1C>v2.1.170`, which strips to "ClaudeCodev2.1.170".
// Every inter-word gap in these patterns is therefore `\s*` (zero or more),
// never a literal space or `\s+`.
export const RUNTIME_BANNERS: ReadonlyArray<{ runtime: AgentRuntime; pattern: RegExp }> = [
  // First-party runtimes — keep these at the top so they take precedence.
  { runtime: "codex",      pattern: /OpenAI\s*Codex\s*\(?v?\d/ },
  { runtime: "claude",     pattern: /Claude\s*Code\s*v?\d/ },
  // Third-party CLIs (alphabetical within tier). Each pattern is anchored
  // on banner-style text (product name + version, or a vendor-specific
  // header) so README mentions and stray log lines don't trigger them.
  // Oh My Pi's terminal protocol handshake (omp 19.8.4).
  { runtime: "omp", pattern: /\x1b_tsp;q;\{"q":"hello","v":\[\d+(?:,\d+)*\],"app":"omp",/ },
  { runtime: "aider",      pattern: /\baider\s*v\d|\baider\s*chat\b/i },
  { runtime: "amp",        pattern: /\bSourcegraph\s*Amp\b|\bAmp\s*CLI\b/i },
  // Antigravity (`agy`) greets with "Welcome to the Antigravity CLI." (live
  // agy 1.5.13 capture). The product name alone is too common in shell
  // output to arm a pane on.
  { runtime: "antigravity",pattern: /\bAntigravity\s*CLI\b/ },
  { runtime: "cline",      pattern: /\bCline\s*v\d|\bcline-cli\b/i },
  { runtime: "copilot",    pattern: /\bGitHub\s*Copilot\s*CLI\b|\bcopilot\s*v\d/i },
  { runtime: "droid",      pattern: /\bDroid\s*CLI\b|\bfactory\.ai\b/i },
  { runtime: "grok",       pattern: /\bGrok\s*Build\b|\bGrok\s*v\d|\bxAI\s*Grok\b|\bSpaceXAI\b/i },
  { runtime: "hermes",     pattern: /\bHermes\s*v\d|\bhermes-agent\b/i },
  { runtime: "kimi",       pattern: /\bKimi\s*v\d|\bkimi-code\b/i },
  { runtime: "kiro",       pattern: /\bKiro\s*v\d|\bkiro-cli\b/i },
  { runtime: "opencode",   pattern: /\bOpenCode\s*v\d|\bopencode\b/i },
  // Pi's startup header (verified against live pi 0.85.1 and 1.5.0 pty
  // captures): the version directly followed by the key-hint line
  // (`escape interrupt · ctrl+c/ctrl+d clear/exit · …`, or `escape to
  // interrupt` when expanded), then the fixed onboarding sentence. A bare
  // `pi v1` is too generic for shell output, so the version must be followed
  // by the interrupt hint, or the onboarding sentence must appear. Kept last
  // so any more specific pattern above wins first. `quietStartup` hides the
  // whole header; PI_LIVE_IDENTITY and the process tree cover that case.
  {
    runtime: "pi",
    pattern: new RegExp(`${PI_HEADER_RE.source}|\\bPi\\s*can\\s*explain\\s*its\\s*own\\s*features\\b`),
  },
];

// Resume-refusal signature. `claude --resume <id>` prints this (then exits to
// the shell) when the id has no resumable conversation — a transcript that was
// deleted, moved, or never got a real user message. The restored pane watches
// its output for this for a short window after delivering the resume command
// so it can self-heal (clear the stale pointer + launch a fresh session)
// instead of leaving a dead shell and a confusing error. Match on stripped
// text (see stripAnsi) — Ink may interleave cursor moves inside the sentence.
export const CLAUDE_RESUME_FAILED_RE = /No conversation found with session ID/i;

// Alt-screen enter — the sequence every Ink TUI (claude / codex, also vim /
// less) emits the moment it actually takes over the terminal. The refusal
// watch above disarms permanently on this marker: a SUCCESSFULLY resumed
// conversation repaints its transcript inside the TUI, and that transcript can
// itself contain the refusal sentence (e.g. the user pasted it) — matching it
// there would "self-heal" a live session. A real refusal prints at the shell
// prompt and exits without ever entering the alt screen. Test on RAW text
// (stripAnsi would remove the sequence).
export const TUI_ALT_SCREEN_ENTER = "\x1b[?1049h";

// CSI / OSC stripper. Ink-based agents often position individual
// characters with cursor moves, so a banner like "Claude Code v2.1.139"
// arrives in the raw byte stream as `C\x1b[H l\x1b[H a…` and a literal
// regex against the unstripped text would never match. Stripping the
// escapes coalesces the characters back into a normal line.
export const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
export const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(CSI_RE, "").replace(OSC_RE, "");
}

// ── run-store strippers ──────────────────────────────────────────────────
//
// Two run-store call sites need slightly different ANSI cleanup than the
// canonical stripAnsi above. Both are consolidated here so there is a single
// home for escape-stripping. Their regexes are intentionally NOT the same as
// stripAnsi's — each preserves the exact behavior of the run-store local it
// replaced (this is a refactor, not a fix), so do not "unify" them without
// re-checking the affected outputs.

// Direct-summary cleanup (was run-store's stripAnsiForDirectSummary). Strips
// ANSI escapes AND C0 control noise so a raw TUI tail reads as plain text in
// the summary ladder. Note the looser CSI form (`[0-9;?]*[a-zA-Z]`) and the
// OSC form accepting BEL *or* ST termination, then a final control-char pass.
const DIRECT_CSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const DIRECT_OSC_RE = /\x1b\][^\x07]*(\x07|\x1b\\)/g;
const C0_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
export function stripAnsiAndControls(text: string): string {
  return text
    .replace(DIRECT_CSI_RE, "")
    .replace(DIRECT_OSC_RE, "")
    .replace(C0_CONTROL_RE, "");
}

// Worker pty-tap stripper (was run-store's local stripAnsi at the worker
// spawn path). Runs on every data chunk across N concurrent workers, so the
// regexes are hoisted to module scope to avoid per-chunk recompilation.
// Behaviorally distinct from the canonical stripAnsi: OSC is BEL-terminated
// only (no ST), and it does NOT strip control characters.
const WORKER_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const WORKER_OSC_RE = /\x1b\][^\x07]*\x07/g;
export function stripAnsiWorkerTap(text: string): string {
  return text.replace(WORKER_CSI_RE, "").replace(WORKER_OSC_RE, "");
}

// Identify which agent CLI is running by scanning a short rolling buffer of
// recent visible text against the RUNTIME_BANNERS table above. Patterns are
// specific enough to live launch banners / first-prompt boilerplate that
// ordinary shell output (file listings, commit messages, README content,
// `claude --help`) does NOT trigger them. Examples:
//   - Codex:  `OpenAI Codex (v0.130.0)`
//   - Claude: `Claude Code v2.1.139`
//   - Aider:  `aider v0.65.0`
//   - Droid:  `Droid CLI` / `factory.ai`
// Returns null when nothing matched so the caller leaves the pane alone.
// Iteration order mirrors the table: first-party runtimes first, then
// third-party CLIs ordered most-specific to least-specific.
export function sniffRuntime(text: string): AgentRuntime | null {
  const stripped = stripAnsi(text);
  for (const entry of RUNTIME_BANNERS) {
    if (entry.pattern.test(stripped)) return entry.runtime;
  }
  return null;
}

const CLAUDE_LIVE_IDENTITY: RegExp[] = [
  /Claude\s*Code\s*v?\d/,
  /shift\s*\+?\s*tab\s*to\s*cycle/i,
  /←\s*for\s*agents|\bfor\s*agents\b/i,
  /\b(?:manual|auto|plan)\s*mode\s*on\b/i,
  /\baccept\s*edits\s*on\b/i,
  /\bbypass\s*permissions\s*on\b/i,
];

export const CODEX_LIVE_IDENTITY: RegExp[] = [
  /OpenAI\s*Codex/,
  /\bWorking\s*\((?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+\s*s\s*[·•]\s*esc/i,
  /Context\s+\d+%\s+(?:used|left)/i,
  /\bgpt-\d+[\w.-]*\s+(?:xhigh|high|medium|low|minimal|default)\b/i,
];

// Astra paints colored dots over the spaces in its dim placeholder.
// The same Braille characters typed by the user have the default foreground.
export function codexComposerSparkle(ch: string, foreground: number): boolean {
  return foreground >= 0 && /^[⠁⠂⠄⠈⠐⠠⡀⢀]$/.test(ch);
}

const GROK_LIVE_IDENTITY: RegExp[] = [
  /\bGrok\s*Build\b/i,
  /\bxAI\s*Grok\b/i,
  /\balways-approve\b/i,
  /\b\/always-approve\b/i,
];

// Pi's footer stats line (live pi 0.85.1 capture): context use against the
// model window with the auto-compaction marker, `0.0%/200k (auto)` or
// `?/200k (auto)` right after a compaction. Painted on every frame, idle or
// busy, and present even with `quietStartup` hiding the header.
const PI_FOOTER_CONTEXT_RE = /(?:\b\d{1,3}\.\d%|\?)\/\d+(?:\.\d+)?[kM]\b/;
const PI_LIVE_IDENTITY: RegExp[] = [
  new RegExp(`${PI_FOOTER_CONTEXT_RE.source}\\s*\\(auto\\)`),
];

export function sniffLiveRuntime(text: string): PublicAgentRuntime | null {
  const fromBanner = sniffRuntime(text);
  if (fromBanner) return screenPublicRuntime(fromBanner);
  const stripped = stripAnsi(text);
  for (const re of CLAUDE_LIVE_IDENTITY) {
    if (re.test(stripped)) return "claude";
  }
  for (const re of CODEX_LIVE_IDENTITY) {
    if (re.test(stripped)) return "codex";
  }
  for (const re of GROK_LIVE_IDENTITY) {
    if (re.test(stripped)) return "grok";
  }
  for (const re of PI_LIVE_IDENTITY) {
    if (re.test(stripped)) return "pi";
  }
  return null;
}

export function sniffOsc633CommandRuntime(text: string): AgentRuntime | null {
  const re = /\x1b\]633;E;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  let match: RegExpExecArray | null;
  let runtime: AgentRuntime | null = null;
  while ((match = re.exec(text))) {
    runtime = runtimeFromCommandLine(unescapeOsc633(match[1]));
  }
  return runtime;
}

const AGENT_LAUNCH_WRAPPERS = new Set([
  "npx",
  "pnpm",
  "yarn",
  "bunx",
  "bun",
  "deno",
  "npm",
]);

function runtimeFromExecutable(exe: string): AgentRuntime | null {
  const normalized = exe.toLowerCase().replace(/\.exe$/, "");
  if (!normalized) return null;
  if (
    normalized === "claude" ||
    normalized.endsWith("/claude") ||
    normalized.endsWith("\\claude")
  ) {
    return "claude";
  }
  if (
    normalized === "codex" ||
    normalized === "@openai/codex" ||
    normalized.endsWith("/codex") ||
    normalized.endsWith("\\codex") ||
    normalized.endsWith("/@openai/codex")
  ) {
    return "codex";
  }
  if (
    normalized === "grok" ||
    normalized === "xai-grok-pager" ||
    normalized.endsWith("/grok") ||
    normalized.endsWith("\\grok")
  ) {
    return "grok";
  }
  if (
    normalized === "pi" ||
    normalized === "@earendil-works/pi-coding-agent" ||
    normalized.endsWith("/pi") ||
    normalized.endsWith("\\pi")
  ) {
    return "pi";
  }
  if (processBasename(normalized) === "omp" || normalized === "@oh-my-pi/pi-coding-agent") return "omp";
  if (normalized === "agy" || normalized.endsWith("/agy") || normalized.endsWith("\\agy")) {
    return "antigravity";
  }
  return null;
}

export function runtimeFromCommandLine(cmdLine: string): AgentRuntime | null {
  const tokens = cmdLine.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const direct = runtimeFromExecutable(tokens[0]);
  if (direct) return direct;
  const wrapper = tokens[0].toLowerCase().replace(/\.exe$/, "").split(/[/\\]/).pop();
  if (!wrapper || !AGENT_LAUNCH_WRAPPERS.has(wrapper)) return null;
  for (const token of tokens.slice(1)) {
    if (token.startsWith("-")) continue;
    const wrapped = runtimeFromExecutable(token);
    if (wrapped) return wrapped;
  }
  return null;
}

const CODEX_BARE_FLAGS = new Set([
  "--yolo",
  "--dangerously-bypass-approvals-and-sandbox",
  "--full-auto",
  "--search",
  "--oss",
  "--no-alt-screen",
  "--last",
  "--all",
]);
const CODEX_VALUE_FLAGS = new Set([
  "-m", "--model", "-c", "--config", "-p", "--profile", "-s", "--sandbox",
  "-a", "--ask-for-approval", "-C", "--cd", "--add-dir", "-i", "--image",
  "--enable", "--disable", "--local-provider",
]);

/**
 * Whether a Codex launch command gives Codex a prompt to run at once: false
 * only for a plain `codex [resume|fork <id>]` with flags this reads; null for
 * anything else (shell syntax, a substitution, an unknown flag), which a
 * caller must treat as possibly carrying one.
 */
export function codexLaunchPrompted(cmdLine: string): boolean | null {
  if (/[;&|<>$`()\\\r\n]/.test(cmdLine)) return null;
  const words = cmdLine.trim().match(/"[^"]*"|'[^']*'|[^\s"']+|["']/g);
  if (!words || words.some((word) => word === '"' || word === "'")) return null;
  const tokens = words.map((word) => /^["']/.test(word) ? word.slice(1, -1) : word);
  let index = 0;
  const wrapper = tokens[0].toLowerCase().replace(/\.exe$/, "").split(/[/\\]/).pop();
  if (wrapper && AGENT_LAUNCH_WRAPPERS.has(wrapper)) {
    index = 1;
    while (index < tokens.length && tokens[index].startsWith("-")) index += 1;
  }
  if (runtimeFromExecutable(tokens[index] ?? "") !== "codex") return null;
  index += 1;
  if (tokens[index] === "resume" || tokens[index] === "fork") {
    index += 1;
    if (tokens[index] !== undefined && !tokens[index].startsWith("-")) index += 1;
  }
  for (; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (CODEX_BARE_FLAGS.has(token)) continue;
    const eq = token.indexOf("=");
    if (token.startsWith("--") && eq > 0 && CODEX_VALUE_FLAGS.has(token.slice(0, eq))) continue;
    if (CODEX_VALUE_FLAGS.has(token) && index + 1 < tokens.length) {
      index += 1;
      continue;
    }
    if (token === "--" || !token.startsWith("-")) return true;
    return null;
  }
  return false;
}

// Which first-party agent a live PROCESS is, from its `ps` command line. This
// is the process-tree counterpart of runtimeFromCommandLine: that one reads a
// shell command as typed (so `npx codex` resolves through the wrapper list),
// while a running process shows its resolved executable, which may be a
// versioned native binary ("codex-aarch64-apple-darwin"), a script under a
// runtime ("node .../codex.js"), or the bare name. A shell that merely
// carries the agent's name in its own `-c` string is not the agent.
// Pi sets `process.title = "pi"`, so `ps` shows the bare name; launched
// through its npm shim it reads `node …/bin/pi`. Unlike the others it ships
// no versioned binaries, and a two-letter prefix would also claim unrelated
// `pi-*` tools, so only the exact name counts. Antigravity's `agy` is one
// native binary, matched by its exact name too.
const AGENT_PROCESS_BASENAME_RE = /^(?:(claude|codex|grok)(?:[-.][\w.-]*)?|(pi))$|^agy$/;
// A running agent script shows its interpreter first ("node …/codex.js"),
// which never appears in a typed launch command, hence the wider set here.
const AGENT_PROCESS_WRAPPERS = new Set([...AGENT_LAUNCH_WRAPPERS, "node", "nodejs", "python", "python3"]);
const SHELL_PROCESS_RE = /^(?:-?(?:zsh|bash|sh|fish|pwsh|powershell|cmd))(?:\.exe)?$/;
// Programs that set up an environment, a recorder or a timer and then run the
// command they were given (`op run -- agy`, `mise exec -- codex`, `script -q`).
// What runs under them is still the user's own launch.
// bun and deno are left out: like node, they run programs of their own.
const PASS_THROUGH_LAUNCHERS = new Set([
  "npx",
  "pnpm",
  "yarn",
  "bunx",
  "npm",
  "env",
  "time",
  "script",
  "op",
  "mise",
  "direnv",
  "nix",
  "nix-shell",
  "poetry",
  "nice",
  "nohup",
  "stdbuf",
  "timeout",
  "caffeinate",
]);

function processBasename(token: string): string {
  return token.toLowerCase().split(/[/\\]/).pop() ?? "";
}

function processProgram(command: string): string {
  const first = command.trim().split(/\s+/, 1)[0] ?? "";
  return processBasename(first);
}

export function isShellProcessCommand(command: string): boolean {
  return SHELL_PROCESS_RE.test(processProgram(command));
}

export function isPassThroughProcessCommand(command: string): boolean {
  return PASS_THROUGH_LAUNCHERS.has(processProgram(command).replace(/\.exe$/, ""));
}

export function runtimeFromProcessCommand(command: string): PublicAgentRuntime | null {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const first = processBasename(tokens[0]);
  // A shell wrapper (`/bin/zsh -ic "claude …"`) names the agent in its
  // arguments but is not the agent process; the real one is its child.
  if (SHELL_PROCESS_RE.test(first)) return null;
  const program = first.replace(/\.exe$/, "");
  if (program === "omp") return "omp";
  if (["bun", "node", "nodejs"].includes(program)) {
    const script = tokens[1]?.replace(/\\/g, "/");
    if (script && (processBasename(script) === "omp" || /\/@oh-my-pi\/pi-coding-agent\/dist\/cli\.js$/.test(script))) return "omp";
  }
  const candidates = AGENT_PROCESS_WRAPPERS.has(program)
    ? tokens.slice(1).filter((token) => !token.startsWith("-"))
    : [tokens[0]];
  for (const token of candidates) {
    const name = processBasename(token).replace(/\.(?:js|cjs|mjs|exe)$/, "");
    const match = AGENT_PROCESS_BASENAME_RE.exec(name);
    if (match) return (match[1] ?? match[2] ?? "antigravity") as PublicAgentRuntime;
  }
  return null;
}

// ── Generic-arm runtime promotion (renderer arming-race recovery) ──────────
// The renderer's terminal poller can "arm" a pane as running BEFORE it knows
// which agent CLI it is: Claude enters the alt screen (`ESC[?1049h`) a beat
// before it paints its banner, so on a heavy boot (banner and alt-enter split
// across the main process's 16 ms PTY-flush window) the generic alt-screen
// fallback tags the pane with NO runtime; and a recognised-but-non-first-party
// CLI (aider/opencode/droid/…) coerces to a null public runtime. Either way the
// pane is live but has no first-party working/ready chip and no state poller.
// The poller then keeps sniffing to PROMOTE the pane to a first-party runtime
// the moment that runtime's banner (or an OSC 633;E command line) appears. The
// two pure helpers below own the fiddly bookkeeping that keeps promotion safe —
// extracted here so they can be unit-tested directly (the renderer closure that
// hosts the live state cannot be).
//
// `promoteGenericArm` — the promotion DECISION. Sniffs ONLY the post-arm slice
// of the rolling ring (`ring.slice(ringFrom)`) so pre-arm output — a cat'd
// changelog naming "Claude Code v2.x", or the third-party CLI's own banner still
// sitting in the ring at arm time — cannot promote the pane to the wrong
// runtime. Returns null once the give-up budget is spent: banners appear at
// boot, so there is no reason to keep sniffing a long-lived vim/aider session.
export function promoteGenericArm(
  ring: string,
  ringFrom: number,
  budget: number,
): PublicAgentRuntime | null {
  if (budget <= 0) return null;
  const fresh = ring.slice(Math.max(0, ringFrom));
  const typed = sniffOsc633CommandRuntime(fresh);
  if (typed) return coercePublicRuntime(typed);
  const banner = sniffRuntime(fresh);
  if (banner) return screenPublicRuntime(banner);
  return sniffLiveRuntime(fresh);
}

// `advanceGenericArm` — per-chunk bookkeeping. The renderer's ring is a rolling
// buffer capped at a fixed char length; when it sheds chars off the front to
// stay under the cap, the post-arm slice boundary (`ringFrom`) must walk back by
// the same amount so it keeps pointing at the arm boundary. The give-up budget
// burns down by the appended chunk size. `ringLenBefore`/`ringLenAfter` are the
// ring's char length immediately before and after this chunk was folded in.
// Returns the updated `{ ringFrom, budget }`; `budget <= 0` means "stop
// attempting promotion". A no-op once the budget is already spent.
export function advanceGenericArm(
  ringFrom: number,
  budget: number,
  ringLenBefore: number,
  ringLenAfter: number,
  chunkLen: number,
): { ringFrom: number; budget: number } {
  if (budget <= 0) return { ringFrom, budget: 0 };
  const dropped = Math.max(0, ringLenBefore + chunkLen - ringLenAfter);
  return {
    ringFrom: Math.max(0, ringFrom - dropped),
    budget: Math.max(0, budget - chunkLen),
  };
}

// Per-runtime "what is the agent doing right now" pattern tables. Each entry
// owns three sets of regexes that run against the same plain-text tail of the
// xterm buffer (renderer) or the stripped recent byte stream (main).
//
//   `working`: the agent is generating / streaming. Match anything the live
//              status line prints while thinking — most CLIs paint a spinner
//              with text like "esc to interrupt" or "(thinking)".
//   `blocked`: the agent is waiting on the user for permission or
//              confirmation. These prompts are the whole point of the
//              detection — Codara surfaces them as the "needs you" signal.
//   `done`   : the agent has actively printed a completion line (vs simply
//              going quiet, which is `idle`). Today we mostly fall back to
//              the OSC 633;A "prompt is back" boundary (handled elsewhere),
//              but a positive completion match lets us cut over without
//              waiting for the debounce window.
//
// Patterns were lifted from herdr's hand-tuned table (research/HERDR_LEARNINGS
// quick-win B), trimmed to the runtimes Codara spawns today. The patterns
// match against the CSI/OSC-stripped tail string so Ink's per-character cursor
// moves do not interleave bytes inside the literal we're looking for.
export interface RuntimePatterns {
  working: RegExp[];
  blocked: RegExp[];
  done: RegExp[];
}

export const RUNTIME_PATTERNS: Record<PublicAgentRuntime, RuntimePatterns> = {
  // Claude Code (Anthropic). VERIFIED against a live v2.1.170 pty capture
  // (2026-06-10): the footer while a turn runs is a whimsical spinner verb
  // plus a stats group — `✽ Pouncing… (3s · ↓ 1 tokens)` — repainted at
  // least once per second (often as tiny partial frames that only rewrite
  // the verb and the seconds digit). "esc to interrupt" is GONE from this
  // version's footer; the patterns keep it for older installs only. The
  // stats group is the reliable signal: `(<n>s ·` and `↓/↑ <n> tokens`.
  // Inter-word gaps are `\s*` because Ink emits them as cursor moves.
  claude: {
    working: [
      // v2.1.17x footer stats: "(3s · ↓ 1 tokens)", "(12s · ↑ 4.2k tokens)",
      // and the hook-runner variant "running sp hooks… 0/2 · 3s · ↓1 tokens)".
      /\(\d+\s*s\s*·/,
      /[↓↑]\s*[\d.,]+\s*k?\s*tokens/i,
      // Verb-only spinner frames — "✻ Pouncing…" — painted for the first
      // ~1s of a turn BEFORE the stats group appears (live capture). Without
      // this the measured working span of a fast turn starts too late and
      // the MIN_WORK gate can swallow the completion alert. Spinner glyph +
      // capitalized whimsical gerund + ellipsis keeps prose from matching.
      /[✻✽✶✢✳∗✺❋]\s*[A-Z][a-z]+ing…/,
      // Older footers (≤ v2.1.1x) and other TUI states.
      /esc\s*to\s*interrupt/i,
      /\(?\s*esc\s*to\s*cancel\s*\)?/i,
      /thinking[…\.]/i,
      /\bworking[…\.]/i,
      /\bcompacting[…\.]/i,
    ],
    blocked: [
      /Do\s*you\s*want\s*to\s*(?:proceed|continue|allow)/i,
      /Allow\s*.*\s*to\s*(?:edit|run|read)/i,
      /\bWaiting\s*for\s*your\s*input\b/i,
      /Press\s*(?:y|n|enter|esc)\s*to/i,
      /Enter\s*your\s*(?:response|answer|choice):/i,
      /Do\s*you\s*trust\s*the\s*files/i,
      // AskUserQuestion-style selector (live-observed v2.1.170): a question
      // with numbered options and the footer "Enter to select · ↑/↓ to
      // navigate · Esc to cancel". The caret+numbered-option shape also
      // covers permission menus repainted without their question line.
      /Enter\s*to\s*select/i,
      /[❯›]\s*\d+\.\s/,
    ],
    done: [
      /Session\s*ended\./i,
      /\bGoodbye\b!?/i,
    ],
  },
  // Unframed Codex output needs the elapsed-time footer. Bare status words
  // also occur in drafts and transcripts; classifyCodexScreen uses their
  // position relative to the composer to recognize timer-free status lines.
  // Codex has no AskUserQuestion-style MCQ, so it never classifies as
  // blocked — "needs you" is Claude-only.
  codex: {
    working: [
      /\(\s*(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+\s*s\s*[·•]\s*esc/i,
      /\bWorking\s*\((?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+\s*s/i,
    ],
    blocked: [],
    done: [
      /Session\s*complete\./i,
      /\bExiting\b\./i,
    ],
  },
  // Grok Build (SpaceXAI). Conservative until live idle/working frames are
  // captured: match banner + common cancel/permission chrome, never claim
  // absence-reset is safe.
  grok: {
    working: [
      /Ctrl\s*\+\s*c\s*:\s*cancel\s*Ctrl\s*\+\s*x\s*:\s*shortcuts/i,
      /esc\s*to\s*(?:interrupt|cancel)/i,
      /Responding…/i,
      /Writing (?:file|edit)/i,
      /\bRunning:\s+\S/i,
    ],
    blocked: [
      /\bAllow once\b/,
      /\bReject once\b/,
      /Enable always-approve mode/,
      /Always allow:/,
      /\bAwaiting your input\b/i,
      /Do\s*you\s*want\s*to\s*(?:proceed|continue|allow)/i,
    ],
    done: [
      /Turn cancelled by user/,
      /Session\s*(?:ended|complete)\./i,
      /\bGoodbye\b!?/i,
    ],
  },
  // Pi (the user's own `pi`). VERIFIED against a live pi 0.85.1 pty capture
  // and its interactive-mode source. From turn start to agent end Pi embeds
  // a braille spinner plus "Working" in the input box's top border
  // (`── ⠋ Working ───`), repainted every 80 ms, and removes it the moment
  // the turn ends, so no finished-turn frame is left behind. The border
  // shows the spinner alone when a long draft's overflow label takes the
  // room. Compaction, retry and branch-summary loaders replace it with their
  // own "… (escape to cancel)" lines. Pi never asks for tool permission
  // itself: it waits on the user only in extension prompts (ctx.ui.select /
  // confirm / input / editor, e.g. a permission-gate extension) and the
  // startup "Trust project folder?" selector, all of which end with a fixed
  // key-hint row. Pi prints no completion line; a turn ends when the spinner
  // stops.
  pi: {
    working: [
      /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*Working\b/,
      /──\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*─/,
      /\bcompacting(?:\s*context)?\.\.\.\s*\(\S+\s*to\s*cancel\)/i,
      /\bRetrying\s*\(\d+\/\d+\)\s*in\s*\d+s\.\.\./,
      /\bSummarizing\s*branch\.\.\.\s*\(\S+\s*to\s*cancel\)/,
    ],
    blocked: [
      // Extension select / confirm, and the trust prompt:
      // `↑↓ navigate  enter select  escape/ctrl+c cancel`.
      /↑↓\s*navigate\s+\S+\s+select\s+\S+\s+cancel\b/,
      // Extension input and editor: `enter submit  escape/ctrl+c cancel`,
      // the editor adding `shift+enter newline` in between.
      /\bsubmit\s+(?:\S+\s+newline\s+)?\S+\s+cancel\b/,
    ],
    done: [],
  },
  // Antigravity (the user's own `agy`). Only the signed-out start screen is
  // VERIFIED (live agy 1.5.13 capture, no network): the login-method picker
  // ends with `↑/↓ Navigate · enter Select`. The rest comes from the strings
  // agy 1.5.13 ships, not from a live session: its permission dialogs
  // ("Requesting permission for:", "Yes, allow tool call", "No, deny
  // access", "Allow access to this file?") and its interrupt hint. Like
  // Grok, absence of these never clears a chip.
  omp: {
    working: [
      /(?:⎋|\besc)\s*Working(?:…|\.\.\.)/i,
      /\b(?:Compacting context|Retrying \(\d+\/\d+\) in)[^\r\n]{0,90}\(\S+ to cancel\)/i,
    ],
    blocked: [/\bAlways for this session\b/, /Waiting for authorization\.\.\. \(Press \S+ to cancel/],
    done: [],
  },
  antigravity: {
    working: [
      /esc\s*to\s*interrupt/i,
    ],
    blocked: [
      /↑\/↓\s*Navigate\s*·\s*enter\s*Select/,
      /Requesting\s*permission\s*for:/,
      /\bYes,\s*allow\s*(?:tool\s*call|access|creation)\b/,
      /\bNo,\s*(?:deny|reject)\s*(?:tool\s*call|access|permission|creation|this\s*change)\b/,
    ],
    done: [],
  },
};

// Position-guarded pattern test: true iff some match of `re` ENDS strictly
// past `freshFrom` (an offset into `text`). Stream callers concatenate a
// carry of already-processed text in front of each new chunk so phrases
// split across chunk boundaries still match — but a footer that is merely
// SITTING in the carry (painted seconds ago, nothing new) must not keep
// re-asserting "working" on every later unrelated repaint. freshFrom = 0
// degrades to a plain test (snapshot callers like the renderer poller).
const GLOBAL_RE_CACHE = new Map<RegExp, RegExp>();
function matchEndsPast(re: RegExp, text: string, freshFrom: number): boolean {
  if (freshFrom <= 0) return re.test(text);
  let g = GLOBAL_RE_CACHE.get(re);
  if (!g) {
    g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    GLOBAL_RE_CACHE.set(re, g);
  }
  g.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(text))) {
    if (m.index + m[0].length > freshFrom) return true;
    if (m[0].length === 0) g.lastIndex += 1;
  }
  return false;
}

// Match plain text against a runtime's pattern table. Returns the first
// state that fires, in priority order: blocked > working > done. Blocked wins
// over working because a TUI can paint "esc to interrupt" inside a permission
// dialog (the dialog is still rendered above the streaming footer); the
// blocked prompt is the actionable one for the user.
//
// `freshFrom` (optional) is an offset into the STRIPPED text; when given,
// only pattern matches that end past it count. Stream callers pass
// stripAnsi(carry).length so stale carry content can't re-classify; buffer
// snapshot callers omit it.
//
// `opts.preStripped` declares that `tail` has ALREADY been through stripAnsi,
// skipping the internal strip. Per-chunk stream callers that fan the same
// text out to several detectors (the main-process notifier) strip once and
// pass this; everyone else omits it and behavior is unchanged.
export function classifyTail(
  runtime: PublicAgentRuntime,
  tail: string,
  freshFrom = 0,
  opts?: { preStripped?: boolean },
): RuntimeState | null {
  const table = RUNTIME_PATTERNS[runtime];
  if (!table) return null;
  let stripped = opts?.preStripped ? tail : stripAnsi(tail);
  let completedTurn = false;
  if (runtime === "claude") {
    // The completed-turn footer supersedes earlier spinner frames in the
    // transcript. A later busy or permission footer still wins.
    const completion = /(?:^|[\r\n])[ \t]*[✻✽✶✢✳∗✺❋*][ \t]*[A-Z][a-z]+[ \t]+for[ \t]+(?:\d+[ \t]*h[ \t]*)?(?:\d+[ \t]*m[ \t]*)?\d+(?:\.\d+)?[ \t]*s[ \t]*[·•][ \t]*done[ \t]+\d{1,2}:\d{2}(?:[ \t]*[AP]M)?/gi;
    let end = 0;
    for (const match of stripped.matchAll(completion)) end = match.index! + match[0].length;
    if (end > freshFrom) {
      stripped = stripped.slice(end);
      freshFrom = 0;
      completedTurn = true;
    }
  }
  for (const re of table.blocked) {
    if (matchEndsPast(re, stripped, freshFrom)) return "blocked";
  }
  for (const re of table.working) {
    if (matchEndsPast(re, stripped, freshFrom)) return "working";
  }
  for (const re of table.done) {
    if (matchEndsPast(re, stripped, freshFrom)) return "done";
  }
  return completedTurn ? "idle" : null;
}

// A rendered Codex frame separates the live status line from editable prompt
// text. Only the status block immediately above the current composer can assert
// work; quoted status text inside a draft or older transcript cannot.
// Codex draws its MCP start-up as a busy status line ("Starting MCP servers
// (1/3): name (0s • esc to interrupt)", older "Booting MCP server: name")
// with or without a turn. Blanked to a bullet, which ends the live block.
const CODEX_STARTUP_STATUS_RE = /^\s*(?:[•◦▌]\s*)?(?:Booting\s+MCP\s+server|Starting\s+MCP\s+servers?)\b.*$/gim;

/** classifyCodexScreen, not counting Codex's MCP start-up line as a turn. */
export function classifyCodexTurnScreen(tail: string): "working" | "idle" | null {
  return classifyCodexScreen(stripAnsi(tail).replace(CODEX_STARTUP_STATUS_RE, "•"));
}

export function isCodexRewindFooter(footer?: string): boolean {
  return !!footer && /^Browsing(?: transcript)? · .*↵ rewind · esc back$/.test(footer.trim());
}

export function classifyCodexScreen(tail: string): "working" | "idle" | null {
  const activity = codexScreenActivity(tail);
  return activity === "compacting" ? "working" : activity;
}

export function codexScreenActivity(tail: string): "working" | "compacting" | "idle" | null {
  const lines = stripAnsi(tail).split(/\r?\n/);
  let composer = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*›/.test(lines[i])) {
      composer = i;
      break;
    }
  }
  const footer = composer < 0 ? "" : lines.slice(composer + 1).join("\n");
  const hasComposer = composer >= 0 && (CODEX_LIVE_IDENTITY.some((pattern) => pattern.test(footer))
    || /\?\s*for\s*shortcuts/i.test(footer));
  const above = lines.slice(0, composer < 0 ? lines.length : composer).filter((line) => line.trim());
  // Codex 0.154 paints these Astra sparkles in the composer's padding row.
  // Skip only decoration directly beside a recognized composer; transcript
  // text must still separate an old busy footer from the current prompt.
  if (hasComposer) {
    while (above.length && /^[\s⠁⠂⠄⠈⠐⠠⡀⢀]+$/.test(above[above.length - 1])) above.pop();
  }
  for (let i = above.length - 1; i >= 0; i--) {
    const status = above[i];
    // A queued message is part of the live bottom pane, between the busy
    // footer and composer. Its preview can wrap over several indented rows.
    if (hasComposer && /^\s*•\s*Messages to be submitted after next tool call\s*\(press esc to interrupt and send immediately\)/i.test(status)) return "working";
    // Codex can omit the timer and animate only the color of "Working".
    // Accept that exact live status above a recognized composer, never words
    // in its editable draft or arbitrary chunks from the output stream.
    if (hasComposer && i === above.length - 1
      && /^\s*(?:[•▌]\s*)?Working(?:…|\.{3})?(?:\s*\(\s*esc\s+to\s+interrupt\s*\))?\s*$/i.test(status)) return "working";
    if (
      (i === above.length - 1 || /^\s*•?\s*(?:Waiting for background terminal|Compacting context)\b/i.test(status)) &&
      RUNTIME_PATTERNS.codex.working.some((pattern) => pattern.test(status))
    ) return /^\s*•?\s*Compacting context\b/i.test(status) ? "compacting" : "working";
    // Background waits, compaction and queued messages include indented detail
    // below the timer. A transcript paragraph ends the live block, so an older
    // timer cannot override a completed response.
    if (!/^\s+(?:└|│|\S)/.test(status)) break;
  }
  return hasComposer ? "idle" : null;
}

// Narrow post-submit detector for Cora's worker launch driver. Unlike the
// always-on terminal classifier, its input tap starts only after the agent TUI
// is input-ready and immediately before Codara pastes a worker prompt. That
// makes Codex 0.144's bare shimmer word "Working" a safe positive here even
// though it is deliberately too broad for unframed output classification.
export function workerSubmitTurnStarted(
  runtime: PublicAgentRuntime,
  visible: string,
): boolean {
  const stripped = stripAnsi(visible);
  const lastMcpStartup = stripped.toLowerCase().lastIndexOf("starting mcp servers");
  // A completed startup line can remain in the rolling buffer after the turn
  // begins. Only let it veto signals that occur at/before that line; a newer
  // Codex shimmer or composer marker proves the prompt was submitted.
  const afterLastMcp = lastMcpStartup >= 0 ? stripped.slice(lastMcpStartup + 20) : stripped;
  if (lastMcpStartup >= 0) {
    return (
      (runtime === "codex" && /\bWorking\b/i.test(afterLastMcp)) ||
      /Context\s+[1-9][0-9]?%\s+used/i.test(afterLastMcp) ||
      /\btokens used\b/i.test(afterLastMcp) ||
      /\bComposing\b/.test(afterLastMcp) ||
      /ctrl\+c to stop/i.test(afterLastMcp) ||
      /Composer\s+2\.5\s+Fast\s+·\s+[0-9]+(?:\.[0-9]+)?%/i.test(afterLastMcp)
    );
  }
  return (
    classifyTail(runtime, stripped) === "working" ||
    (runtime === "codex" && /\bWorking\b/i.test(stripped)) ||
    /esc to interrupt/i.test(stripped) ||
    /Context\s+[1-9][0-9]?%\s+used/i.test(stripped) ||
    /\btokens used\b/i.test(stripped) ||
    /\bComposing\b/.test(stripped) ||
    /ctrl\+c to stop/i.test(stripped) ||
    /Composer\s+2\.5\s+Fast\s+·\s+[0-9]+(?:\.[0-9]+)?%/i.test(stripped)
  );
}

// ── Teammate lifecycle events ─────────────────────────────────────────────
// Claude Code ≥2.1.2x background agents / Task-tool teammates print parseable
// transcript lines when they start and finish. Counted from the stream so the
// notifier can hold its "done" alert while a background teammate is still
// running — the teammate strip's per-second ticks are digit-only partial
// repaints that match no `working` pattern, so repaint recency alone cannot
// see a live teammate (verified against a live v2.1.201 capture, 2026-07-06).
// Inter-word gaps are `\s*` because Ink encodes them as cursor moves; the
// stripped stream can drop ALL spaces ("⏺Teammate@napperfinished").
//
//   started:  `1 teammate started` / `2 teammates started` — appears in the
//             Task tool result line; the leading count is summed.
//   finished: `⏺ Teammate@napper finished` — "stopped|exited|failed" are
//             defensive alternates; only "finished" was captured live.
//
// Module-level globals with lastIndex reset on entry (mirrors matchEndsPast's
// zero-length-match loop guard) so no state leaks between calls.
const TEAMMATE_STARTED_RE = /(\d+)\s*teammates?\s*started/gi;
const TEAMMATE_FINISHED_RE = /Teammate\s*@\s*[\w-]+\s*(?:finished|stopped|exited|failed)/gi;
// Cap each started-count capture to bound the damage from a garbled digit run
// (a corrupted repaint reading "999999 teammates started" must not wedge the
// notifier's counter until the silence self-heal).
const TEAMMATE_STARTED_CAP = 32;

// Count teammate start/finish events in `text`. Semantics mirror
// classifyTail's: the text is stripAnsi-stripped first, and only matches that
// END strictly past `freshFrom` (an offset into the STRIPPED text) count —
// stream callers pass stripAnsi(carry).length so an event merely sitting in
// the carry can't be double-counted; freshFrom = 0 counts everything.
// `opts.preStripped` mirrors classifyTail's: `text` is already stripped,
// skip the internal strip.
export function countTeammateEvents(
  text: string,
  freshFrom = 0,
  opts?: { preStripped?: boolean },
): { started: number; finished: number } {
  const stripped = opts?.preStripped ? text : stripAnsi(text);
  let started = 0;
  let finished = 0;
  let m: RegExpExecArray | null;
  TEAMMATE_STARTED_RE.lastIndex = 0;
  while ((m = TEAMMATE_STARTED_RE.exec(stripped))) {
    if (m.index + m[0].length > freshFrom) {
      started += Math.min(TEAMMATE_STARTED_CAP, parseInt(m[1], 10) || 0);
    }
    if (m[0].length === 0) TEAMMATE_STARTED_RE.lastIndex += 1;
  }
  TEAMMATE_FINISHED_RE.lastIndex = 0;
  while ((m = TEAMMATE_FINISHED_RE.exec(stripped))) {
    if (m.index + m[0].length > freshFrom) finished += 1;
    if (m[0].length === 0) TEAMMATE_FINISHED_RE.lastIndex += 1;
  }
  return { started, finished };
}

// Reverse spark.ps1's __Spark-Esc encoding (control chars, ';' and '\'
// are emitted as `\xHH`). Best-effort: unknown escapes are passed through.
export function unescapeOsc633(value: string): string {
  return value.replace(/\\x([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

// Detects any "shell is back at a prompt" boundary marker — both VS Code
// OSC 633 (A/B/D/P; deliberately NOT E or C which fire DURING command
// execution) and FinalTerm OSC 133;A / 133;D. Matches the raw text so it
// works even if xterm's OSC handler chain dropped the dispatch on the floor.
//
// Terminator handling: a 633 marker can be closed by `;` (more params
// follow), BEL (`\x07`), or the 7-bit ST (`\x1b\\`). Some shells emit the
// ST form — accepting it here means a `633;A`/`633;D` that arrives with an
// ESC-backslash terminator (instead of BEL) is still recognised as a prompt
// boundary. FinalTerm 133;D (command finished) is treated as a prompt-return
// signal alongside 133;A (prompt start): some shells emit D, not A, when the
// foreground program exits and control returns to the read-line state.
//
// GUARD-RAIL — why 133;D is safe to treat as "agent exited": today an agent CLI
// holds the shell's foreground for the whole session, so the shell's
// precmd/preexec integration is suspended while the agent runs and only resumes
// (emitting 133;A/D) once the agent has actually exited and control is back at
// the read-line state. There is therefore no mid-session 133;D. This assumption
// BREAKS if a future feature runs a NESTED INTERACTIVE shell INSIDE an agent
// pane (e.g. the agent spawns a child shell that inherits ZDOTDIR / the bash
// integration): that child would emit 133;A/D on every one of ITS prompts,
// which this regex would read as the agent exiting and falsely reset the chip.
// If that ever ships, re-gate 133;D (e.g. require it only when no agent-UI
// chrome is present, or scope it to the top-level shell's integration).
export const PROMPT_MARKER_RE = /\x1b\]633;[ABDP](?:;|\x07|\x1b\\)|\x1b\]133;[AD](?:\x07|\x1b\\)/;
export function hasPromptMarker(text: string): boolean {
  return PROMPT_MARKER_RE.test(text);
}

// Pi paints OSC 133 zones of its own around every chat message
// (`ESC]133;A BEL`, then 133;B and 133;C; live pi 0.85.1 capture), always
// BEL-terminated, while it is still running. Codara's zsh and bash
// integration terminate their prompt markers with ST, and pwsh adds 633;A,
// so inside a Pi pane only those mean the shell is back.
export const PI_PROMPT_MARKER_RE = /\x1b\]633;[ABDP](?:;|\x07|\x1b\\)|\x1b\]133;[AD]\x1b\\/;
export function promptMarkerPattern(runtime: PublicAgentRuntime | null): RegExp {
  return runtime === "pi" || runtime === "omp" ? PI_PROMPT_MARKER_RE : PROMPT_MARKER_RE;
}

// Pi's interactive quit (Ctrl+D, Ctrl+C twice, /quit) stops the TUI and then
// prints `To resume this session: pi --session <id>` at the start of a line,
// right before the process exits, once the session has a conversation (live
// pi 0.85.1 capture). A positive exit signal even in a pane without shell
// integration; chat text never starts a line there, Pi indents it.
export const PI_EXIT_LINE_RE = /(?:^|[\r\n])To\s*resume\s*this\s*session:\s*pi\s/;

// ── Persistent agent-UI chrome detector ───────────────────────────────────
// Returns true when the agent's PERSISTENT TUI chrome (the input box, footer
// hint line, and statusline that frame the agent whether it is working OR
// idle) is visible in `tail`. This is the "is the agent still on screen at
// all" signal, distinct from classifyTail's "what is the agent doing right
// now" — it stays true through an idle Claude box (between turns, or after a
// Ctrl+C turn-interrupt) and goes false only once the agent's TUI is gone and
// the plain shell prompt has returned.
//
// Used by the renderer poller / Ctrl+C path to clear a manual chip after the
// agent EXITS, in environments where no alt-screen-leave or OSC prompt marker
// arrives (inline-rendering Claude Code v2, "no-flicker" mode). It deliberately
// errs toward TRUE: a false "UI gone" would wrongly clear a live agent, so we
// only return false when NONE of the persistent anchors are present. A live
// agent — working or idle — reliably keeps at least its footer hint line or
// statusline on the bottom rows that the tail covers.
//
// Anchors (CSI/OSC-stripped, whitespace-elastic for Ink cursor-move gaps):
//   Claude Code v2: the footer mode/hint line ("⏵⏵ auto mode on (shift+tab to
//     cycle) · ← for agents", "▶▶ bypass permissions on …", "accept edits
//     on …"), the universal "? for shortcuts" hint, the "← for agents" /
//     "shift+tab to cycle" fragments, and the live launch banner. These are
//     painted by Ink as a pinned bottom region and persist across the whole
//     session, idle or busy.
//   Codex: its boxed banner chrome and the same generic shortcut-hint footer.
//     (Codex also emits alt-screen-leave on exit, so its chip clears via that
//     path too — this detector is mainly the inline-Claude backstop.)
const AGENT_UI_ANCHORS: Record<PublicAgentRuntime, RegExp[]> = {
  claude: [
    // Footer mode + hint line. The mode word varies (auto mode / bypass
    // permissions / accept edits / plan mode) but "(shift+tab to cycle)" and
    // "← for agents" are stable across modes and versions. The double
    // fast-forward glyph leads the line: ⏵⏵ (U+23F5) or ▶▶ (U+25B6).
    /shift\s*\+?\s*tab\s*to\s*cycle/i,
    /←\s*for\s*agents|\bfor\s*agents\b/i,
    /[⏵▶]\s*[⏵▶]\s*(?:auto|bypass|accept|plan)/i,
    // CC 2.1.204+ permission-mode badge (VERIFIED against a live v2.1.204 pty
    // capture, 2026-07-08). This version added a "manual" permission mode that
    // is the NEW DEFAULT, and its idle footer is just "⏸ manual mode on" — a
    // SINGLE pause glyph (⏸ U+23F8), the mode word "manual", and NO
    // "(shift+tab to cycle)" suffix and NO "? for shortcuts" hint. So on a
    // fresh idle pane in the default mode NONE of the glyph / shift+tab /
    // shortcuts anchors above match, agentUiPresent goes false the moment the
    // launch banner scrolls out of the tail, and the poller's absence-reset
    // tears the chip down (with Fix-1 re-detection, itself anchor-based, unable
    // to recover it) — the reported "CLAUDE chip never appears" regression.
    // Match the mode badge's TEXT directly, glyph-independent, across every
    // mode: "⏸ manual mode on", "⏸ plan mode on", "⏵⏵ auto mode on",
    // "⏵⏵ accept edits on (shift+tab to cycle)", "▶▶ bypass permissions on".
    // Inter-word gaps are \s* because Ink encodes them as cursor moves.
    /\b(?:manual|auto|plan)\s*mode\s*on\b/i,
    /\baccept\s*edits\s*on\b/i,
    /\bbypass\s*permissions\s*on\b/i,
    // Universal shortcut hint shown under the idle input box (pre-2.1.204).
    /\?\s*for\s*shortcuts/i,
    // Live launch banner still on screen (early session, before the user has
    // scrolled it away).
    /Claude\s*Code\s*v?\d/,
  ],
  codex: [
    /OpenAI\s*Codex/,
    /\bWorking\s*\((?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+\s*s\s*[·•]\s*esc/i,
    /esc\s*to\s*interrupt/i,
    /Context\s+\d+%\s+(?:used|left)/i,
    /\bgpt-\d+[\w.-]*\s+(?:xhigh|high|medium|low|minimal|default)\b/i,
    /\?\s*for\s*shortcuts/i,
    /ctrl\s*\+?\s*c\s*to\s*(?:quit|exit|interrupt)/i,
  ],
  grok: [
    /\bGrok\s*Build\b/i,
    /\bxAI\s*Grok\b/i,
    /\balways-approve\b/i,
    /\?\s*for\s*shortcuts/i,
    /Shift\s*\+?\s*Tab/,
  ],
  // Pi's footer stats line is painted on every frame, idle or busy; the
  // `(auto)` suffix is absent when auto-compaction is off, so the anchor
  // does not require it.
  pi: [
    PI_FOOTER_CONTEXT_RE,
    PI_HEADER_RE,
  ],
  omp: [/π\s*(?:>|·)\s*⬢/, /⇧⇥\s*to change thinking effort/],
  antigravity: [
    /\bAntigravity\s*CLI\b/,
    /\?\s*for\s*shortcuts/i,
  ],
};

export function agentUiPresent(
  runtime: PublicAgentRuntime,
  tail: string,
): boolean {
  const anchors = AGENT_UI_ANCHORS[runtime];
  if (!anchors) return false;
  const stripped = stripAnsi(tail);
  for (const re of anchors) {
    if (re.test(stripped)) return true;
  }
  return false;
}

// Whether it is SAFE to clear an agent's chip purely because agentUiPresent()
// went false (i.e. anchor-absence alone, with no positive exit signal). This is
// true ONLY for runtimes whose IDLE chrome anchors have been verified against a
// real idle frame — otherwise a false "UI gone" on a live-but-idle agent would
// wrongly kill its chip.
//
//   claude: VERIFIED. The idle footer ("⏵⏵/▶▶ <mode> on (shift+tab to cycle) ·
//           ← for agents", "? for shortcuts", and the CC 2.1.204 "⏸ manual mode
//           on" default) and statusline are captured in the harness
//           (scripts/test-agent-patterns.cjs) from real v2.1.17x/v2.1.181/v2.1.204
//           frames and are reliably last-painted. Claude v2 also renders inline
//           with no alt-screen-leave on Ctrl+C exit, so absence-based detection
//           is the ONLY general backstop — keep it aggressive here. Because this
//           reset is so aggressive, the AGENT_UI_ANCHORS.claude table MUST track
//           every footer shape a new CC version ships: a mode line the anchors
//           miss (as happened when 2.1.204 introduced "manual" mode) makes an
//           idle pane read as "UI gone" and kills its chip a few seconds after
//           boot.
//   codex: NOT VERIFIED. A 2026-06-18 live capture of Codex CLI
//           (v0.125.0 → v0.141.0) confirmed Codex now renders INLINE too (no
//           ESC[?1049h alt-screen enter/leave), but a clean idle-composer frame
//           could not be captured, so its persistent idle hint/footer anchors
//           above are best-effort guesses, not ground truth. If they don't match
//           the real idle composer, an idle Codex would read as "UI gone" and an
//           absence-based reset would clear a LIVE agent's chip after ~1.2s —
//           the exact "chip vanishes while alive" failure. FAIL-SAFE: do NOT let
//           anchor-absence alone clear Codex chips. It still clears
//           promptly via POSITIVE signals (OSC 633/133 prompt markers — present
//           whenever shell integration is loaded — alt-screen-leave if a future
//           build re-enters the alt screen, and pty exit). Worst case without a
//           positive signal is an occasional stuck idle chip (self-healing on
//           the next prompt marker / pty exit), which is strictly better than
//           killing a live agent's chip. Re-enable once a real idle Codex frame
//           is captured and added as a regression test.
const ABSENCE_RESET_SAFE: ReadonlySet<PublicAgentRuntime> = new Set([
  "claude",
]);
export function absenceResetSafe(runtime: PublicAgentRuntime): boolean {
  return ABSENCE_RESET_SAFE.has(runtime);
}
