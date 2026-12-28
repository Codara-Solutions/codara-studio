import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { validSessionModel, type AgentSessionRuntime } from "../shared/agent-sessions";
import { piSessionModelRefusal } from "../shared/pi-session-account";
import type { AgentEffortLevel } from "../shared/types";
import { codexCliManagedProfilePaths } from "./orchestration/codex-cli-account-profiles";
import { grokCliManagedProfilePaths } from "./orchestration/grok-cli-account-profiles";
import { isClaudeCliManagedProfileId } from "./orchestration/claude-cli-profile-ids";
import { nativeClaudeProfileStore } from "./orchestration/native-claude-profile-runtime";
import { nativeCodexProfileStore } from "./orchestration/native-codex-profile-runtime";
import { nativeGrokProfileStore } from "./orchestration/native-grok-profile-runtime";
import { piAgentDir } from "./pi-session-tracker";
import { ompAgentDir } from "./omp-session-paths";
import { loadPreferences } from "./preferences-store";
import { antigravityCliDir } from "./session-search/antigravity-summaries";

const MAX_CONFIG_BYTES = 1024 * 1024;
type Defaults = { model?: string; effort?: AgentEffortLevel; permissionMode?: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function readConfig(path: string): Promise<Record<string, unknown>> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error("Invalid config file");
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await file.read(buffer, offset, stat.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const text = buffer.toString("utf8", 0, offset).replace(/^\uFEFF/, "");
    if (/\.ya?ml$/.test(path)) return record(parseYaml(text, { logLevel: "silent" }));
    return record(path.endsWith(".toml") ? parseToml(text) : JSON.parse(text));
  } finally {
    await file.close();
  }
}

export async function nativeHome(runtime: "claude" | "codex" | "grok"): Promise<string> {
  const store = runtime === "claude" ? nativeClaudeProfileStore
    : runtime === "codex" ? nativeCodexProfileStore : nativeGrokProfileStore;
  // The launch resolver provisions directories and reconciles credentials.
  // Looking at the picker should only read the account selection.
  const snapshot = await readConfig(store.filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return { defaultProfileId: "personal" };
    throw error;
  });
  const id = snapshot.defaultProfileId;
  if (id === "personal") return "personalConfigDir" in store ? store.personalConfigDir : store.personalHomeDir;
  if (typeof id !== "string" || !("profiles" in snapshot) || !Array.isArray(snapshot.profiles) ||
      !snapshot.profiles.some(row => record(row).id === id)) throw new Error("Invalid active profile");
  if (runtime === "codex") return codexCliManagedProfilePaths(store.rootDir, id).homeDir;
  if (runtime === "grok") return grokCliManagedProfilePaths(store.rootDir, id).homeDir;
  if (!isClaudeCliManagedProfileId(id)) throw new Error("Invalid Claude profile");
  return nativeClaudeProfileStore.liveConfigDir;
}

function defaults(runtime: AgentSessionRuntime, model: unknown, effort?: unknown): Defaults {
  const result: Defaults = {};
  // agy saves the model's display name, including spaces and parentheses.
  if (typeof model === "string" && (validSessionModel(runtime, model) ||
      (runtime === "antigravity" && /^[\w][\w .+()[\]/:-]{0,127}$/.test(model)))) result.model = model;
  if (effort === "minimal" || effort === "low" || effort === "medium" || effort === "high" ||
      effort === "xhigh" || effort === "max") result.effort = effort;
  return result;
}

export async function readDelegateDefaults(runtime: AgentSessionRuntime): Promise<Defaults> {
  try {
    if (runtime === "omp") {
      const dir = ompAgentDir();
      const settings = await readConfig(join(dir, "config.yml")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return readConfig(join(dir, "config.yaml"));
      });
      return defaults(runtime, record(settings.modelRoles).default, settings.defaultThinkingLevel);
    }
    if (runtime === "antigravity") {
      const settings = await readConfig(join(antigravityCliDir(), "settings.json"));
      // /effort persists the selected model variant, for example "Gemini 4 Neon (XHigh)".
      const tier = typeof settings.model === "string"
        ? / \((low|medium|high|xhigh|max)\)$/i.exec(settings.model)?.[1].toLowerCase() : undefined;
      return defaults(runtime, settings.model, tier);
    }
    if (runtime === "pi") {
      if (piSessionModelRefusal((await loadPreferences()).piSessionProfileId)) return {};
      const settings = await readConfig(join(piAgentDir(), "settings.json"));
      const model = typeof settings.defaultProvider === "string" && typeof settings.defaultModel === "string"
        ? settings.defaultProvider + "/" + settings.defaultModel : undefined;
      const perModel = model ? record(settings.modelThinkingLevels)[model] : undefined;
      return defaults(runtime, model, perModel ?? settings.defaultThinkingLevel);
    }
    const home = await nativeHome(runtime);
    if (runtime === "claude") {
      const settings = await readConfig(join(home, "settings.json")).catch(() => ({} as Record<string, unknown>));
      const mode = record(settings.permissions).defaultMode;
      return {
        ...defaults(runtime, process.env.ANTHROPIC_MODEL ?? settings.model, process.env.CLAUDE_CODE_EFFORT_LEVEL ?? settings.effortLevel),
        // Claude's own name for asking first, and an older one.
        ...(typeof mode === "string" && /^[a-zA-Z]{1,40}$/.test(mode) ? { permissionMode: mode === "manual" ? "default" : mode } : {}),
      };
    }
    const config = await readConfig(join(home, "config.toml"));
    if (runtime === "grok") return defaults(runtime, record(config.models).default);
    const profile = typeof config.profile === "string" ? record(record(config.profiles)[config.profile]) : {};
    return defaults(runtime, profile.model ?? config.model, profile.model_reasoning_effort ?? config.model_reasoning_effort);
  } catch {
    // Config parse errors can include the source line, including credentials.
    return {};
  }
}
