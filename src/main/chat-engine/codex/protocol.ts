/**
 * The part of the `codex app-server` protocol this driver reads and writes,
 * kept by hand from `codex app-server generate-ts --experimental` (0.169.0).
 * Fields the driver ignores are left out; unknown item types, notifications
 * and enum values must stay harmless, because Codex adds them often.
 */

export type RequestId = string | number;

export type UserInput =
  | { type: "text"; text: string; text_elements: unknown[] }
  | { type: "image"; url?: string; fileId?: string }
  | { type: "localImage"; path: string }
  | { type: "skill"; name: string; path: string }
  | { type: "mention"; name: string; path: string };

export type ItemStatus = "inProgress" | "completed" | "failed" | "declined" | "interrupted";

export type CommandAction =
  | { type: "read"; command: string; name: string; path: string }
  | { type: "listFiles"; command: string; path: string | null }
  | { type: "search"; command: string; query: string | null; path: string | null }
  | { type: "unknown"; command: string };

export interface FileUpdateChange {
  path: string;
  kind: { type: "add" } | { type: "delete" } | { type: "update"; move_path: string | null };
  diff: string;
}

export type WebSearchAction =
  | { type: "search"; query: string | null; queries: string[] | null }
  | { type: "openPage"; url: string | null }
  | { type: "findInPage"; url: string | null; pattern: string | null }
  | { type: "other" };

export type CodexItem = { id: string; startedAtMs?: number | null; completedAtMs?: number | null } & (
  | { type: "userMessage"; clientId: string | null; content: UserInput[] }
  | {
      type: "agentMessage"; text: string; delivery?: string | null;
      questions?: { title: string; options: string[] | null }[] | null;
    }
  | { type: "plan"; text: string }
  | { type: "reasoning"; summary: string[]; content: string[] }
  | {
      type: "commandExecution"; command: string; cwd: string; processId: string | null; source: string;
      status: ItemStatus; commandActions: CommandAction[]; aggregatedOutput: string | null; exitCode: number | null;
    }
  | { type: "fileChange"; changes: FileUpdateChange[]; status: ItemStatus }
  | {
      type: "mcpToolCall"; server: string; tool: string; status: ItemStatus; arguments: unknown;
      appContext?: { resourceUri: string | null } | null;
      mcpAppResourceUri?: string;
      mcpAppUi?: { resourceUri: string } | null;
      result: { content: unknown[]; structuredContent: unknown; _meta: unknown } | null;
      error: { message: string } | null;
    }
  | {
      type: "dynamicToolCall"; namespace: string | null; tool: string; arguments: unknown; status: ItemStatus;
      contentItems: { type: string; text?: string }[] | null; success: boolean | null;
    }
  | {
      type: "collabAgentToolCall"; tool: string; status: ItemStatus; senderThreadId: string;
      receiverThreadIds: string[]; prompt: string | null; model: string | null; reasoningEffort?: string | null;
      agentsStates: Record<string, { status: string; message: string | null } | undefined>;
    }
  | { type: "subAgentActivity"; kind: string; agentThreadId: string; agentPath: string; model?: string | null; reasoningEffort?: string | null }
  | { type: "webSearch"; query: string; action: WebSearchAction | null }
  | { type: "imageView"; path: string }
  | { type: "sleep"; durationMs: number }
  | { type: "imageGeneration"; status: string; revisedPrompt: string | null; savedPath?: string; failure: unknown }
  | { type: "enteredReviewMode"; review: string }
  | { type: "exitedReviewMode"; review: string }
  | { type: "contextCompaction" }
);

export type CodexItemOf<T extends CodexItem["type"]> = Extract<CodexItem, { type: T }>;

export type CodexErrorInfo = string | Record<string, unknown> | null;

export interface TurnError {
  message: string;
  codexErrorInfo: CodexErrorInfo;
  additionalDetails: string | null;
}

export interface CodexTurn {
  id: string;
  items: CodexItem[];
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error: TurnError | null;
  /** Seconds. */
  startedAt: number | null;
  completedAt: number | null;
}

export interface TurnsPage { data: CodexTurn[]; nextCursor: string | null }

export interface CodexThread {
  id: string;
  parentThreadId?: string | null;
  historyMode?: string;
  name: string | null;
  turns: CodexTurn[];
}

export type ApprovalPolicy = string | { granular: Record<string, boolean> };

export type SandboxPolicy = { type: string } & Record<string, unknown>;

/** What `thread/start`, `thread/resume` and `thread/fork` answer. */
export interface ThreadOpened {
  thread: CodexThread;
  model: string;
  serviceTier: string | null;
  approvalPolicy: ApprovalPolicy;
  approvalsReviewer: string;
  sandbox: SandboxPolicy;
  reasoningEffort: string | null;
  collaborationMode?: { mode: string } | null;
  initialTurnsPage?: TurnsPage | null;
}

export interface ThreadSettings {
  approvalPolicy: ApprovalPolicy;
  approvalsReviewer: string;
  sandboxPolicy: SandboxPolicy;
  model: string;
  serviceTier: string | null;
  effort: string | null;
  collaborationMode?: { mode: string } | null;
}

export interface CodexModel {
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
  inputModalities: string[];
  serviceTiers?: { id: string; name: string }[];
  isDefault: boolean;
}

export interface CodexSkill {
  name: string;
  description: string;
  shortDescription?: string;
  interface?: { shortDescription?: string };
  path: string;
  scope: string;
  enabled: boolean;
}

export interface RateLimitWindow { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null }

export interface RateLimitSnapshot {
  limitId?: string | null;
  planType?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  individualLimit?: { remainingPercent: number; resetsAt: number } | null;
}

export interface RateLimitsRead {
  rateLimits: RateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, RateLimitSnapshot | undefined> | null;
}

interface TokenBreakdown { totalTokens: number; inputTokens: number; outputTokens: number }

export interface TokenUsage { total: TokenBreakdown; last: TokenBreakdown; modelContextWindow: number | null }

export type CommandDecision =
  | "accept" | "acceptForSession" | "decline" | "cancel"
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: { host: string; action: "allow" | "deny" } } };

interface RequestBase { threadId: string; turnId: string; itemId: string; reason?: string | null }

export interface CommandApproval extends RequestBase {
  kind?: string;
  command?: string | null;
  cwd?: string | null;
  networkApprovalContext?: { host: string; protocol: string } | null;
  availableDecisions?: CommandDecision[] | null;
  additionalPermissions?: PermissionProfile | null;
}

export interface FileChangeApproval extends RequestBase { grantRoot?: string | null }

export type FileSystemPath =
  | { type: "path"; path: string }
  | { type: "glob_pattern"; pattern: string }
  | { type: "special"; value: { kind: string; path?: string; subpath?: string | null } };

export interface PermissionProfile {
  network: { enabled: boolean | null } | null;
  fileSystem: {
    read: string[] | null;
    write: string[] | null;
    entries?: { path: FileSystemPath; access: string }[];
  } | null;
}

export interface PermissionsApproval extends RequestBase { cwd: string; permissions: PermissionProfile }

export interface UserInputRequest extends RequestBase {
  questions: {
    id: string; header: string; question: string; isOther: boolean; isSecret: boolean;
    options: { label: string; description: string }[] | null;
  }[];
}

export interface ElicitationRequest {
  threadId: string;
  turnId: string | null;
  serverName: string;
  mode: string;
  _meta?: unknown;
  message?: string;
  requestedSchema?: unknown;
  url?: string;
}
