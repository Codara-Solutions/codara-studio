import type { Block } from "./turns";

// Which earlier replies stay on screen when a finished turn folds. An agent
// often gives its answer, tidies up and then signs off in one line: the
// answer must not be what folds. The rules and their limits follow T3 Code
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.: turnFoldReplies).

const RICH = /^#{1,6}\s+\S|^```|^\|.+\|\s*$/m;
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;
const VERBS = "check|read|look|inspect|run|search|edit|updat|fix|test|verify|start|open|creat|writ|build|investigat|fetch|pull|push|commit|wait|watch|review|compar|trac|find|scan|continu|proceed|try|clean|stop";
const PROGRESS = new RegExp(`^(?:now )?(?:let me|i(?:['\u2019]ll| will| am|['\u2019]m) (?:now |still |going to )?)\\s*(?:${VERBS})`, "i");
/** What an agent calls to report or tidy up once it has answered. */
const HOUSEKEEPING = /(?:^|_|:\s*)(?:notify_user|workspace_status|task_update|task_add|inbox_add|open_file|session_close|terminal_close|preview_close|worktree_cleanup|worktree_remove)$/i;

const MAX_HOUSEKEEPING = 4;
const SIGN_OFF_LENGTH = 260;
const ANSWER_LENGTH = 180;
const ANSWER_LENGTH_BEFORE_WORK = 400;
const STEERED_LENGTH = 120;

function isProgress(text: string): boolean {
  return text.length < 320 && !text.includes("\n\n") && !RICH.test(text) && !text.match(LIST_ITEM) && PROGRESS.test(text);
}

const isSignOff = (text: string) => text.length <= SIGN_OFF_LENGTH && !RICH.test(text) && (text.match(LIST_ITEM)?.length ?? 0) < 2;

const replyOf = (block: Block): string | null =>
  block.type === "item" && block.item.type === "assistant" ? block.item.text.trim() : null;

/** The longer answer the short last reply only signed off, or -1. */
function answerBefore(blocks: Block[], last: number): number {
  const signOff = replyOf(blocks[last]) ?? "";
  if (!isSignOff(signOff)) return -1;
  let chores = 0;
  let work = 0;
  for (let index = last - 1; index >= 0; index--) {
    const block = blocks[index];
    if (block.type === "work") {
      for (const item of block.items) {
        if (item.type !== "tool") continue;
        if (item.kind === "mcp" && HOUSEKEEPING.test(item.mcp?.tool ?? item.title)) chores++;
        else work++;
      }
      if (work > 1 || chores > MAX_HOUSEKEEPING) return -1;
    } else if (block.type === "item") {
      const text = replyOf(block);
      if (text === null) {
        if (block.item.type === "user") return -1;
        continue;
      }
      if (text.length < ANSWER_LENGTH) continue;
      const least = Math.max(work ? ANSWER_LENGTH_BEFORE_WORK : 0, signOff.length * 1.5);
      return text.length >= least && !isProgress(text) ? index : -1;
    }
    // Agents it waited on: the answer above them was already read.
  }
  return -1;
}

/** The answer this reply only added to, with no step between them, or -1: a hook can ask for more once the agent has answered. */
function addedTo(blocks: Block[], at: number): number {
  let index = at - 1;
  for (let block = blocks[index]; block?.type === "work" && block.items.every(item => item.type === "reasoning"); block = blocks[index]) index--;
  const text = index >= 0 ? replyOf(blocks[index]) : null;
  return text && text.length >= ANSWER_LENGTH && !isProgress(text) ? index : -1;
}

/**
 * The last reply of each run. Work that ends in the background wakes the agent
 * for a run of its own, with no message from the user in between.
 */
function runEnds(blocks: Block[]): number[] {
  const ends: number[] = [];
  let run: string | null = null;
  blocks.forEach((block, index) => {
    if (block.type !== "item" || block.item.type !== "assistant") return;
    const { turnId } = block.item;
    if (ends.length && (!turnId || !run || turnId === run)) ends.pop();
    ends.push(index);
    run = turnId ?? run;
  });
  return ends;
}

export function keptReplies(blocks: Block[]): Set<number> {
  const kept = new Set<number>();
  const ends = runEnds(blocks);
  ends.forEach((end, order) => {
    const text = replyOf(blocks[end]) ?? "";
    const answer = answerBefore(blocks, end);
    if (answer >= 0) kept.add(answer);
    // A short "still running" between the first answer and the last is old news; a question is not.
    if (order === 0 || order === ends.length - 1 || !isSignOff(text) || text.endsWith("?")) kept.add(end);
  });
  for (const end of [...kept]) {
    for (let index = addedTo(blocks, end); index >= 0; index = addedTo(blocks, index)) kept.add(index);
  }
  // A message sent into the turn speaks to what stood right above it.
  for (let index = 1; index < blocks.length; index++) {
    const block = blocks[index];
    const above = block.type === "item" && block.item.type === "user" ? replyOf(blocks[index - 1]) : null;
    if (above !== null && above.length >= STEERED_LENGTH && !isProgress(above)) kept.add(index - 1);
  }
  return kept;
}
