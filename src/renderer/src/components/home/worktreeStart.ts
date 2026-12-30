import type { Workspace } from "@shared/types";
import { isWorktreeSetupFinished, type WorktreeSetupStatus } from "@shared/worktree-setup";
import { EMPTY_DRAFT, subscribeDraft, writeDraft, type ComposerDraft } from "../chat-engine/composerDraft";
import { whenSetup } from "../worktree-setup/start";

// A chat Home starts in a new worktree. App makes the worktree on the path
// every worktree of the user takes; here is the message's way there. It always
// sits in a message box, this page's or the new one's, until its chat takes
// it, so nothing that goes wrong on the way can lose it.

/** What the message box of a workspace's Home says below itself. */
export interface StartNote { state: "creating" | "waiting" | "failed"; text: string }

const notes = new Map<string, StartNote>();
const listeners = new Set<() => void>();

export const homeDraft = (workspaceId: string) => `home:${workspaceId}`;
export const startNote = (workspaceId: string) => notes.get(workspaceId) ?? null;

export function subscribeStartNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function say(workspaceId: string, note: StartNote | null): void {
  if (note) notes.set(workspaceId, note);
  else if (!notes.delete(workspaceId)) return;
  for (const listener of listeners) listener();
}

const MAX_NAME = 40;

/** A branch name from the first words of a message, one that is still free. */
export function worktreeName(text: string, branches: readonly string[]): string {
  const words = text.replace(/\[Image \d+\]/g, " ").replace(/['\u2019]/g, "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
    .toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  let name = (words[0] ?? "new-chat").slice(0, MAX_NAME);
  for (const word of words.slice(1)) {
    if (name.length + word.length >= MAX_NAME) break;
    name += "-" + word;
  }
  const used = branches.map((branch) => branch.toLowerCase());
  // Git keeps no branch "a" beside a branch "a/b".
  const taken = (candidate: string) => used.some((branch) => branch === candidate || branch.startsWith(candidate + "/"));
  if (!taken(name)) return name;
  for (let n = 2; ; n += 1) if (!taken(`${name}-${n}`)) return `${name}-${n}`;
}

export interface NewWorktree { workspace: Workspace; setup: Promise<WorktreeSetupStatus | null> }

export async function startInNewWorktree({ from, source, message, create, open }: {
  /** The workspace whose Home sent it. */
  from: string;
  /** The repository's workspace. */
  source: Workspace;
  message: ComposerDraft;
  create: (branch: string) => Promise<NewWorktree>;
  open: (workspace: Workspace, message: ComposerDraft) => void;
}): Promise<void> {
  writeDraft(homeDraft(from), message);
  say(from, { state: "creating", text: "Creating the worktree…" });
  let made: NewWorktree;
  try {
    const { local } = await window.spark.git.branches(source.cwd);
    made = await create(worktreeName(message.text, local.map((branch) => branch.name)));
  } catch (cause) {
    say(from, { state: "failed", text: `The worktree could not be created. ${cause instanceof Error ? cause.message : String(cause)}` });
    return;
  }
  const { id } = made.workspace;
  writeDraft(homeDraft(id), message);
  say(id, { state: "waiting", text: "Your message is sent when the worktree setup is done." });
  writeDraft(homeDraft(from), EMPTY_DRAFT);
  say(from, null);
  // Who edits or sends it meanwhile has taken it over: it must not go out by itself as well.
  const release = subscribeDraft(homeDraft(id), () => say(id, null));
  const started = await made.setup;
  // Without "wait for setup" only the files must be there, as for an agent's worktree.
  const status = started && await whenSetup(started.id, ({ state }) =>
    isWorktreeSetupFinished(state) || !started.waitForSetup && state !== "preparing");
  release();
  if (!startNote(id)) return;
  if (status?.waitForSetup && status.state !== "succeeded") {
    say(id, { state: "failed", text: "The worktree setup did not finish. Your message was not sent. Send it to start anyway." });
    return;
  }
  say(id, null);
  writeDraft(homeDraft(id), EMPTY_DRAFT);
  open(made.workspace, message);
}

export const clearStartNote = (workspaceId: string) => say(workspaceId, null);
