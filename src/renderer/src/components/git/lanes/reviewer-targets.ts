// A review starts immediately. Drafts cannot promise to submit findings.

import { agentFamilyOf, type AgentFamily } from "@shared/agent-review";
import type { AgentLine } from "@shared/agent-status";
import type { RoutingDestination } from "../../../routing/SelectionRoutingContext";

export interface ReviewerTarget {
  /** "agent-new:<runtime>" or "pane:<id>". */
  id: string;
  kind: "agent-new" | "pane";
  label: string;
  sublabel?: string;
  /** How the findings name it. */
  name: string;
  runtime?: AgentFamily;
  group: "new" | "running";
  disabled?: boolean;
  disabledReason?: string;
}

const RUNTIME_NAMES: Record<AgentFamily, string> = { claude: "Claude Code", codex: "Codex" };

export function reviewerTargets(routing: readonly RoutingDestination[]): ReviewerTarget[] {
  const out: ReviewerTarget[] = (["codex", "claude"] as const).map((runtime) => ({
    id: `agent-new:${runtime}`,
    kind: "agent-new",
    label: `New ${RUNTIME_NAMES[runtime]} reviewer`,
    sublabel: "spends usage",
    name: RUNTIME_NAMES[runtime],
    runtime,
    group: "new",
  }));
  for (const destination of routing) {
    if (destination.kind === "pane" && (destination as RoutingDestination & { agent?: boolean }).agent === true) {
      out.push({
        id: destination.id,
        kind: "pane",
        label: destination.label,
        ...(destination.sublabel ? { sublabel: destination.sublabel } : {}),
        name: destination.label.split("·")[0].trim() || "Agent",
        group: "running",
        ...(destination.disabled ? { disabled: true, disabledReason: destination.disabledReason } : {}),
      });
    }
  }
  return out;
}

export function defaultReviewer(
  targets: readonly ReviewerTarget[],
  writer: string | null | undefined,
  remembered: string | null,
): string | null {
  const family = agentFamilyOf(writer);
  const usable = targets.filter((target) => !target.disabled);
  const kept = usable.find((target) => target.id === remembered);
  if (kept && !(kept.kind === "agent-new" && kept.runtime === family)) return kept.id;
  const other: AgentFamily = family === "codex" ? "claude" : "codex";
  return (usable.find((target) => target.id === `agent-new:${other}`) ?? usable[0])?.id ?? null;
}

/**
 * The agent findings go back to: one in a terminal on this lane, awake, and not
 * the reviewer. `asking`: it waits on a prompt, which a pasted message would answer.
 */
export function findingsWriter(
  agents: readonly AgentLine[],
  reviewerPaneId: string | null | undefined,
): { writer: AgentLine | null; asking: boolean } {
  const writer =
    agents.find((line) => line.key.startsWith("pane:") && line.key !== `pane:${reviewerPaneId ?? ""}` && !line.asleep) ?? null;
  return { writer, asking: Boolean(writer && (writer.ownState ?? writer.state) === "needs-you" && !writer.fromOpenQuestion) };
}

export const REVIEWER_STORAGE_KEY = "codara.sourceControl.lastReviewer";
