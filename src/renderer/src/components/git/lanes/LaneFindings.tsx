import React, { useState } from "react";
import { AGENT_REVIEW_SEVERITY_LABELS, formatReviewFindings, type AgentReviewState } from "@shared/agent-review";
import type { AgentLine } from "@shared/agent-status";
import type { SourceLane } from "@shared/source-lanes";
import { unwrapIpcError } from "../../../lib/ipc-error";
import { emitLocalToast } from "../../../notifications/local-toast";
import { splitPath } from "../git-ui";
import { rememberRepo, writeView } from "../sourceControlMemory";
import { openLaneFile } from "./lane-file-open";
import { findingsWriter } from "./reviewer-targets";

// What a reviewer found, listed under its lane: each row opens the file, and
// one button hands them all to the agent that wrote the change.

async function copy(text: string, title: string, body: string): Promise<void> {
  try {
    await window.spark.clipboard.writeText(text);
    emitLocalToast(title, body);
  } catch (cause) {
    emitLocalToast("Could not copy the findings", unwrapIpcError(cause), "danger");
  }
}

async function handOver(text: string, writer: AgentLine | null): Promise<void> {
  if (!writer) {
    await copy(text, "Findings copied", "Paste them to the agent you want to fix them.");
    return;
  }
  try {
    await window.spark.agentDelivery.deliver({
      // The pane's own workspace, which is not the lane's when the agent was started elsewhere.
      workspaceId: writer.workspaceId,
      target: { kind: "pane", paneId: writer.key.slice("pane:".length) },
      text,
      submit: true,
      source: "review",
    });
    emitLocalToast(`Sent to ${writer.name}`, "It has the findings.");
  } catch (cause) {
    await copy(text, `Could not send to ${writer.name}`, `${unwrapIpcError(cause)} The findings are copied instead.`);
  }
}

export default function LaneFindings({ lane, review }: { lane: SourceLane; review: AgentReviewState }): React.ReactElement {
  const [sending, setSending] = useState(false);
  const findings = review.findings ?? [];
  const { writer, asking } = findingsWriter(lane.agents, review.reviewerPaneId);
  const workspaceId = lane.workspaceId!;
  return (
    <div className="lane-findings" data-testid="source-lane-findings-list">
      {findings.map((finding, index) => {
        const { dir, name } = splitPath(finding.path);
        return (
          <button
            key={index}
            type="button"
            className="lane-finding"
            data-testid="source-lane-finding"
            title={`${finding.path}${finding.line ? `:${finding.line}` : ""}\n${finding.text}`}
            onClick={() => {
              // Opening it can switch to the lane's workspace: this list is there too.
              writeView(lane.path, "tree");
              rememberRepo(lane.path, { openRow: lane.branch ? `branch:${lane.branch}` : `checkout:${lane.id}` });
              void openLaneFile({ workspaceId, path: lane.path }, finding.path, { line: finding.line });
            }}
          >
            <span className="lane-finding-head">
              <span className="lane-finding-place">
                {name}
                {finding.line ? `:${finding.line}` : ""}
                {dir ? <span className="lane-file-dir">{dir}</span> : null}
              </span>
              <span className="lane-finding-severity" data-severity={finding.severity}>
                {AGENT_REVIEW_SEVERITY_LABELS[finding.severity]}
              </span>
            </span>
            <span className="lane-finding-text">{finding.text}</span>
          </button>
        );
      })}
      <button
        type="button"
        className="tree-do is-main lane-findings-send"
        data-testid="source-lane-findings-send"
        disabled={sending || asking}
        title={
          asking
            ? `${writer!.name} is waiting for your answer. Answer it first.`
            : writer
              ? `Send every finding to ${writer.name}`
              : "No agent that wrote this is running. Copy every finding."
        }
        onClick={() => {
          setSending(true);
          void handOver(formatReviewFindings(findings, { reviewer: review.reviewer, root: lane.path }), writer).finally(() => setSending(false));
        }}
      >
        {writer ? `Send to ${writer.name}` : "Copy findings"}
      </button>
    </div>
  );
}
