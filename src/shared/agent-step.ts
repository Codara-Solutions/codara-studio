// What a terminal agent's tool call is doing, in plain words, for the
// Catch-up panel's running row (catch-up.ts). Main makes it from each
// Claude Code PreToolUse hook; the board cleans it again. Kept apart from
// catch-up.ts so the rail's board code does not load the report parser.
// Pure: scripts/test-catch-up.cjs runs it without the app.

const STEP_MAX_CHARS = 90;
const STEP_PATTERN_MAX_CHARS = 40;
// Control and format characters (bidi overrides and isolates, zero-width
// marks, tag characters) and line separators: a step is the agent's input,
// shown on one line exactly as its characters read.
const STEP_UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** One plain line of at most `max` characters, or "" when nothing is left. */
export function agentStepLine(raw: unknown, max = STEP_MAX_CHARS): string {
  if (typeof raw !== "string") return "";
  const chars = Array.from(raw.replace(STEP_UNSAFE_RE, " ").replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : chars.join("");
}

function stepBaseName(file: string): string {
  return file.split(/[\\/]+/).filter(Boolean).pop() ?? "";
}

// A search pattern that is a path ("/srv/app/private/**/*.md") keeps no
// folder: from its first part with a wildcard, else its last part. A
// backslash parts folders in a drive path or a glob written the Windows way;
// in a Grep pattern it is the regex's escape.
function stepPattern(pattern: string, windowsGlob: boolean): string {
  const backslashes = /^[A-Za-z]:\\/.test(pattern) || (windowsGlob && !pattern.includes("/"));
  const parts = pattern.split(backslashes ? /[\\/]/ : /\//);
  if (parts.length < 2) return pattern;
  const wild = parts.findIndex((part) => /[*?[{]/.test(part));
  return wild >= 0 ? parts.slice(wild).join("/") : parts.filter(Boolean).pop() ?? "";
}

function stepHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/**
 * What a tool call is doing, in words made for reading at a glance: a Bash
 * call's own description (never its command, which can hold a path or a
 * secret), a file's base name (never its folder), a search's pattern cut
 * short, a page's host. Null for a call that is a question to the user, not
 * a step of the work.
 */
export function agentStepText(toolName: string, input: unknown): string | null {
  const name = agentStepLine(toolName);
  if (!name || name === "AskUserQuestion" || name === "ExitPlanMode") return null;
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const field = (key: string, max = STEP_MAX_CHARS): string => agentStepLine(args[key], max);
  const file = agentStepLine(stepBaseName(field("file_path", 4096) || field("notebook_path", 4096) || field("path", 4096)));
  let step: string;
  switch (name) {
    case "Bash":
      step = field("description") || "Running a command";
      break;
    case "Agent":
    case "Task": {
      const description = field("description");
      step = description ? `Agent: ${description}` : "Running an agent";
      break;
    }
    case "Read":
      step = file ? `Reading ${file}` : "Reading a file";
      break;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      step = file ? `Editing ${file}` : "Editing a file";
      break;
    case "Write":
      step = file ? `Writing ${file}` : "Writing a file";
      break;
    case "Grep":
    case "Glob": {
      const pattern = agentStepLine(stepPattern(field("pattern", 4096), name === "Glob"), STEP_PATTERN_MAX_CHARS);
      step = pattern ? `Searching for ${pattern}` : "Searching the files";
      break;
    }
    case "WebFetch": {
      const host = agentStepLine(stepHost(field("url", 4096)));
      step = host ? `Reading ${host}` : "Reading a web page";
      break;
    }
    case "WebSearch": {
      const query = field("query");
      step = query ? `Searching the web: ${query}` : "Searching the web";
      break;
    }
    default: {
      // mcp__<server>__<tool>: the tool's own name, in words.
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      const words = mcp ? mcp[2].replace(/[_-]+/g, " ").trim() : "";
      step = words ? `${words[0].toUpperCase()}${words.slice(1)}` : name;
    }
  }
  return agentStepLine(step);
}
