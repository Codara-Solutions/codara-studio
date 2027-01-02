import { makeRemotePath, parseRemotePath } from "@shared/remote";
import type { ChatInput } from "@shared/chat-engine";
import { withoutImageMarks } from "@shared/image-marks";
import { CHAT_IMAGE_BYTES, CHAT_IMAGE_LIMIT, CHAT_IMAGE_TYPES, IMAGE_LIMIT_MESSAGE } from "@shared/chat-images";
import { isTabLink, type TabMention } from "@shared/tab-links";
import { imageMark, imageMarks } from "@shared/image-marks";
import { collapseEdits, expandEdits, replaced } from "./draftMentions";
import { insertPictures, joinMarked, markAll, rewrite, withoutPictures, type MarkedText } from "./imageMarks";
import type { UserItem } from "./turns";

export interface DraftPicture {
  id: string;
  name: string;
  mime: string;
  blob: Blob;
  /** Where its mark starts in the text. */
  at?: number;
}

export interface ComposerDraft {
  text: string;
  /** In the order of their marks in the text. */
  pictures: DraftPicture[];
  /** Absolute paths attached as chips. Mentions live in the text. */
  files: string[];
  skill?: { name: string; path?: string };
  /** Whom each "@name" in the text means. */
  agents?: TabMention[];
}

export const EMPTY_DRAFT: ComposerDraft = { text: "", pictures: [], files: [] };

const STORAGE = "codara:chat-draft:";
// Text survives a reload. Pictures live as long as the window: they are too
// large for localStorage.
const drafts = new Map<string, ComposerDraft>();
const written = new Set<string>();
const seeded = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Fills a draft nobody has written yet, once: clearing it later stays cleared. */
export function seedDraft(key: string, text: string): void {
  if (!text || written.has(key) || storage()?.getItem(STORAGE + key)) return;
  writeDraft(key, { ...EMPTY_DRAFT, text });
  seeded.add(key);
}

export function readDraft(key: string): ComposerDraft {
  const known = drafts.get(key);
  if (known) return known;
  let draft = EMPTY_DRAFT;
  try {
    const saved = JSON.parse(storage()?.getItem(STORAGE + key) ?? "null") as Partial<ComposerDraft> | null;
    if (saved && typeof saved.text === "string") {
      draft = {
        text: saved.text, pictures: [],
        files: Array.isArray(saved.files) ? saved.files.filter(file => typeof file === "string") : [],
        ...(saved.skill && typeof saved.skill.name === "string" ? { skill: saved.skill } : {}),
        ...(Array.isArray(saved.agents) ? { agents: saved.agents.filter(agent => typeof agent?.name === "string" && isTabLink(agent.link)) } : {}),
      };
    }
  } catch {
    // A damaged entry reads as an empty draft.
  }
  drafts.set(key, draft);
  return draft;
}

export function writeDraft(key: string, draft: ComposerDraft): void {
  drafts.set(key, draft);
  written.add(key);
  try {
    const { files, skill, agents } = draft;
    const text = withoutPictures(draft);
    if (text || files.length || skill || seeded.has(key)) storage()?.setItem(STORAGE + key, JSON.stringify({ text, files, skill, agents: agents?.length ? agents : undefined }));
    else storage()?.removeItem(STORAGE + key);
  } catch {
    // Full or blocked storage: the draft still lives in memory.
  }
  for (const listener of listeners.get(key) ?? []) listener();
}

export function subscribeDraft(key: string, listener: () => void): () => void {
  const set = listeners.get(key) ?? new Set();
  listeners.set(key, set.add(listener));
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}

export function isEmptyDraft(draft: ComposerDraft): boolean {
  return !draft.text.trim() && !draft.pictures.length && !draft.files.length && !draft.skill;
}

export interface HistoryPosition { id: string; recalled: string }

/**
 * Up and Down walk this chat's own messages, newest first. Only an empty
 * composer, or one still showing a recalled message, takes part.
 */
export function stepHistory(entries: readonly { id: string; text: string }[], position: HistoryPosition | null, text: string, back: boolean):
  { text: string; position: HistoryPosition | null } | null {
  const current = position && position.recalled === text ? entries.findIndex(entry => entry.id === position.id) : -1;
  if (current < 0 && (text || !back)) return null;
  let next = current < 0 ? entries.length : current;
  do next += back ? -1 : 1;
  // Sending the same thing twice should take one key press to pass.
  while (entries[next] && entries[next].text === text);
  const entry = entries[next];
  if (entry) return { text: entry.text, position: { id: entry.id, recalled: entry.text } };
  return back ? null : { text: "", position: null };
}

/** Mentions written out with their links, pictures moved along. */
function expanded(draft: MarkedText): MarkedText {
  return rewrite(draft, expandEdits(draft.text, draft.agents));
}

/** Written mentions as names, pictures moved along. */
function collapsed(written: MarkedText): MarkedText {
  const { edits, agents } = collapseEdits(written.text);
  return { ...rewrite(written, edits), ...(agents.length ? { agents } : {}) };
}

/** Puts a returned message before whatever the user has typed since. */
export function mergeDraft(returned: ComposerDraft, current: ComposerDraft): ComposerDraft {
  const skill = returned.skill ?? current.skill;
  // Written out first: the same name can mean two agents in the two drafts.
  return {
    ...collapsed(joinMarked(expanded(markAll(returned)), expanded(markAll(current)), "\n\n")),
    files: [...new Set([...returned.files, ...current.files])],
    ...(skill ? { skill } : {}),
  };
}

/** Workspace files named with @ in the text, as absolute paths. */
export function mentionedFiles(text: string, cwd: string): string[] {
  const separator = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const host = parseRemotePath(cwd)?.hostId;
  const files: string[] = [];
  for (const match of text.matchAll(/(?:^|\s)@("(?:[^"\\]|\\.)*"|[^\s"@]+)/gu)) {
    let path = match[1];
    if (path[0] === '"') {
      try {
        path = JSON.parse(path) as string;
      } catch {
        continue;
      }
    }
    // Only what the file picker inserts: "@someone" is not a path.
    if (!/[\\/.]/.test(path) || /^\.+$/.test(path)) continue;
    path = path.replace(/[.,;:!?)]+$/, "");
    const absolute = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);
    files.push(absolute ? host && path.startsWith("/") ? makeRemotePath(host, path) : path : cwd.replace(/[\\/]+$/, "") + separator + path.replace(/^\.[\\/]/, ""));
  }
  return [...new Set(files)];
}

export async function draftInput(draft: ComposerDraft, cwd: string, takesFiles: boolean): Promise<ChatInput> {
  const images = await Promise.all(draft.pictures.map(async ({ name, mime, blob }) =>
    ({ name, mime, bytes: new Uint8Array(await blob.arrayBuffer()) })));
  const { text: words } = expanded({ text: draft.text.trim(), pictures: [], agents: draft.agents });
  // Pictures alone need no words to say where they go.
  let text = withoutImageMarks(words, images.length).trim() ? words : "";
  let files: string[] = [];
  if (takesFiles) files = [...new Set([...draft.files, ...mentionedFiles(text, cwd)])];
  else if (draft.files.length) {
    // The agent has no attachment for files, but it can read a path.
    const paths = draft.files.map(file => "@" + (/[\s"\\]/.test(file) ? JSON.stringify(file) : file)).join(" ");
    text = text ? text + "\n\n" + paths : paths;
  }
  return {
    text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
    ...(draft.skill ? { skill: draft.skill } : {}),
  };
}

/** Reads a sent picture back. Studio's own policy blocks fetch for data URLs. */
export function dataUrlBytes(url: string | undefined): Uint8Array | null {
  const match = /^data:[^,]*;base64,/.exec(url ?? "");
  if (!match) return null;
  try {
    return Uint8Array.from(atob(url!.slice(match[0].length)), char => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The text and pictures of a sent message, to use it again. Throws when a picture is gone. */
export function sentInput(item: UserItem): ChatInput {
  const images = (item.images ?? []).map(image => {
    const bytes = dataUrlBytes(image.url);
    if (!bytes) throw new Error(`“${image.name}” is no longer available. Attach it again.`);
    return { name: image.name, mime: image.mime, bytes };
  });
  return { text: item.text, ...(images.length ? { images } : {}), ...(item.files?.length ? { files: item.files } : {}) };
}

/**
 * A sent message with other words, as the composer would send them: a picture
 * goes with its mark, a file with its mention. `kept` is what was sent, from
 * this view or from the agent.
 */
export async function editedInput(item: UserItem, text: string, kept: ChatInput | undefined, cwd: string, takesFiles: boolean): Promise<ChatInput> {
  const sent = kept ?? sentInput(item);
  // Some agents keep the pictures of their newest messages only.
  const images = (sent.images?.length || !item.images?.length ? sent.images : sentInput(item).images) ?? [];
  // The agent's copy can open with the skill, which the message on screen leaves out.
  const before = item.text && sent.text.endsWith(item.text) ? sent.text.slice(0, -item.text.length) : "";
  const numbers = (words: string) => new Set(imageMarks(words, images.length).map(({ number }) => number));
  const had = numbers(item.text);
  const has = numbers(text);
  const left = images.map((_, index) => index + 1).filter(number => has.has(number) || !had.has(number));
  const marks = imageMarks(text, images.length).map(({ start, end, number }) => ({ start, end, words: imageMark(left.indexOf(number) + 1) }));
  return draftInput({
    ...inputDraft({ text: before + replaced(text, marks), images: left.map(number => images[number - 1]) }),
    files: inputDraft(sent).files, ...(sent.skill ? { skill: sent.skill } : {}),
  }, cwd, takesFiles);
}

export function inputDraft(input: ChatInput): ComposerDraft {
  return markAll({
    ...collapsed({ text: input.text, pictures: [] }),
    pictures: (input.images ?? []).map(image => ({
      id: crypto.randomUUID(), name: image.name, mime: image.mime,
      blob: new Blob([image.bytes as BlobPart], { type: image.mime }),
    })),
    files: (input.files ?? []).filter(file => !namesFile(input.text, file)),
    ...(input.skill ? { skill: input.skill } : {}),
  });
}

/** An earlier message, by the arrow keys. Marks come with their pictures or not at all. */
export function recalledDraft(text: string, count: number, images: ChatInput["images"]): ComposerDraft {
  const words = withoutImageMarks(text, count);
  if (!count || words === text.trim()) return inputDraft({ text });
  return inputDraft(images?.length === count ? { text, images } : { text: words });
}

function namesFile(text: string, file: string): boolean {
  const normal = file.replaceAll("\\", "/");
  return mentionedFiles(text, "").some(path => normal.endsWith(path.replaceAll("\\", "/")));
}

/** Marks go where the selection is, or at the end. */
export function addPictures(draft: ComposerDraft, files: File[], start?: number, end?: number): { draft: ComposerDraft; caret: number; error: string | null } {
  const pictures = [...draft.pictures];
  let bytes = pictures.reduce((sum, picture) => sum + picture.blob.size, 0);
  let error: string | null = null;
  for (const file of files) {
    if (!CHAT_IMAGE_TYPES.includes(file.type) || pictures.length >= CHAT_IMAGE_LIMIT || bytes + file.size > CHAT_IMAGE_BYTES) {
      error = IMAGE_LIMIT_MESSAGE;
      continue;
    }
    bytes += file.size;
    pictures.push({ id: crypto.randomUUID(), name: file.name || "image.png", mime: file.type, blob: file });
  }
  const { caret, ...marked } = insertPictures(draft, pictures.slice(draft.pictures.length), start, end);
  return { draft: { ...draft, ...marked }, caret, error };
}
