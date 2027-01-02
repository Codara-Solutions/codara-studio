import type { InAppNotificationTone, NotifyKind } from "@shared/types";
import { notifyState } from "@shared/notify-center";

// Per-kind presentation metadata shared by the toast cards and the
// notification center: a short label (center rows), the fallback tone, and
// which glyph the icon chip renders.

// The glyph says what happened, so a state that asks something of the user
// looks the same whatever raised it: "alert" for every needs-you, "cross" for
// every failure. Finished work gets a check. Informational kinds get a glyph for their source.
export type NotifyGlyph = "check" | "alert" | "cross" | "bell" | "commit" | "pr" | "download";

export interface NotifyKindMeta {
  label: string;
  tone: InAppNotificationTone;
  glyph: NotifyGlyph;
}

const FALLBACK_META: NotifyKindMeta = { label: "Notification", tone: "success", glyph: "bell" };

export const NOTIFY_KIND_META: Record<NotifyKind, NotifyKindMeta> = {
  "run.blocked": { label: "Run blocked", tone: "warning", glyph: "alert" },
  "run.complete": { label: "Run finished", tone: "success", glyph: "check" },
  "run.failed": { label: "Run failed", tone: "danger", glyph: "cross" },
  "terminal.agent.needs-input": { label: "Agent needs input", tone: "warning", glyph: "alert" },
  "terminal.agent.done": { label: "Agent finished", tone: "success", glyph: "check" },
  "terminal.agent.failed": { label: "Agent failed", tone: "danger", glyph: "cross" },
  "app.update-ready": { label: "Update ready", tone: "success", glyph: "download" },
  "git.teammate-push": { label: "Teammate pushed", tone: "success", glyph: "commit" },
  "git.pull-request": { label: "Pull request", tone: "success", glyph: "pr" },
  "git.ci-failed": { label: "CI failed", tone: "danger", glyph: "cross" },
  "git.ci-passed": { label: "Checks passed", tone: "success", glyph: "check" },
  "git.actions-approval": { label: "Run awaiting approval", tone: "warning", glyph: "alert" },
  "git.actions-complete": { label: "Actions run finished", tone: "success", glyph: "check" },
  "git.actions-failed": { label: "Actions run failed", tone: "danger", glyph: "cross" },
  "worktree.setup-approval": { label: "Setup needs you", tone: "warning", glyph: "alert" },
  "session.relay": { label: "Message to approve", tone: "warning", glyph: "alert" },
  "session.relay.answered": { label: "Answered from your phone", tone: "success", glyph: "check" },
};

// Tolerates unknown kinds from a persisted history written by a newer build.
export function kindMeta(kind: NotifyKind): NotifyKindMeta {
  return NOTIFY_KIND_META[kind] ?? FALLBACK_META;
}

// The accent color a notification renders with: the toast's left status
// rule, the icon chip tint and border, and the glyph. State comes first,
// and informational kinds (a push, a pull request) use the info blue rather
// than claiming success.
export function accentVar(kind: NotifyKind, tone: InAppNotificationTone): string {
  if (tone === "danger") return "var(--danger)";
  if (tone === "warning") return "var(--warn)";
  if (notifyState(kind) === "info") return "var(--info)";
  return "var(--ok)";
}
