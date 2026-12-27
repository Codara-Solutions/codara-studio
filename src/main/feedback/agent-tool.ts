// codara_feedback_send in the running app: who is asking (the caller's agent
// and workspace, never tool JSON), the person's choice for problem reports,
// the question card and the send. The rules are in agent.ts (written feedback)
// and issues.ts (problem reports).

import { DEFAULT_AGENT_REPORT_MODE } from "@shared/agent-reports";
import { workspaceStatusAgentLabel } from "@shared/workspace-status";
import { loadPreferences } from "../preferences-store";
import { loadState } from "../storage";
import { callerWorkspace } from "../preview-tools/workspace-status";
import type { PreviewToolHost } from "../preview-tools/types";
import { agentSendFeedback, FEEDBACK_ASK_TIMEOUT_MS } from "./agent";
import { feedbackAsks } from "./asks";
import { feedbackStore, sendStudioFeedback } from "./service";
import { reportStudioIssue } from "./issues";

/** Who is asking, as a question card names them: never from tool JSON. */
export async function feedbackCaller(
  params: Record<string, unknown>,
  host: PreviewToolHost,
  tool: string,
): Promise<{ agent: string; workspaceName: string | null }> {
  const client = typeof params.callerClient === "string" ? params.callerClient : "";
  const located = await callerWorkspace(params, host, tool);
  // An agent started outside Codara still asks; it has no workspace to name.
  if ("refusal" in located) return { agent: workspaceStatusAgentLabel(client), workspaceName: null };
  const workspace = (await loadState()).workspaces.find((entry) => entry.id === located.workspaceId);
  return { agent: located.by.label, workspaceName: workspace?.name ?? null };
}

export function runAgentFeedbackSend(params: Record<string, unknown>, host: PreviewToolHost): Promise<Record<string, unknown>> {
  if (params.area !== undefined || params.issue !== undefined || params.affected !== undefined || params.summary !== undefined) {
    return reportStudioIssue(params, {
      store: feedbackStore(),
      mode: async () => (await loadPreferences()).agentProblemReports ?? DEFAULT_AGENT_REPORT_MODE,
      ask: async (message, onShown) => {
        const { agent, workspaceName } = await feedbackCaller(params, host, "codara_feedback_send");
        return feedbackAsks().ask(
          { action: "send", agent, workspaceName, kind: "other", message, problemReport: true },
          { timeoutMs: FEEDBACK_ASK_TIMEOUT_MS, signal: host.signal, onShown },
        );
      },
      send: (message) => sendStudioFeedback({ kind: "other", message, contact: null }, "agent"),
      signal: host.signal,
    });
  }
  return agentSendFeedback(params, {
    caller: () => feedbackCaller(params, host, "codara_feedback_send"),
    ask: (request, signal) => feedbackAsks().ask(request, { timeoutMs: FEEDBACK_ASK_TIMEOUT_MS, signal }),
    send: (draft) => sendStudioFeedback({ ...draft, contact: null }, "agent"),
    signal: host.signal,
  });
}
