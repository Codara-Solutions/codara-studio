import { labelChatImagePaths } from "@shared/pane-chat-images";
import type { PublicAgentRuntime } from "@shared/agent-patterns";
import { boundPaneEditHistory, parsePaneEditEvents, paneTurnFiles, type PaneEditEvent } from "./pane-chat-files";
import type { PaneChatTurn } from "@shared/pane-chat";
import { boundPaneActivity, clean, paneTurnSteps, parsePaneActivity, type PaneActivity } from "./pane-chat-activity";
import { planCall, planResult, type PlanEvent } from "./pane-plan";
import {
  LINE_PARSERS, MAX_MESSAGE_CHARS, parseCodexRecord, timestampOf, type IndexedMessage, type TranscriptState,
} from "./session-search/transcript-parsers";

export type FileRuntime = Exclude<PublicAgentRuntime, "antigravity">;
export interface PaneTranscript {
  messages: IndexedMessage[];
  finalStatus?: "pending" | "retry" | "complete";
  turns?: PaneChatTurn[];
  /** What the active branch did to the agent's task list, oldest first. */
  plan?: PlanEvent[];
  complete: boolean;
  removed: IndexedMessage[];
  piFinal?: boolean;
  lastPromptHasImage?: boolean;
  imagePromptText?: string;
}

// Keep links through tools and other non-prose entries. Pi can even switch
// back to an older branch, so discarded text cannot just be spliced away.
export interface TranscriptEntry {
  message?: IndexedMessage;
  finalReply?: boolean;
  stop?: "complete" | "retry";
  activity?: PaneActivity[];
  editEvents?: PaneEditEvent[];
  plan?: PlanEvent[];
  id?: string;
  parent?: string | null;
  rollback?: number;
  linkOnly?: boolean;
  activeLeaf?: string | null;
  imagePrompt?: boolean;
  imagePromptText?: string;
  piFinal?: boolean;
}

type RecordValue = Record<string, unknown>;

function record(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function link(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 128) throw new Error("Invalid transcript link");
  return value;
}

function validateMessage(value: unknown): void {
  if (!record(value)) throw new Error("Invalid transcript message");
  if (typeof value.content === "string") return;
  if (!Array.isArray(value.content)) throw new Error("Invalid message content");
  for (const part of value.content) {
    if (!record(part)) throw new Error("Invalid message block");
    const text = part.type === "input_text" || part.type === "output_text" || part.type === "text";
    if (text && typeof part.text !== "string") throw new Error("Invalid message text");
  }
}

// Usage needs the same branch links through tool results as Chat, without
// retaining the message text, activity or edits for an entire recovery read.
export function transcriptLink(runtime: "claude" | "pi" | "omp", row: RecordValue): TranscriptEntry {
  if (typeof row.type !== "string") throw new Error("Invalid transcript entry");
  const entry: TranscriptEntry = {};
  const prose = row.type === "user" || row.type === "assistant";
  if (runtime === "claude") {
    if (prose) validateMessage(row.message);
    if (row.type === "user" && !row.isMeta && !row.isVisibleInTranscriptOnly && record(row.message) &&
        Array.isArray(row.message.content)) {
      entry.imagePrompt = row.message.content.some(part => record(part) && part.type === "image");
    }
    if ("uuid" in row) {
      entry.id = link(row.uuid);
      // System and progress records can be separate roots. They only
      // participate if a later message actually points to them.
      entry.linkOnly = !prose || row.isCompactSummary === true || row.isMeta === true || row.isVisibleInTranscriptOnly === true;
      const parent = row.parentUuid ?? row.logicalParentUuid ?? null;
      if (parent !== null) entry.parent = link(parent);
      else if (row.parentUuid === null && !entry.linkOnly) entry.parent = null;
    }
  }
  if ((runtime === "pi" || runtime === "omp") && row.type !== "session") {
    if (row.type === "message") {
      if (!record(row.message) || typeof row.message.role !== "string") throw new Error("Invalid Pi message");
      if (row.message.role === "user" || row.message.role === "assistant") validateMessage(row.message);
      entry.piFinal = row.message.role === "assistant" && row.message.stopReason === "stop";
    }
    if (runtime === "omp" && "activeLeafId" in row && row.activeLeafId !== row.id) {
      entry.activeLeaf = row.activeLeafId === null ? null : link(row.activeLeafId);
    }
    if ("id" in row || "parentId" in row) entry.id = link(row.id);
    if ("parentId" in row) entry.parent = row.parentId === null ? null : link(row.parentId);
  }
  return entry;
}

export function transcriptEntry(
  line: string, runtime: FileRuntime, state: TranscriptState, row: unknown = JSON.parse(line),
): TranscriptEntry | null {
  // The index parsers deliberately ignore malformed JSON. A gap here could
  // instead be mistaken for an unsend, so validate before using them.
  if (!record(row) || typeof row.type !== "string") throw new Error("Invalid transcript entry");
  if (runtime === "codex" && row.type === "event_msg") {
    if (!record(row.payload)) throw new Error("Invalid Codex event");
    if (row.payload.type === "thread_rolled_back") {
      const count = row.payload.num_turns;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("Invalid rollback");
      return count ? { rollback: count } : null;
    }
  }
  if (runtime === "claude" && row.isSidechain === true) return null;
  const entry: TranscriptEntry = runtime === "claude" || runtime === "pi" || runtime === "omp" ? transcriptLink(runtime, row) : {};
  // Both CLIs persist the answer before running Stop. A blocking hook then
  // continues the same turn. Keep the verdict separate from the prose so a
  // warm append and a cold replay can project the same immutable entries.
  if (runtime === "claude") {
    if (row.type === "assistant" && !row.isApiErrorMessage && record(row.message) && row.message.stop_reason === "end_turn" &&
        row.message.model !== "<synthetic>") entry.finalReply = true;
    if (row.type === "system" && (row.subtype === "stop_hook_summary" || row.subtype === "turn_duration")) {
      entry.stop = "complete";
    }
    if (row.type === "attachment" && record(row.attachment) &&
        row.attachment.type === "hook_blocking_error" && row.attachment.hookEvent === "Stop") entry.stop = "retry";
  }
  if (runtime === "codex" && row.type === "event_msg" && record(row.payload)) {
    if (row.payload.type === "task_complete" || row.payload.type === "turn_complete" ||
        row.payload.type === "turn_aborted") entry.stop = "complete";
    const item = row.payload.item;
    if (row.payload.type === "item_completed" && record(item) && item.type === "HookPrompt" &&
        Array.isArray(item.fragments) && item.fragments.some(part => record(part) &&
          typeof part.hookRunId === "string" && part.hookRunId.startsWith("stop:"))) entry.stop = "retry";
  }
  if (runtime === "grok" && (row.type === "user" || row.type === "assistant")) validateMessage(row);
  if (runtime === "codex" && (row.type === "response_item" || row.type === "session_meta")) {
    const payload = row.payload;
    if (!record(payload)) throw new Error("Invalid Codex payload");
    if (payload.type === "message") {
      validateMessage(payload);
      if (payload.role === "assistant" && payload.phase === "final_answer") entry.finalReply = true;
      // The serialized hook result carries the user role, but is neither
      // a prompt for the native rewind picker nor a new turn in Chat.
      if (payload.role === "user" && Array.isArray(payload.content) && payload.content.length === 1) {
        const [part] = payload.content;
        const meta = payload.internal_chat_message_metadata_passthrough;
        const kinds = record(meta) ? meta.content_item_kinds : null;
        if (record(part) && part.type === "input_text" && typeof part.text === "string" &&
            part.text.startsWith('<hook_prompt hook_run_id="stop:') && part.text.endsWith("</hook_prompt>") &&
            !(Array.isArray(kinds) && kinds.includes("user.text"))) return { stop: "retry" };
      }
      // An image-only prompt still consumes one rollback turn.
      if (payload.role === "user" && Array.isArray(payload.content) &&
          payload.content.some(part => record(part) && part.type === "input_image")) {
        entry.imagePrompt = true;
        // The native picker shows the chips that Chat strips from captions.
        // Never reconstruct them from attachment paths or the previous prompt.
        const last = payload.content.at(-1);
        if (record(last) && last.type === "input_text" && typeof last.text === "string" &&
            last.text.length <= MAX_MESSAGE_CHARS && /\[Image #\d+\]/.test(last.text)) entry.imagePromptText = last.text;
      }
    }
  }
  const emit = (message: IndexedMessage) => { entry.message = message; };
  if (runtime === "codex") parseCodexRecord(row, state, emit);
  else LINE_PARSERS[runtime](/"type"\s+:|"type":\s/.test(line) ? JSON.stringify(row) : line, state, emit);
  if (((runtime === "pi" || runtime === "omp") && row.type === "session" || runtime === "codex" && row.type === "session_meta") && !state.sessionId) {
    throw new Error("Missing session ID");
  }
  // Search omits pictures. Keep the native positions for an opened chat
  // without keeping any binary contents or loading paths from its transcript.
  if (entry.imagePrompt) {
    let caption = entry.imagePromptText;
    if (runtime === "claude" && record(row.message) && Array.isArray(row.message.content)) {
      let number = 0;
      caption = row.message.content.map(part => !record(part) ? "" :
        part.type === "image" ? "[Image #" + (++number) + "]" :
          part.type === "text" && typeof part.text === "string" ? part.text : "").join("");
    }
    const prose = (value: string) => value.replace(/\[Image #\d+\]/g, "").replace(/\s+/g, "");
    if (caption && caption.length <= MAX_MESSAGE_CHARS && prose(caption) === prose(entry.message?.text ?? "")) {
      entry.message = { role: "user", text: caption, at: timestampOf(row.timestamp) };
    }
    entry.message ??= { role: "user", text: "[Image #1]", at: timestampOf(row.timestamp) };
  } else if (entry.message?.role === "user" && (runtime === "pi" || runtime === "omp" || runtime === "grok")) {
    entry.message.text = labelChatImagePaths(entry.message.text);
  }
  // A tool result or an empty error can follow the last visible text.
  if (entry.piFinal && !entry.message) entry.piFinal = false;
  const at = timestampOf(row.timestamp ?? row.created_at ?? (record(row.message) ? row.message.timestamp : undefined)) ?? 0;
  const say = (text: unknown) => clean(text, 160);
  const plan = runtime === "claude" && row.type === "user" ? planResult(row.toolUseResult, at, say) : [];
  entry.activity = parsePaneActivity(runtime, row, (name, input) => plan.push(...planCall(name, input, at, say)));
  if (plan.length) entry.plan = plan;
  entry.editEvents = parsePaneEditEvents(runtime, row);
  return entry.message || entry.id || entry.stop || entry.imagePrompt || entry.activity || entry.editEvents || entry.plan || entry.piFinal !== undefined ? entry : null;
}

const MAX_MESSAGES = 120;
const MAX_CHARS = 120_000;

/** Leave room for both the active and the removed messages, plus tool links. */
export function boundHistory(entries: TranscriptEntry[]): boolean {
  boundPaneActivity(entries);
  boundPaneEditHistory(entries);
  let chars = 0;
  let start = entries.length;
  while (start && entries.length - start < 1024 && chars < 2 * MAX_CHARS) {
    chars += entries[--start].message?.text.length ?? 0;
  }
  entries.splice(0, start);
  return start === 0;
}

function trim(messages: IndexedMessage[]): boolean {
  let end = 0;
  let chars = 0;
  while (end < messages.length && end < MAX_MESSAGES && chars < MAX_CHARS) chars += messages[end++].text.length;
  const full = end === messages.length && messages.every((message) => message.text.length < MAX_MESSAGE_CHARS);
  messages.length = end;
  messages.reverse();
  return full;
}

export interface TranscriptBranch {
  parent?: string | null;
  turns?: number;
  stop?: TranscriptEntry["stop"];
}

export function projectHistory<T extends TranscriptEntry>(
  entries: T[], complete: boolean, visitActive?: (entry: T) => void, branch: TranscriptBranch = {},
): PaneTranscript {
  const messages: IndexedMessage[] = [];
  const removed: IndexedMessage[] = [];
  const pending: IndexedMessage[] = [];
  let { parent, turns = 0 } = branch;
  let finalStatus: PaneTranscript["finalStatus"];
  let piFinal: boolean | undefined;
  let lastPromptHasImage: boolean | undefined;
  let imagePromptText: string | undefined;
  // Follow the latest leaf backwards. Commit a skipped group only after
  // finding its fork point or the user prompt for the rolled-back turn.
  for (let index = entries.length - 1; index >= 0; index--) {
    const { message, id, parent: next, rollback, linkOnly, imagePrompt } = entries[index];
    // OMP can append late usage and messages on a different branch while
    // recording which leaf stayed selected.
    if (parent === undefined && entries[index].activeLeaf !== undefined) parent = entries[index].activeLeaf;
    if (linkOnly && parent !== id) {
      // A trailing Claude hook summary is not the leaf of the conversation.
      // Its preceding blocking attachment takes precedence on this walk.
      if (parent === undefined && entries[index].stop) branch.stop = entries[index].stop;
      continue;
    }
    if (rollback) {
      turns += rollback;
    } else if (turns) {
      if (message && pending.length < MAX_MESSAGES) pending.push(message);
      if (message?.role === "user" || imagePrompt) {
        turns--;
        removed.push(...pending);
        pending.length = 0;
      }
    } else if (parent === null) {
      if (message) removed.push(message);
    } else if (parent && parent !== id) {
      if (message && pending.length < MAX_MESSAGES) pending.push(message);
    } else {
      removed.push(...pending);
      pending.length = 0;
      visitActive?.(entries[index]);
      piFinal ??= entries[index].piFinal;
      if (lastPromptHasImage === undefined && (message?.role === "user" || imagePrompt)) {
        lastPromptHasImage = !!imagePrompt;
        imagePromptText = entries[index].imagePromptText;
      }
      if (entries[index].stop) branch.stop = entries[index].stop;
      if (message?.role === "user") branch.stop = "complete";
      if (message && entries[index].finalReply) {
        if (!messages.length) finalStatus ??= branch.stop ?? "pending";
        if (branch.stop === "complete") messages.push(message);
      } else if (message) messages.push(message);
      parent = next;
    }
  }
  branch.parent = parent;
  branch.turns = turns;
  trim(removed);
  return { messages, complete: trim(messages) && complete && !parent && !turns, removed, finalStatus,
    piFinal, lastPromptHasImage, imagePromptText };
}

// Active entries arrive newest first. Only the messages that survived trim()
// have an index in Chat. Discard work whose prompt is outside that window.
export function groupTurnEntries<T extends TranscriptEntry>(messages: IndexedMessage[], active: T[]) {
  const groups: { index: number; entries: T[] }[] = [];
  let index = 0;
  for (let i = active.length - 1; i >= 0; i--) {
    const entry = active[i];
    if (entry.message) {
      if (entry.message !== messages[index]) continue;
      if (entry.message.role === "user") groups.push({ index, entries: [] });
      index++;
    }
    groups.at(-1)?.entries.push(entry);
  }
  return groups;
}

export function projectChatHistory(entries: TranscriptEntry[], complete: boolean, branch?: TranscriptBranch): PaneTranscript {
  const active: TranscriptEntry[] = [];
  const snapshot = projectHistory(entries, complete, (entry) => active.push(entry), branch);
  return withChatTurns(snapshot, active);
}

export function withChatTurns(snapshot: PaneTranscript, active: TranscriptEntry[]): PaneTranscript {
  const groups = groupTurnEntries(snapshot.messages, active);
  const plan = active.flatMap(entry => entry.plan ? [entry.plan] : []).reverse().flat();
  if (plan.length) snapshot.plan = plan;
  snapshot.turns = groups.map(({ index, entries }, i) => ({
    index, steps: paneTurnSteps(entries, index, i === groups.length - 1), files: paneTurnFiles(entries),
  })).filter(turn => turn.steps.length || turn.files?.length);
  return snapshot;
}
