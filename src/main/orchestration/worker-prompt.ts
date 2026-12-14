// Worker prompt building.
//
// renderWorkerPrompt is the entry point: it dispatches to the implementation
// or verifier prompt renderer, each of which assembles the markdown launch
// prompt from the task/step/run context plus synced MCP-skill, peer-comms,
// runtime-delegation, and UI-quality guidance blocks. readWorkerPromptForLaunch
// reads the prepared prompt.md back at launch time. shouldUsePeerComms (who is
// in the step's opt-in group chat) and shouldProvisionWorkerMailbox (who has a
// mailbox at all, so Cora can steer them) gate the peer artifacts both here and
// at the launch/registry sites in run-store.
// Extracted from run-store.ts (move-only).

import { promises as fs } from "node:fs";
import type {
  AppSettings,
  RunState,
  StepState,
  PriorVerifierRound,
  WorkerArtifactPaths,
  WorkerHandoffArtifact,
  WorkerTask,
} from "@shared/types";
import { effectiveChatMode } from "@shared/chat-policy";
import { DEFAULT_MANAGER_PROMPT_PROFILE, loadManagerPromptProfile } from "./prompt-profile";
import { renderAgentSyncPromptLines } from "../agent-sync";
import { isSparkPreviewMcpAvailable } from "../mcp-installer";
import {
  renderRunProjectPolicy,
  runProjectPolicyMode,
} from "./project-policy";
import { formatCoraMemoryForWorker } from "./cora-memory";

export async function readWorkerPromptForLaunch(paths: WorkerArtifactPaths): Promise<string> {
  try {
    return await fs.readFile(paths.promptMd, "utf8");
  } catch {
    return [
      "You are a Cora worker. The prepared prompt could not be read at launch.",
      `Read it now: ${paths.promptMd}`,
      `Then complete the task and write the final JSON report to ${paths.finalReportJson}.`,
    ].join("\n");
  }
}

export function renderWorkerPrompt({
  cwd,
  run,
  step,
  task,
  paths,
  settings,
  priorHandoffs,
  priorVerifierRound,
}: {
  cwd: string;
  run: RunState;
  step?: StepState;
  task: WorkerTask;
  paths: WorkerArtifactPaths;
  settings: AppSettings;
  /** Reusable artifacts earlier attempts in this run left behind. */
  priorHandoffs?: WorkerHandoffArtifact[];
  /** Verifier-class tasks only: what the previous verifier round already settled. */
  priorVerifierRound?: PriorVerifierRound | null;
}): string {
  if (task.workflowCall) return renderWorkflowAgentPrompt({ cwd, run, task, paths });
  if (task.taskClass === "verifier") {
    return renderVerifierWorkerPrompt({ cwd, run, step, task, paths, settings, priorHandoffs, priorVerifierRound });
  }
  return renderImplementationWorkerPrompt({ cwd, run, step, task, paths, settings, priorHandoffs });
}

/**
 * Hand a worker the work its predecessors already did, instead of letting it
 * pay to rediscover it. Rendered high in the prompt, right after the task, so
 * it is read before any plan of attack is formed.
 */
function renderPriorHandoffSection(priorHandoffs: WorkerHandoffArtifact[] | undefined): string[] {
  if (!priorHandoffs?.length) return [];
  const lines = [
    "",
    "## WORK ALREADY DONE FOR YOU",
    "Earlier attempts in this run left these artifacts on disk on purpose. INSPECT THEM BEFORE PLANNING: they usually contain the expensive part (a validated dry run, a computed mapping, a scratch harness) and re-deriving that from scratch is pure waste. Verify an artifact still matches the current tree before you rely on it, and say in your report which ones you reused.",
  ];
  for (const artifact of priorHandoffs) {
    lines.push(`- ${artifact.path}`, `    what: ${artifact.description}`, `    reuse: ${artifact.reuse}`);
  }
  return lines;
}

/**
 * The memory a worker prompt carries, also re-sent after a worker compaction.
 * A workflow agent gets none, before or after a compaction: its prompt is its
 * whole input, and a resumed run trusts a cached answer to the same prompt.
 */
export function workerMemoryContext(
  run: RunState,
  task: Pick<WorkerTask, "title" | "description" | "workflowCall">,
): string | null {
  if (run.automationId || task.workflowCall) return null;
  return formatCoraMemoryForWorker(run.workspaceId, run.coraProfileId, `${task.title}\n${task.description}`);
}

function renderWorkerMemorySection(run: RunState, task: WorkerTask): string[] {
  const memory = workerMemoryContext(run, task);
  if (!memory) return [];
  return [
    "",
    run.executionMode === "direct" ? "## CORA MEMORY" : "## READ-ONLY CORA CONTEXT",
    memory,
    run.executionMode === "direct"
      ? "Follow these preferences. When the user corrects you or states a lasting preference, save it right away with codara_remember (global for the user's preferences, workspace for this repository). Do not edit memory files directly."
      : "Follow these preferences. Do not edit these memory files. Put durable new lessons in the final report's `lessons` field so Cora can curate them.",
  ];
}

/**
 * Scope a re-verification to the delta instead of the whole surface.
 *
 * A verifier that re-derives claims a previous verifier already settled is the
 * most expensive way to learn nothing, and the freshness invariant guarantees
 * one runs after every corrective edit however small. The named changed-file
 * list is what keeps this honest: "take the rest as established" is only safe
 * because the verifier is told exactly what moved and must re-check anything
 * those files could plausibly reach.
 */
function renderPriorVerifierRoundSection(round: PriorVerifierRound | null | undefined): string[] {
  if (!round?.established.length) return [];
  const lines = [
    "",
    "## ALREADY SETTLED BY THE PREVIOUS VERIFIER",
    `A verifier ran over this work at ${round.verifiedAt} and returned ${round.confidence}. It settled the claims below against the tree as it stood then.`,
    round.changedSince.length
      ? `Everything an implementation has touched since that verdict:\n${round.changedSince.map((file) => `- ${file}`).join("\n")}`
      : "No implementation reported a file change since that verdict.",
    "",
    "Settled claims, do NOT re-derive these from scratch:",
    ...round.established.map((claim) => `- ${claim}`),
    "",
    "Re-check a settled claim ONLY when one of the changed files above could plausibly affect it. When you do, say which claim and which file made you look. Carry every claim you did not re-check into your own atomic_claims with verdict `verified` and evidence naming this prior round, so the ledger stays complete without being re-earned.",
  ];
  if (round.outstanding.length) {
    lines.push(
      "",
      "These it could NOT settle. They are the point of your turn, spend it here:",
      ...round.outstanding.map((item) => `- [${item.verdict}] ${item.claim}\n    prior evidence: ${item.evidence}`),
    );
  } else {
    lines.push(
      "",
      "It left nothing unsettled, so your turn is about the changes since: what they broke, what they left half-done, and whether they mean what they claim.",
    );
  }
  return lines;
}

function taskContextText(step: StepState | undefined, task: WorkerTask): string {
  return [
    task.title,
    task.description,
    task.taskClass ?? "",
    step?.title ?? "",
    step?.goal ?? "",
    ...(step?.acceptanceCriteria ?? []),
    ...(task.expectedOutputs ?? []),
    ...(task.verificationCommands ?? []),
  ].join("\n");
}

const COORDINATOR_ONLY_ACCEPTANCE = new Set([
  "all spawned worker tasks complete.",
  "the selected worker tasks complete and report final evidence.",
  "the direct worker completed the instruction and reported its real results in final-report.json.",
]);

function workerAcceptanceCriteria(step: StepState | undefined): string[] {
  return (step?.acceptanceCriteria ?? []).filter(
    (criterion) => !COORDINATOR_ONLY_ACCEPTANCE.has(criterion.trim().toLowerCase()),
  );
}

function shouldOfferRuntimeDelegation(step: StepState | undefined, task: WorkerTask): boolean {
  const text = taskContextText(step, task);
  if (/\b(subagent|sub-agent|delegate|delegation|agent team|worktree|parallel probes?|independent probes?)\b/i.test(text)) {
    return true;
  }
  if (/\b(recon|explor|investigat|triage|large files?|logs?|summari[sz]e|second opinion|independent review)\b/i.test(text)) {
    return true;
  }
  if (task.taskClass === "verifier") {
    return task.verificationCommands.length > 2 || /\b(complex|subtle|broad|cross-module|multi-file)\b/i.test(text);
  }
  return false;
}

function shouldRenderAgentSyncPromptLines(step: StepState | undefined, task: WorkerTask): boolean {
  return /\b(mcp|skill|spark[- ]preview|preview|playwright|browser|screenshot|web search|github|figma|notion|railway|runpod|openai docs|image|vision|pdf|spreadsheet|presentation|document)\b/i.test(
    taskContextText(step, task),
  );
}

// True when this task runs inside a real parallel batch: a step exists, the
// task may run alongside siblings, and at least one sibling (created or merely
// planned) actually exists. The shared precondition of both mailbox gates
// below: a mailbox with exactly one participant is furniture.
function runsInParallelBatch(
  run: RunState,
  step: StepState | undefined,
  task: WorkerTask,
): boolean {
  if (!step || !task.canRunParallel) return false;
  // Best-of-N plan-council candidates are DELIBERATELY independent, their
  // prompt promises N independent planners, so cross-candidate mailbox chatter
  // would converge the drafts and defeat the council. No mailbox for them.
  if (task.councilGroupId !== undefined) return false;
  const peerTasks = run.workerTasks.filter((item) => item.stepId === task.stepId && item.id !== task.id);
  const plannedPeerCount = Math.max(0, (step.plannedAgents?.length ?? 0) - 1);
  return peerTasks.length + plannedPeerCount > 0;
}

// PEER-GROUP MEMBERSHIP. Opt-in per worker since the group chat stopped being
// automatic: only workers the manager explicitly flagged `peers` are in the
// step's chat, and only they can peer_send to each other. This is what
// prepareWorkerTask persists as task.peerComms, what the registry roster is
// restricted to, what draws the peers wires in the run graph, and what selects
// the coordinate-with-your-peers prompt block.
//
// It is NOT what decides whether a worker has a mailbox at all, see
// shouldProvisionWorkerMailbox. Cora must be able to steer every worker she
// spawned, flagged or not, so the manager channel outlives this gate.
export function shouldUsePeerComms(
  run: RunState,
  step: StepState | undefined,
  task: WorkerTask,
): boolean {
  if (!runsInParallelBatch(run, step, task)) return false;
  // Default OFF. An unflagged worker is exactly as independent as an isolated
  // one where peer traffic is concerned; it simply did not have to say so.
  if (task.peers !== true) return false;
  // Hard opt-out, and it beats an explicit `peers: true`: a worker asked to be
  // both independent and chatty is a contradiction, and honouring independence
  // is the half that cannot be undone by a model reading the prompt wrong.
  if (task.isolated === true) return false;
  return true;
}

// MAILBOX PROVISIONING. Broader than group membership on purpose: the manager
// channel (codara_message_workers / codara_check_messages / the wait_for_workers
// drain) rides the same on-disk artifacts as peer traffic, so gating the
// artifacts on group membership would silently make every unflagged worker,
// i.e. the default, unsteerable. Group membership decides who a worker may
// talk to; this decides whether the mailbox exists.
//
// The manager-reader condition is the same one that has always applied to
// isolated workers: with nobody reading the manager inbox (fan-out, council,
// loom, non-execute autopilot) a non-member's mailbox has no counterparty at
// all, so provisioning one would only re-offer the peer traffic the caller
// declined.
export function shouldProvisionWorkerMailbox(
  run: RunState,
  step: StepState | undefined,
  task: WorkerTask,
): boolean {
  if (!runsInParallelBatch(run, step, task)) return false;
  if (shouldUsePeerComms(run, step, task)) return true;
  return managerInboxIsRead(run);
}

// Pi-harness workers load resources/pi-cora/worker.ts, which registers the
// codara-studio bridge tools (preview/terminal/whiteboard-read, plus the
// automation lifecycle pair for loom workers) in-process, no CLI config file
// involved. Automation runs use the same harness.
function usesPiWorkerHarness(task: WorkerTask): boolean {
  return (
    task.runtimePreference === "claude" ||
    task.runtimePreference === "codex" ||
    task.runtimePreference === "grok"
  );
}

// Transport-aware availability of the codara-studio preview/terminal tools.
// Pi-harness workers register the tools in-process, so they always have
// them. Promising tools a worker does not have, or hiding tools it does, is
// what makes verifiers hedge.
function sparkPreviewToolsAvailable(
  run: RunState,
  task: WorkerTask,
  cwd: string,
): boolean {
  if (usesPiWorkerHarness(task)) return true;
  // Structured automation workers always get the tools regardless of config
  // files: claude via the SDK's injected mcpServers entry, codex because
  // runCodexWorker force-installs the codara-studio entry and launches with
  // SPARK_MCP_MODE=worker.
  if (
    run.executionMode === "direct" &&
    Boolean(run.automationId) &&
    (task.runtimePreference === "claude" ||
      task.runtimePreference === "codex" ||
      task.runtimePreference === "grok")
  ) {
    return true;
  }
  return isSparkPreviewMcpAvailable({ cwd });
}

// Only the Pi harness loads the vendored pi-web-search extension, so only
// those workers are told the tool exists.
function renderWebResearchGuidance(
  task: WorkerTask,
  // Search quota is shared across the whole parallel batch, so the 429 heads-up
  // below only makes sense when the mailbox actually exists.
  peerCommsAvailable: boolean,
): string[] {
  const text = `${task.title}\n${task.description}`;
  if (
    !usesPiWorkerHarness(task) ||
    /\b(?:offline|no web|without web|web (?:search|access).{0,24}(?:forbidden|not permitted|cannot help))\b/i.test(text) ||
    !/\b(?:web research|search the web|internet research|online sources?|current events?|latest information|cite sources?|source urls?)\b/i.test(text)
  ) {
    return [];
  }
  return [
    "- Use `web_search`, then `deep_search` or a named public feed/API if needed. Cite the URLs in `proof[]`; never open a GUI browser.",
    ...(peerCommsAvailable
      ? [
          "- Search quota is shared. If rate-limited, notify peers once and switch sources.",
        ]
      : []),
    "- NEVER copy the user's real credentials anywhere, for any reason. Do not copy an auth file, token, cookie jar, or keychain export (`~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.aws`, `~/.ssh`, and anything like them) into a sandbox home, a temp directory, a worktree, or the workspace, and never point a CLI at a copied credential directory. Refresh tokens ROTATE: the moment the sandboxed tool refreshes, the user's real login is dead and they are signed out of an account they were using. If the task needs a logged in CLI, report that in `risks[]` and finish what you can without it.",
  ];
}

function renderRuntimeDelegationGuidance(task: WorkerTask): string[] {
  const isVerifier = task.taskClass === "verifier";

  if (task.runtimePreference === "claude") {
    const lines = [
      "Cora is the top-level orchestrator. You may use Claude Code native subagents, agent teams, or worktrees only when they materially reduce your context load or improve independent checking.",
      "- Good uses: bounded read-heavy exploration, test/log triage, summarizing large files, or independent review probes with a clear return format.",
      "- Do not create a nested implementation team for ordinary write work. Cora owns cross-worker coordination and parallel write planning.",
      "- Keep delegated results compact: ask for distilled findings, file/line references, commands run, and uncertainties. Do not paste raw logs back into your own context.",
      "- If you use subagents, agent teams, or worktrees, your final report must list each one's purpose, scope, and distilled findings.",
    ];
    if (isVerifier) {
      lines.push(
        "- This is a verifier task: every delegated probe must be read-only, and any worktree usage must not edit, commit, merge, or push.",
      );
    } else {
      lines.push(
        "- Use worktrees only for explicitly isolated experiments or disjoint write scopes. Do not merge, commit, push, or overwrite another worker's changes unless this task explicitly requires it.",
      );
    }
    return lines;
  }

  if (task.runtimePreference === "grok") {
    const lines = [
      "Cora explicitly permits Grok subagents for this task when they are bounded, useful, and mostly read-only.",
      "- Good uses: codebase exploration, tests/log triage, independent review, summarizing large files, or checking a narrow hypothesis.",
      "- Give each subagent a concrete job, clear limits, and the exact return format you need. Wait for the result and synthesize disagreements yourself.",
      "- Do not spawn subagents for every small task. Keep the main path local when the next action depends on the answer.",
      "- Avoid write-heavy parallel subagents unless scopes are isolated and disjoint. Cora owns top-level parallelism and cross-worker coordination.",
      "- If you use subagents, your final report must list each subagent's purpose, scope, and distilled findings.",
    ];
    if (isVerifier) {
      lines.push("- This is a verifier task: subagents must be read-only and must not edit files or mutate repository state.");
    }
    return lines;
  }

  if (task.runtimePreference === "codex") {
    const lines = [
      "Cora explicitly permits Codex subagents for this task when they are bounded, useful, and mostly read-only.",
      "- Good uses: codebase exploration, tests/log triage, independent review, summarizing large files, or checking a narrow hypothesis.",
      "- Give each subagent a concrete job, clear limits, and the exact return format you need. Wait for the result and synthesize disagreements yourself.",
      "- Do not spawn subagents for every small task. Keep the main path local when the next action depends on the answer.",
      "- Avoid write-heavy parallel subagents unless scopes are isolated and disjoint. Cora owns top-level parallelism and cross-worker coordination.",
      "- If you use subagents, your final report must list each subagent's purpose, scope, and distilled findings.",
    ];
    if (isVerifier) {
      lines.push("- This is a verifier task: subagents must be read-only and must not edit files or mutate repository state.");
    }
    return lines;
  }

  return [];
}

function renderPeerCommsGuidance(
  task: WorkerTask,
  paths: WorkerArtifactPaths,
  // Only CC/Codex execute/auto-manager runs ever READ the manager inbox; in
  // every other flow (fan-out, loom, Pi autopilot) advertising a
  // `manager` recipient would leave workers awaiting replies that never come,
  // so the manager mentions are dropped there. See runHasMcpManager.
  managerReachable: boolean,
  // Pi-harness workers get first-class peer_list/peer_send/peer_inbox/
  // peer_await tools (resources/pi-cora/worker-peer-comms.ts) over the same
  // on-disk mailbox; CLI transports keep the node script incantation. The two
  // interoperate file-for-file, so mixed batches still coordinate.
  nativePeerTools: boolean,
  // Peer-group membership (shouldUsePeerComms). False for the two populations
  // that share one mailbox shape: deliberately independent workers
  // (WorkerTask.isolated) and workers the manager simply never flagged `peers`.
  // Both get a MANAGER-ONLY block. The coordinate-with-your-peers
  // block is REPLACED rather than softened: leaving "share findings early,
  // reply before resuming your own work" in a prompt for a worker whose sends
  // the transports will refuse is a contradiction, and which half a model
  // honours is luck. Observed live in run-msatwoee-dqndvr.
  peerGroupMember: boolean,
  // Deliberate independence (WorkerTask.isolated) rather than merely unflagged.
  // Only changes WHY the manager-only block says what it says: an isolated
  // worker was asked to reach its conclusion alone and must be told so;
  // an unflagged one just has no group chat and should not be handed a
  // no-peers narrative its brief never mentioned.
  isolated: boolean,
): string[] {
  if (!paths.peerCommsDir || !paths.peerCommsScript) return [];
  if (!peerGroupMember) {
    // shouldProvisionWorkerMailbox refuses the mailbox entirely for a
    // non-member when the manager cannot read it, so reaching here with
    // managerReachable false would mean the two predicates have drifted apart.
    // Say nothing rather than advertise a recipient that does not exist.
    if (!managerReachable) return [];
    const header = [
      isolated
        ? "Work independently. Do not contact or read other workers; this is intentional diversity."
        : "This mailbox reaches Cora only, not peer workers. Your brief is self-contained.",
      "Use `peer_send` to `manager` only for a blocker, a broken brief, or a material milestone. Never idle awaiting a reply.",
    ];
    return nativePeerTools
      ? header
      : [
          ...header,
          `Read your inbox: node "${paths.peerCommsScript}" inbox --dir "${paths.peerCommsDir}" --self "${task.id}"`,
          `Message Cora: node "${paths.peerCommsScript}" send --dir "${paths.peerCommsDir}" --from "${task.id}" --to manager --subject "<topic>" --body "<note>"`,
        ];
  }
  const opening = [
    managerReachable
      ? "Cora put you in a group chat with the other workers she flagged for this step, plus the `manager` that spawned the batch. Use this mailbox to coordinate: prevent duplicated work, settle a shared interface/contract, share a narrow finding, ask a peer for a second opinion, or reach the manager when blocked or at a milestone."
      : "Cora put you in a group chat with the other workers she flagged for this step. Use this mailbox to coordinate: prevent duplicated work, settle a shared interface/contract, share a narrow finding, or ask a peer for a second opinion.",
    "The chat is opt-in per worker, so it may not contain every worker of the step. Your reachable peers are exactly the ones the roster shows; anyone else is out of the chat and a send to them is refused.",
    "Peers are teammates, not competitors: share findings early, claim a scope before working in shared territory, and ask before duplicating work another peer may already own. Cora, the orchestrator that spawned this batch, oversees the fleet, and only Cora ends a worker session: finish your task and write your final report; never idle waiting for peers.",
    "This is a run-artifact mailbox, not the project source tree; using it is allowed even for read-only verifier tasks.",
  ];
  const closing = [
    ...(managerReachable
      ? [
          "- Message the `manager` when you are blocked on a peer or a contract question, or when a significant milestone lands. The manager may also message you mid-flight to steer or answer, you will see it next time you read your inbox.",
        ]
      : []),
    "- When your inbox holds a peer question you can answer quickly, reply before resuming your own work, a peer stalled on your answer slows the whole fleet more than the minute your reply costs.",
    "- If your task tells you to settle a contract with a peer before building on it, send the contract note first, then await their agreement briefly before you build on it.",
    "- If your slice defines or consumes a shared interface/contract another peer depends on, send one short contract note to that peer (or `all`) before editing and read your inbox once before finalizing.",
    "- Shared contracts come from the task spec, not from invention. If your note conflicts with a peer's, reconcile before finalizing or report `partial` with the exact conflict in `risks[]`.",
    "- Do not wait indefinitely. If no reply arrives within about 2 minutes, continue with the safest explicit assumption and note it in `risks[]`.",
    "- Summarize any material peer/manager input in `proof[]`, `risks[]`, or `followups[]`; do not paste long mailbox transcripts into the final report.",
  ];

  if (nativePeerTools) {
    return [
      ...opening,
      "Native mailbox tools are registered in this session, use them directly (no shell script needed):",
      "- `peer_list`: see every participant, their status, and path scopes.",
      "- `peer_inbox`: read your messages (defaults to unread only and marks them read). Check at natural checkpoints: after finishing a phase, before starting integration.",
      managerReachable
        ? "- `peer_send`: send a short note (under ~300 words) to a peer task id, `all`, or `manager`; set `replyTo` when answering a specific message."
        : "- `peer_send`: send a short note (under ~300 words) to a peer task id or `all`; set `replyTo` when answering a specific message.",
      "- `peer_await`: block briefly for a specific reply (filter by `from`/`replyTo`; default 120s timeout).",
      ...closing,
    ];
  }

  // Plain double-quoted args work in zsh/bash/pwsh alike; run-dir paths do not
  // contain quote metacharacters, so no shell-specific quoting helper is needed.
  const script = paths.peerCommsScript;
  const dir = paths.peerCommsDir;
  const self = task.id;
  return [
    ...opening,
    managerReachable
      ? "Addressable recipients: any peer worker task id shown by `list`, `all` (every peer), or `manager` (the orchestrator that spawned you)."
      : "Addressable recipients: any peer worker task id shown by `list`, or `all` (every peer).",
    `List participants: node "${script}" list --dir "${dir}" --self ${self}`,
    `Check your inbox at natural checkpoints (after finishing a phase, before starting integration): node "${script}" inbox --dir "${dir}" --self ${self} --unread --mark-read`,
    managerReachable ? "Send a message to a peer, `all`, or `manager`:" : "Send a message to a peer or `all`:",
    `  node "${script}" send --dir "${dir}" --from ${self} --to "${managerReachable ? "<peer_task_id|all|manager>" : "<peer_task_id|all>"}" --subject "<topic>" --body "Short note, under ~300 words; include exact files/commands when useful."`,
    "Reply to a message you received:",
    `  node "${script}" reply --dir "${dir}" --from ${self} --to "<sender_id>" --reply-to "<msg_id>" --subject "Re: <topic>" --body "Short answer with evidence or uncertainty."`,
    `Block briefly for a specific reply: node "${script}" await --dir "${dir}" --self ${self} --reply-to "<msg_id>" --timeout 120`,
    ...closing,
  ];
}

// Mirror of run-store's runHasMcpManager (kept local to avoid an import cycle;
// see that function's comment for WHY the manager is only reachable in
// auto-manager runs). Keep the two predicates in sync.
function managerInboxIsRead(run: RunState): boolean {
  return (
    run.executionMode !== "direct" &&
    run.chatBackend === "pi" &&
    effectiveChatMode(run.chatMode) === "auto"
  );
}

function uiSignalText(step: StepState | undefined, task: WorkerTask): string {
  return [
    task.title,
    task.description,
    step?.title ?? "",
    step?.goal ?? "",
    ...(step?.acceptanceCriteria ?? []),
    ...(task.expectedOutputs ?? []),
  ].join(" ");
}

// Generic words (page, form, view, design, button, screen) also describe
// backend work ("page 2 of the API", "form validation endpoint", "database
// design"), and a false match tells the verifier to call a correct backend
// fix unsure without a browser snapshot. Only unambiguous UI vocabulary counts.
const VISIBLE_UI_SIGNAL =
  /\b(?:ui|ux|frontend|front-end|html|css|scss|tailwind|component|layout|modal|dialog|dashboard|visual(?:ly)?|styling|stylesheet|responsive|polished|webpage|(?:landing|web|home|settings|login|sign-?up|checkout)\s+(?:page|screen|form)|(?:professional|nice)\s+(?:ui|interface|look))\b/i;

export function taskLooksLikeVisibleUi(step: StepState | undefined, task: WorkerTask): boolean {
  return VISIBLE_UI_SIGNAL.test(uiSignalText(step, task));
}

export function taskLooksLikeCalculator(step: StepState | undefined, task: WorkerTask): boolean {
  return /\bcalculator\b/i.test(uiSignalText(step, task)) && taskLooksLikeVisibleUi(step, task);
}

function renderCodexImageGenerationGuidance(
  step: StepState | undefined,
  task: WorkerTask,
): string[] {
  if (task.runtimePreference !== "codex" || task.taskClass === "verifier") return [];
  const text = [
    task.title,
    task.description,
    step?.title ?? "",
    step?.goal ?? "",
    ...(step?.acceptanceCriteria ?? []),
    ...(task.expectedOutputs ?? []),
  ].join(" ");
  const wouldBenefit = /\b(image|imagery|illustration|hero|banner|background|texture|sprite|game art|custom asset|visual theme|poster|cover|mascot|character art|product art|photo|photograph)\b/i.test(
    text,
  );
  const forbidsAssets = /\b(no images?|without images?|no (?:external )?assets?|pure css|css-only|single self-contained file|single-file only|one file only)\b/i.test(
    text,
  );
  if (!wouldBenefit || forbidsAssets) return [];

  return [
    "- Codex can generate and edit original raster assets with the built-in `$imagegen` skill. Use it when bespoke imagery would materially improve this deliverable instead of settling for emoji, generic gradients, or unrelated placeholders.",
    "- Generate only assets the brief actually benefits from. Prefer existing project assets and code-native CSS/SVG when those better match the established product language.",
    "- Keep every generated file inside this worker's allowed paths. Inspect its dimensions, crop, transparency, and appearance in the real UI before accepting it; reference it with a project-safe relative path.",
    "- List every generated asset in `files_changed[]` and include visual/runtime evidence in `proof[]`. Never generate an asset when the task requires no images, no extra files, or a single self-contained deliverable.",
  ];
}

function renderUiQualityGuidance(
  step: StepState | undefined,
  task: WorkerTask,
  opts?: { sparkPreviewMcpAvailable?: boolean },
): string[] {
  if (!taskLooksLikeVisibleUi(step, task)) {
    return [];
  }
  const lines = [
    "- Treat words like `nice`, `polished`, and `professional` as concrete UI requirements: semantic structure, accessible names or live regions for dynamic values, keyboard/focus states, hover/active states, responsive sizing, and no text/layout overlap at mobile or desktop widths.",
    "- For a standalone HTML deliverable, include a viewport meta tag, a `<main>` landmark, self-contained CSS/JS when the task asks for one file, and no external assets unless the task explicitly allows them.",
    "- For calculators or expression-like inputs, use explicit state/event handling. Do not use `eval()` or `new Function()`.",
    "- Do not leave decorative-but-dead UI: every visible control, display region, history strip, tab, toggle, badge, and data-* hook must be wired to real behavior or removed.",
    "- Avoid visible instructional copy that explains basic usage or keyboard shortcuts inside the app; make the interface self-evident through controls, labels, focus, and affordances.",
    "- Include a deliberate empty/loading/error/success state only when it can actually occur; otherwise do not style unreachable states as if they were product features.",
    "- Before reporting `complete`, run or construct a UI smoke probe. At minimum, prove the final file has the expected controls, no accidental external refs, no `eval`/`new Function`, and that the primary user flow updates the visible DOM/state.",
    "- Include file:line evidence for the main markup, core styles, event wiring, and any dynamic display updates in `proof[]`.",
  ];
  if (opts?.sparkPreviewMcpAvailable) {
    lines.push(
      "- The `codara-studio` MCP server is available in this session. It drives the actual <preview> tab inside Codara, same DOM the user sees, no separate browser window. Call `codara_preview_navigate` with a `file://` URL (for standalone HTML) or your dev-server URL; if no preview tab is open Codara will open one automatically. Capture the final snapshot or `codara_preview_screenshot` evidence in `proof[]`.",
      "- BATCH your interaction probes with `codara_preview_run`: pass an ordered `steps` array (navigate/click/type/press_key/evaluate/wait_for/snapshot/screenshot) to drive a whole flow in ONE call. Each step fires the same real event as the single-shot tool, so you keep full fidelity but pay one round-trip instead of one per keystroke. Probe e.g. `7 / 2 =` plus a display read as a single `codara_preview_run`. A calculator should need only a handful of `codara_preview_run` calls total, NOT 50+ individual `codara_preview_press_key` calls. When the flow needs logic (branch on what the page shows, loop over rows), write it as one `codara_browser_use` snippet instead; read `browser.documentation()` once.",
      "- For an existing browser the user asks you to use, call `codara_preview_list`, match its title/URL or last-viewed marker, and pass its explicit `tabId`. Otherwise omit `tabId` to reuse or open your own run's browser. Close temporary browser tabs you opened for testing with `codara_preview_close`. Return the paths of selected results to the manager for display in Studio. Check the list before choosing a dev-server port. Never replace an unrelated tab or server.",
      "- Reserve the single-shot `codara_preview_click` / `codara_preview_type` / `codara_preview_press_key` tools only for probes that must isolate ONE real key/click event (e.g. the focus double-activation guard: focus equals, press Enter once, read the display).",
      "- Do NOT substitute an inline Node VM + JSDOM probe for the `codara_preview_run` batch. The whole point is that the verifier and the human see the same DOM/CSS the real browser produces.",
      "- If `codara_preview_screenshot` returns an error or a 0-size/blank frame, do NOT retry the screenshot in a loop. Treat the pixels as unavailable and immediately fall back to `codara_preview_snapshot` + `codara_preview_evaluate` (computed styles, geometry, text content) for your evidence, noting the limitation in proof[]. A failed screenshot is a signal to switch tools, not to keep shooting.",
      "- The same `codara-studio` server also gives you `codara_terminal_create` / `codara_terminal_write` / `codara_terminal_read` / `codara_terminal_close`: open an agent-owned terminal tab (visually tinted so the user knows an agent is driving it) to run a command the user should SEE, a dev server, a build watcher, or another long-running task. Pass an explicit valid `cwd` to `codara_terminal_create` (it defaults to the workspace root, and a non-existent cwd makes the terminal fail to spawn). Temporary panes are auto-closed when the run settles; still close them explicitly before final verification. Only when the user explicitly needs a live service afterward, create it with `retention='service'` and record its pane id in `followups[]`; service panes are closed when the run is deleted. Prefer your own Bash tool for quick one-shot commands.",
    );
  } else {
    lines.push(
      "- No browser/preview tooling is available in this session. Prove behavior with deterministic DOM/static probes (parse the final HTML, drive handlers in a runtime harness), note the limitation in `proof[]`, and do not claim visual verification you could not perform.",
    );
  }
  if (taskLooksLikeCalculator(step, task)) {
    lines.push(
      "- Calculator quality floor: include visible controls for clear, decimal, the four basic operators, equals, and a correction path such as backspace or CE. For a `professional` calculator, consider percent and sign toggle unless the plan explicitly rules them out.",
      "- Calculator operator labels must be unambiguous and probe-friendly: use `+`, `-`, `×` or `*`, `÷` or `/`, and `=` visibly on the buttons. Do not use a plain `x` as the only multiplication signal.",
      "- Calculator probes must cover: basic arithmetic, decimal arithmetic (`0.1 + 0.2` display), divide-by-zero handling and recovery, repeated equals, chained operations, keyboard input, correction/backspace behavior, and focus double-activation guards.",
      "- Calculator focus probes must include: after pointer-clicking clear, pressing keys `7`, `/`, `2`, `Enter` displays `3.5`; after clicking `2`, `+`, `3`, focusing equals and pressing `Enter` executes exactly once and stays `5`; focusing clear and pressing `Enter` clears to `0`; any focused button activated by `Enter`/Space must run that button's action exactly once instead of the global shortcut; null/undefined/empty key values are ignored.",
      "- A history or expression line is good only if it is updated by the logic; an empty static history strip is a quality failure.",
    );
  }
  return lines;
}

function renderUiVerifierGuidance(
  step: StepState | undefined,
  task: WorkerTask,
  opts?: { sparkPreviewMcpAvailable?: boolean },
): string[] {
  if (!taskLooksLikeVisibleUi(step, task)) return [];
  const lines = [
    "## UI / FRONTEND 10/10 VERIFICATION",
    "- Judge the finished artifact as a product, not as a code sample. A pass requires behavior, accessibility, responsive layout, and visual/interaction polish.",
    "- Inspect the final user-facing files directly. Verify there are no leftover staging directories/files in the user workspace unless the plan explicitly asked for them.",
    "- Verify there are no dead UI affordances: if a control, display region, history line, badge, tab, toggle, or data-* hook exists, prove it is wired to real behavior. If it is not wired, verdict=failed or FEEDBACK.",
    "- Check keyboard reachability, focus-visible states, accessible names/live regions for dynamic values, hover/active/disabled states where relevant, and no text overlap at small and desktop viewport sizes.",
    "- For standalone HTML/CSS/JS, verify viewport meta, semantic landmarks, self-contained assets when required, no accidental external src/href, and no `eval()` or `new Function()`.",
    "- Run deterministic DOM/static probes and behavioral probes. Browser screenshots are ideal when available; if browser/file access is unavailable, state that limitation and compensate with static + runtime probes rather than guessing.",
  ];
  if (opts?.sparkPreviewMcpAvailable) {
    lines.push(
      "- The `codara-studio` MCP server is registered in this session. You MUST use it to verify visible UI claims instead of inline Node VM + JSDOM stubs. The server drives the live <preview> tab inside Codara, the same pixels the user sees. Call `codara_preview_navigate` with a `file://` URL (standalone HTML) or the served URL; if no preview tab is open Codara will open one automatically. Take a `codara_preview_snapshot` for the accessibility-flavored outline.",
      "- BATCH verification with `codara_preview_run`: pass an ordered `steps` array (navigate/click/type/press_key/evaluate/wait_for/snapshot/screenshot) to exercise a whole flow in ONE round-trip instead of dozens of single calls. Each step fires the identical real event. Reserve single-shot `codara_preview_click` / `codara_preview_press_key` only for probes that must isolate one real key/click (e.g. focus double-activation). Attach the snapshot or `codara_preview_screenshot` evidence in `proof[]` for each behavioral atomic claim.",
      "- Treat the absence of a `codara_preview_snapshot` for any behavioral UI claim as `unsure`, not `verified`. Static DOM grep alone cannot prove rendering, event wiring, or focus behavior.",
      "- If `codara_preview_screenshot` errors or returns a 0-size/blank frame, do not retry it repeatedly. Base the visual verdict on `codara_preview_snapshot` + `codara_preview_evaluate` (computed styles, geometry, text) and record that pixels were unavailable; do not mark a claim failed solely because a screenshot could not be captured.",
      "- The same `codara-studio` server also exposes `codara_terminal_create` / `codara_terminal_write` / `codara_terminal_read` / `codara_terminal_close`: open an agent-owned terminal tab (visually tinted) to start a dev server or run a check the user should watch, then read its output with `codara_terminal_read`. Pass an explicit valid `cwd` (a non-existent cwd makes the terminal fail to spawn). Temporary panes are auto-closed when the run settles; still close them explicitly before final verification. Only when the user explicitly needs a live service afterward, create it with `retention='service'` and record its pane id in `followups[]`; service panes are closed when the run is deleted. For quick one-shot verification commands your own Bash tool is simpler.",
    );
  } else {
    lines.push(
      "- The codara-studio preview tools are NOT available in this session, the browser surface cannot be driven from here. Verify visual claims with static DOM analysis plus runtime probes, state that limitation explicitly, and do not downgrade the verdict to FEEDBACK or failed solely because pixels could not be captured.",
    );
  }
  if (taskLooksLikeCalculator(step, task)) {
    lines.push(
      "- Calculator probes must include: `2 + 3 = 5`, `7 / 2 = 3.5`, `0.1 + 0.2` displays as `0.3`, divide-by-zero shows an error and recovers on next digit, repeated equals continues the prior operation, correction/backspace works, and keyboard Enter/Escape/operator input works.",
      "- Calculator operator labels must be visible as `+`, `-`, `×` or `*`, `÷` or `/`, and `=`. A plain `x` multiplication label is not enough.",
      "- Calculator focus probes must include: after pointer-clicking clear, pressing keys `7`, `/`, `2`, `Enter` displays `3.5`; after clicking `2`, `+`, `3`, focusing equals and pressing `Enter` executes exactly once and stays `5`; focusing clear and pressing `Enter` clears to `0`; any focused button activated by `Enter`/Space must run that button's action exactly once instead of the global shortcut; null/undefined/empty key values are ignored.",
      "- Fail any calculator that contains an expression/history display that never updates, silently accepts impossible operators, or has no visible correction path.",
    );
  }
  return lines;
}

function renderImplementationWorkerPrompt({
  cwd,
  run,
  step,
  task,
  paths,
  settings,
  priorHandoffs,
}: {
  cwd: string;
  run: RunState;
  step?: StepState;
  task: WorkerTask;
  paths: WorkerArtifactPaths;
  settings: AppSettings;
  priorHandoffs?: WorkerHandoffArtifact[];
}): string {
  if (run.executionMode === "direct" && !run.automationId) {
    return renderDirectTaskPrompt({ cwd, run, step, task, paths, settings, priorHandoffs });
  }
  const lines: string[] = [];
  const promptProfile = loadManagerPromptProfile();
  const projectPolicy = renderRunProjectPolicy(run);

  lines.push(
    ...promptProfile.workerPrompt.opening,
    ...(projectPolicy ? ["", projectPolicy] : []),
    "",
    "## TASK",
    task.title,
    "",
    task.description.trim(),
    ...renderPriorHandoffSection(priorHandoffs),
    ...renderWorkerMemorySection(run, task),
  );

  if (step) {
    lines.push(
      "",
      "## STEP CONTEXT",
      `Step ${step.index}: ${step.title}`,
      `Goal: ${step.goal}`,
      `Status: ${step.status}`,
    );
  }

  const acceptanceCriteria = workerAcceptanceCriteria(step);
  if (acceptanceCriteria.length) {
    lines.push("", "## ACCEPTANCE", ...acceptanceCriteria.map((c) => `- ${c}`));
  }

  lines.push(
    "",
    "## SPEC EXACTNESS",
    "Treat exact public names, shapes, formats, and examples as tests. If the brief is mechanically impossible, make only the smallest safe in-scope repair, report `partial`, and prove why; otherwise report `blocked`.",
  );

  const sparkPreviewMcpAvailable = sparkPreviewToolsAvailable(run, task, cwd);
  const uiQualityGuidance = renderUiQualityGuidance(step, task, { sparkPreviewMcpAvailable });
  if (uiQualityGuidance.length) {
    lines.push("", "## UI QUALITY BAR", ...uiQualityGuidance);
  }

  const imageGenerationGuidance = renderCodexImageGenerationGuidance(step, task);
  if (imageGenerationGuidance.length) {
    lines.push("", "## ORIGINAL IMAGE ASSETS", ...imageGenerationGuidance);
  }

  const webResearchGuidance = renderWebResearchGuidance(
    task,
    shouldUsePeerComms(run, step, task) && Boolean(paths.peerCommsDir && paths.peerCommsScript),
  );
  if (webResearchGuidance.length) {
    lines.push("", "## WEB RESEARCH", ...webResearchGuidance);
  }

  if (task.allowedPaths.length || task.forbiddenPaths.length || task.conflictsWith.length || task.canRunParallel) {
    lines.push("", "## BOUNDARIES");
    if (task.allowedPaths.length) {
      lines.push("Allowed paths:", ...task.allowedPaths.map((p) => `- ${p}`));
    }
    if (task.forbiddenPaths.length) {
      lines.push("Forbidden paths:", ...task.forbiddenPaths.map((p) => `- ${p}`));
    }
    if (task.canRunParallel) {
      lines.push("- This task may be running alongside other workers. Keep your edits inside the assigned scope.");
    }
    if (task.conflictsWith.length) {
      lines.push("Conflicts with:", ...task.conflictsWith.map((id) => `- ${id}`));
    }
  }

  if (task.expectedOutputs.length) {
    lines.push("", "## EXPECTED OUTPUTS", ...task.expectedOutputs.map((output) => `- ${output}`));
  }

  const trustedProjectPolicy = runProjectPolicyMode(run) === "trusted";
  const delegationGuidance = trustedProjectPolicy && shouldOfferRuntimeDelegation(step, task)
    ? renderRuntimeDelegationGuidance(task)
    : [];
  if (delegationGuidance.length) {
    lines.push("", "## RUNTIME-NATIVE DELEGATION", ...delegationGuidance);
  }

  const syncGuidance = trustedProjectPolicy && shouldRenderAgentSyncPromptLines(step, task)
    ? renderAgentSyncPromptLines({ cwd, runtime: task.runtimePreference, settings })
    : [];
  if (syncGuidance.length) {
    lines.push("", "## SYNCED MCP / SKILL CONTEXT", ...syncGuidance);
  }

  const peerCommsGuidance = shouldProvisionWorkerMailbox(run, step, task)
    ? renderPeerCommsGuidance(
        task,
        paths,
        managerInboxIsRead(run),
        usesPiWorkerHarness(task),
        shouldUsePeerComms(run, step, task),
        task.isolated === true,
      )
    : [];
  if (peerCommsGuidance.length) {
    lines.push("", "## PEER WORKER COMMUNICATION", ...peerCommsGuidance);
  }

  if (task.verificationCommands?.length) {
    lines.push(
      "",
      "## VERIFICATION",
      ...task.verificationCommands.map((c) => `- ${c}`),
      "",
      "## SELF-CHECK",
      "Run every command above in a fresh shell. For each, put `$ command [exit=N]` plus up to 600 characters of output in `proof[]`. A failed command or empty proof cannot be `complete`.",
    );
  }

  // Looms v3: a worker inside an automation graph is a PIPELINE NODE: its
  // report summary is what the next node receives ({{node:<id>}} / {{incoming}})
  // and what the history shows. Without this contract a worker asked to "write
  // a digest" hands back "Wrote a digest paragraph…" (a description) and the
  // digest itself is lost in the chat transcript.
  if (run.automationId) {
    lines.push(
      "",
      "## PIPELINE OUTPUT",
      "This worker is one node in an automation pipeline. Your final report's `summary` IS this node's output: the next node receives it verbatim (as {{node:<id>}} / {{incoming}} in its prompt, command, request body or file), and it is what the user reads in the automation's history.",
      "So put the deliverable ITSELF in `summary` (the digest, the list, the answer, the message text), complete and ready to use, never a description of the work (\"Wrote a digest…\" is wrong; the digest is right). Keep evidence and explanations in `proof[]`, `commands_run[]` and `tests[]`.",
      "If the task produced no text deliverable (you edited files or ran commands), `summary` is a short factual statement of what changed.",
    );
  }

  lines.push(
    "",
    "## WORKSPACE",
    `Workspace: ${cwd}`,
    "",
    "## FINAL REPORT",
    `When done, write valid JSON to ${paths.finalReportJson}.`,
    ...promptProfile.workerPrompt.finalReportIntro,
    "Required keys: `status` (`complete|partial|blocked|failed`), `summary`, `files_changed` (`path`,`reason`), `commands_run` (`command`,`exitCode`,`summary`), `tests` (`command`,`result`,`details`), `proof`, `risks`, `followups`, and `handoff` (`path`,`description`,`reuse`). Use empty arrays when none. List only workspace files in `files_changed`; use absolute paths for reusable handoffs.",
    "Optional `lessons`: up to 3 one-sentence durable lessons about this repository or environment that a later task would otherwise pay to rediscover (a command that really works, a gotcha you hit). Never task status, never secrets. Cora reviews them before they become memory.",
  );

  return lines.join("\n");
}

/**
 * Small Cora chats should feel like one capable agent, not a manager handing a
 * memo to a fleet. Keep the exact task and safety invariants, but leave fleet
 * coordination, verbose diff bookkeeping, and a hand-written JSON artifact to
 * managed runs. The worker extension supplies submit_result for the durable
 * report, so the model can finish in one tool call after its real checks pass.
 */
// A workflow agent answers one agent() call inside a script. Prior handoffs
// and run memory stay out on purpose: the call's prompt is its whole input,
// which is what lets a resumed run trust a cached answer to the same prompt.
function renderWorkflowAgentPrompt({
  cwd,
  run,
  task,
  paths,
}: {
  cwd: string;
  run: RunState;
  task: WorkerTask;
  paths: WorkerArtifactPaths;
}): string {
  const call = task.workflowCall!;
  const lines = [
    `You are one agent inside the workflow "${run.workflow?.name ?? "workflow"}", phase "${call.phase}".`,
    "Your submit_result call is the return value of a function call inside a script, not a message to a person. Return raw data: no greetings, no preamble, no markdown decoration the script would have to strip.",
    "Do exactly the task below and nothing else. You cannot ask anyone a question: if you are blocked, submit status blocked with the reason in the summary.",
    "Do not commit, push, install packages, or delete data unless the task explicitly asks.",
  ];
  if (call.isolation === "worktree") {
    lines.push(
      `You work in your own git worktree at ${cwd}. Edit freely there; do not commit, Codara commits your changes to its branch when you finish.`,
    );
  }
  if (task.accessHint === "readonly") {
    lines.push("Your access is read-only: inspect and report, do not edit files or run commands that change anything.");
  } else if (task.accessHint === "edits") {
    lines.push("You may edit files but have no shell and no web access.");
  }
  if (call.heavy) {
    lines.push(
      "Wrap builds, full test suites and end-to-end runs in `codara-heavy <command>`: it serializes heavy work across agents and caps its memory so the machine stays responsive.",
    );
  }
  lines.push("", "## TASK", task.description.trim());
  const projectPolicy = renderRunProjectPolicy(run);
  if (projectPolicy) lines.push("", projectPolicy);
  lines.push(
    "",
    "## FINISH",
    call.schemaPath
      ? "Call `submit_result` exactly once. Put the answer in `result`, matching the schema in the tool's parameters exactly; `summary` is one or two lines for the progress view."
      : "Call `submit_result` exactly once. The script receives your `summary` verbatim as the answer, so put the complete answer there.",
    `Workspace: ${cwd}`,
    `Report destination (handled by submit_result): ${paths.finalReportJson}`,
  );
  return lines.join("\n");
}

function renderDirectTaskPrompt({
  cwd,
  run,
  step,
  task,
  paths,
  priorHandoffs,
}: {
  cwd: string;
  run: RunState;
  step?: StepState;
  task: WorkerTask;
  paths: WorkerArtifactPaths;
  settings: AppSettings;
  priorHandoffs?: WorkerHandoffArtifact[];
}): string {
  const lines = [
    "Complete this task directly in the workspace.",
    "Move quickly: inspect only the relevant files and run the named check once, then implement as soon as the contract is clear. Do not inspect repository history or unrelated files unless the task requires it.",
    "Honor exact names and behavior, make the smallest cohesive change, and preserve unrelated or pre-existing work.",
    "After the named check passes, run one compact batch of explicit boundary checks plus a final diff check. Repeat checks only to investigate a failure or verify a correction. Never weaken tests or invent evidence.",
    "Do not commit, push, install packages, or delete data unless the task explicitly asks. If blocked or only partly complete, say so honestly.",
    "",
    "## TASK",
    task.description.trim(),
    ...renderPriorHandoffSection(priorHandoffs),
    ...renderWorkerMemorySection(run, task),
  ];

  const projectPolicy = renderRunProjectPolicy(run);
  if (projectPolicy) lines.push("", projectPolicy);

  const acceptanceCriteria = workerAcceptanceCriteria(step);
  if (acceptanceCriteria.length) {
    lines.push("", "## ACCEPTANCE", ...acceptanceCriteria.map((criterion) => `- ${criterion}`));
  }

  if (task.allowedPaths.length || task.forbiddenPaths.length) {
    lines.push("", "## BOUNDARIES");
    if (task.allowedPaths.length) lines.push(`Edit only: ${task.allowedPaths.join(", ")}`);
    if (task.forbiddenPaths.length) lines.push(`Do not edit: ${task.forbiddenPaths.join(", ")}`);
  }
  if (task.expectedOutputs.length) {
    lines.push("", "## EXPECTED OUTPUTS", ...task.expectedOutputs.map((output) => `- ${output}`));
  }
  if (task.verificationCommands.length) {
    lines.push("", "## VERIFY", ...task.verificationCommands.map((command) => `- ${command}`));
  }

  if (sparkPreviewToolsAvailable(run, task, cwd)) {
    lines.push("", "## BROWSER", "Use `codara_preview_list` to identify an existing workspace browser by title, URL, or last-viewed marker when the user refers to it; pass its tabId and ask if ambiguous. Otherwise navigate without tabId to use your own browser. Read `codara_preview_snapshot` first for page text and controls. Use its @references as selectors, scoped snapshots for sections, and since with the previous snapshotId for changes. Use screenshots for layout, images, or canvas; they include CSS viewport and image scale. Stop after the requested result is verified. Browser tabs remain open when you finish.");
  }

  if (taskLooksLikeVisibleUi(step, task)) {
    const previewAvailable = sparkPreviewToolsAvailable(run, task, cwd);
    lines.push(
      "",
      "## UI CHECK",
      previewAvailable
        ? "For UI code changes or a requested UI audit, use Codara's preview tools to check keyboard access, responsive layout, visible states, and dead controls. For browser operations, verify the requested outcome and finish."
        : "For UI code changes or a requested UI audit, check keyboard access, responsive layout, visible states, and dead controls. Report if visual verification is unavailable.",
    );
  }

  lines.push(
    "",
    "## FINISH",
    "Call `submit_result` exactly once after the work and checks are finished. Its summary is your reply to the user, shown verbatim: the complete answer for a question, or what changed and how it was checked for a change. Keep the evidence fields concise. Do not write the report file by hand.",
    `Workspace: ${cwd}`,
    `Report destination (handled by submit_result): ${paths.finalReportJson}`,
  );
  return lines.join("\n");
}

function renderVerifierWorkerPrompt({
  cwd,
  run,
  step,
  task,
  paths,
  settings,
  priorHandoffs,
  priorVerifierRound,
}: {
  cwd: string;
  run: RunState;
  step?: StepState;
  task: WorkerTask;
  paths: WorkerArtifactPaths;
  settings: AppSettings;
  priorHandoffs?: WorkerHandoffArtifact[];
  priorVerifierRound?: PriorVerifierRound | null;
}): string {
  const lines: string[] = [];
  const promptProfile = loadManagerPromptProfile();

  const verifierOpening =
    promptProfile.workerPrompt.verifierOpening?.length
      ? promptProfile.workerPrompt.verifierOpening
      : DEFAULT_MANAGER_PROMPT_PROFILE.workerPrompt.verifierOpening ?? [];
  const verifierFinalReportIntro =
    promptProfile.workerPrompt.verifierFinalReportIntro?.length
      ? promptProfile.workerPrompt.verifierFinalReportIntro
      : DEFAULT_MANAGER_PROMPT_PROFILE.workerPrompt.verifierFinalReportIntro ?? [];
  const projectPolicy = renderRunProjectPolicy(run);

  lines.push(
    ...verifierOpening,
    ...(projectPolicy ? ["", projectPolicy] : []),
    "",
    "## VERIFICATION TASK",
    task.title,
    "",
    task.description.trim(),
    ...renderPriorHandoffSection(priorHandoffs),
    ...renderPriorVerifierRoundSection(priorVerifierRound),
    ...renderWorkerMemorySection(run, task),
  );

  if (step) {
    lines.push(
      "",
      "## STEP CONTEXT (the implementation worker just finished this step)",
      `Step ${step.index}: ${step.title}`,
      `Goal: ${step.goal}`,
      `Status: ${step.status}`,
    );
  }

  const acceptanceCriteria = workerAcceptanceCriteria(step);
  if (acceptanceCriteria.length) {
    lines.push(
      "",
      "## ACCEPTANCE CRITERIA, your ground truth",
      "These are the claims you must independently prove or disprove. Decompose each into atomic sub-claims and verify each one.",
      ...acceptanceCriteria.map((c) => `- ${c}`),
    );
  }

  if (task.expectedOutputs.length) {
    lines.push(
      "",
      "## IMPLEMENTATION WORKER'S EXPECTED OUTPUTS, orientation only",
      "These are what the prior worker was supposed to produce. Use them to know WHERE to look, but do NOT trust them as evidence on their own.",
      ...task.expectedOutputs.map((output) => `- ${output}`),
    );
  }

  if (task.verificationCommands?.length) {
    lines.push(
      "",
      "## VERIFICATION COMMANDS, run each one yourself in a fresh shell",
      "Capture exit code + first 600 chars of stdout for each. These are the same commands the implementation worker was supposed to run; you re-run them with no caching, no shortcuts.",
      ...task.verificationCommands.map((c) => `- ${c}`),
    );
  }

  const sparkPreviewMcpAvailable = sparkPreviewToolsAvailable(run, task, cwd);
  const uiVerifierGuidance = renderUiVerifierGuidance(step, task, { sparkPreviewMcpAvailable });
  if (uiVerifierGuidance.length) {
    lines.push("", ...uiVerifierGuidance);
  }

  const webResearchGuidance = renderWebResearchGuidance(
    task,
    shouldUsePeerComms(run, step, task) && Boolean(paths.peerCommsDir && paths.peerCommsScript),
  );
  if (webResearchGuidance.length) {
    lines.push("", "## WEB RESEARCH", ...webResearchGuidance);
  }

  const trustedProjectPolicy = runProjectPolicyMode(run) === "trusted";
  const delegationGuidance = trustedProjectPolicy && shouldOfferRuntimeDelegation(step, task)
    ? renderRuntimeDelegationGuidance(task)
    : [];
  if (delegationGuidance.length) {
    lines.push("", "## RUNTIME-NATIVE DELEGATION", ...delegationGuidance);
  }

  const syncGuidance = trustedProjectPolicy && shouldRenderAgentSyncPromptLines(step, task)
    ? renderAgentSyncPromptLines({ cwd, runtime: task.runtimePreference, settings })
    : [];
  if (syncGuidance.length) {
    lines.push("", "## SYNCED MCP / SKILL CONTEXT", ...syncGuidance);
  }

  const peerCommsGuidance = shouldProvisionWorkerMailbox(run, step, task)
    ? renderPeerCommsGuidance(
        task,
        paths,
        managerInboxIsRead(run),
        usesPiWorkerHarness(task),
        shouldUsePeerComms(run, step, task),
        task.isolated === true,
      )
    : [];
  if (peerCommsGuidance.length) {
    lines.push("", "## PEER WORKER COMMUNICATION", ...peerCommsGuidance);
  }

  lines.push(
    "",
    "## WORKSPACE",
    `Workspace: ${cwd}`,
    "Read files directly from this path. Do NOT use the prior worker's narrative as your source of truth.",
    "",
    "## TOOL DISCIPLINE",
    peerCommsGuidance.length
      ? "Read-only tools only. Do not Write, Edit, or run any command that mutates project state (>, >>, tee, rm, mv, chmod, npm install, git commit, git push, destructive SQL). The Cora peer mailbox above (the peer_* tools or the mailbox commands) is the only allowed write outside the project tree."
      : "Read-only tools only. Do not Write, Edit, or run any command that mutates project state (>, >>, tee, rm, mv, chmod, npm install, git commit, git push, destructive SQL).",
    "If you cannot verify a claim because the verification harness or fixture is missing, set verdict=unsure for that claim and explain WHAT is missing in `missing_oracle`. Do NOT create the fixture yourself.",
    "",
    "## FINAL REPORT",
    `When done, write valid JSON to ${paths.finalReportJson}.`,
    ...verifierFinalReportIntro,
    "Required keys: `status: complete`, `summary`, `verifier`, `commands_run`, `proof`, `risks`, `followups`. `verifier` contains `status` (`verified|failed|unsure`), `confidence` (`PERFECT|VERIFIED|PARTIAL|FEEDBACK|FAILED`), `atomic_claims` (`claim`,`verdict`,`evidence`), `corrective_prompt`, and `missing_oracle`.",
    "Use PERFECT or VERIFIED only when every claim has evidence; PARTIAL for unverified claims without failures; FEEDBACK for a narrow fix with a precise corrective prompt; FAILED for a non-local failure.",
  );

  return lines.join("\n");
}
