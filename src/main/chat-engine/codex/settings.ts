// Permission presets follow T3 Code (codexRuntimeModeTurnDefaults in
// CodexAdapter.ts), MIT, (c) T3 Tools Inc.
import type { ChatModel, ChatPermissionMode, ChatSettings } from "@shared/chat-engine";
import type { ApprovalPolicy, CodexModel, SandboxPolicy, ThreadSettings } from "./protocol";

export interface Permissions { approvalPolicy: ApprovalPolicy; approvalsReviewer: string; sandboxPolicy: SandboxPolicy }

export const PERMISSION_MODES: ChatPermissionMode[] = [
  { id: "read-only", label: "Read only", description: "Asks before it edits files or uses the internet." },
  { id: "auto", label: "Default", description: "Works in the project. Asks before anything outside it." },
  { id: "auto-review", label: "Approve for me", description: "Like Default, but Codex reviews its own requests and asks only when unsure." },
  { id: "plan", label: "Plan", description: "Explores and proposes a plan before it changes anything." },
  { id: "full-access", label: "Full access", description: "Edits any file and uses the internet without asking.", dangerous: true },
];

export const CUSTOM_MODE: ChatPermissionMode = {
  id: "custom", label: "Your Codex settings", description: "The permissions in your config.toml.",
};

const WORKSPACE: SandboxPolicy = {
  type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
};

// "never" would also reject an MCP server's own questions before Chat sees them.
const NO_PROMPTS: ApprovalPolicy = {
  granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false },
};

/** `initial` is what the user's config gave the thread; its folders and network choice are kept. */
export function permissionsFor(mode: string, initial: Permissions): Permissions | null {
  const workspace = initial.sandboxPolicy.type === "workspaceWrite" ? initial.sandboxPolicy : WORKSPACE;
  const asking = (approvalsReviewer: string, sandboxPolicy: SandboxPolicy): Permissions => ({ approvalPolicy: "on-request", approvalsReviewer, sandboxPolicy });
  switch (mode) {
    case "read-only":
    case "plan": return asking("user", { type: "readOnly", networkAccess: false });
    case "auto": return asking("user", workspace);
    case "auto-review": return asking("auto_review", workspace);
    case "full-access": return { approvalPolicy: NO_PROMPTS, approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } };
    case "custom": return initial;
    default: return null;
  }
}

export function modeOf({ approvalPolicy, approvalsReviewer, sandboxPolicy }: Permissions, plan: boolean): string {
  if (plan) return "plan";
  const silent = approvalPolicy === "never" || (typeof approvalPolicy === "object" && approvalPolicy.granular.sandbox_approval === false);
  if (silent) return sandboxPolicy.type === "dangerFullAccess" ? "full-access" : "custom";
  if (approvalPolicy !== "on-request") return "custom";
  if (sandboxPolicy.type === "readOnly") return approvalsReviewer === "user" ? "read-only" : "custom";
  if (sandboxPolicy.type !== "workspaceWrite") return "custom";
  return approvalsReviewer === "user" ? "auto" : "auto-review";
}

const fastTier = (model: CodexModel | undefined) =>
  model?.serviceTiers?.find(tier => tier.id === "priority" || tier.id === "fast" || tier.name.toLowerCase() === "fast")?.id;

/** Codex reads a missing tier as its own default; "default" is standard speed. */
export function serviceTierFor(model: CodexModel | undefined, fast: boolean): string {
  return fast ? fastTier(model) ?? "default" : "default";
}

export function chatSettings(settings: ThreadSettings, models: CodexModel[]): ChatSettings {
  const model = models.find(entry => entry.model === settings.model);
  const effort = settings.effort ?? model?.defaultReasoningEffort;
  return {
    model: settings.model,
    ...(effort ? { effort } : {}),
    fastMode: settings.serviceTier !== null && (settings.serviceTier === fastTier(model) || settings.serviceTier === "fast"),
    permissionMode: modeOf(settings, settings.collaborationMode?.mode === "plan"),
  };
}

const EFFORT_LABELS: Record<string, string> = { xhigh: "Extra high" };

export function chatModels(models: CodexModel[], current: string): ChatModel[] {
  const shown = models.filter(model => !model.hidden || model.model === current).map((model): ChatModel => ({
    id: model.model, label: model.displayName || model.model,
    ...(model.description ? { description: model.description } : {}),
    efforts: model.supportedReasoningEfforts.map(({ reasoningEffort: id }) => ({ id, label: EFFORT_LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1) })),
    defaultEffort: model.defaultReasoningEffort,
    fastMode: fastTier(model) !== undefined,
    images: model.inputModalities.includes("image"),
    ...(model.isDefault ? { isDefault: true } : {}),
  }));
  // A model named only in config.toml still has to appear as the chosen one.
  return shown.some(model => model.id === current) ? shown : [{ id: current, label: current, efforts: [] }, ...shown];
}
