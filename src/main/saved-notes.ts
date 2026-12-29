import { existsSync, promises as fsp } from "node:fs";
import { join } from "node:path";
import type { SavedNotebook, SavedNotesCopy } from "@shared/saved-notes";
import { codaraHome } from "./codara-home";
import { writeFileAtomic } from "./fs-atomic";
import type { IpcHandle } from "./ipc";
import { loadState } from "./storage";

// The Notebook is gone, but what people wrote in it is theirs. Its cells sit
// in the renderer's IndexedDB, which only the app can read, so the first start
// copies them to Markdown files. Nothing here changes or deletes the database.

const markerPath = () => join(codaraHome(), "notes-copied.json");
export const savedNotesFolder = () => join(codaraHome(), "notes");

function resultText(result: unknown): string {
  const { kind, value, message } = (result ?? {}) as { kind?: unknown; value?: unknown; message?: unknown };
  if (kind === "error") return typeof message === "string" ? message : "";
  const shown = Array.isArray(value) ? "[" + value.join(", ") + "]" : typeof value === "number" ? String(value) : "";
  if (!shown) return "";
  return kind === "bar" ? "Bar chart of " + shown : kind === "line" ? "Line chart of " + shown : shown;
}

/** The notes as one Markdown document, or null when there is nothing in them. */
export function savedNotesMarkdown(name: string, cells: readonly unknown[]): string | null {
  const parts: string[] = [];
  for (const cell of cells) {
    const { type, source, result } = (cell ?? {}) as { type?: unknown; source?: unknown; result?: unknown };
    if (typeof source !== "string" || !source.trim()) continue;
    if (type !== "code") {
      parts.push(source.trimEnd());
      continue;
    }
    const longest = Math.max(2, ...(source.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longest + 1);
    const answer = resultText(result);
    parts.push([fence, source, fence, ...(answer ? ["", "Result: " + answer] : [])].join("\n"));
  }
  return parts.length ? ["# " + name, ...parts].join("\n\n") + "\n" : null;
}

function fileStem(name: string): string {
  // eslint-disable-next-line no-control-regex
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[\s.]+|[\s.]+$/g, "");
  return [...safe].slice(0, 60).join("") || "Workspace";
}

/** Writes under a free name. A file that already holds this text counts as the copy. */
async function writeNew(folder: string, stem: string, text: string): Promise<void> {
  for (let n = 1; ; n += 1) {
    const path = join(folder, stem + (n === 1 ? "" : " " + n) + ".md");
    try {
      await fsp.writeFile(path, text, { encoding: "utf8", flag: "wx" });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EISDIR") {
        throw error;
      }
      if (await fsp.readFile(path, "utf8").catch(() => null) === text) return;
    }
  }
}

export function savedNotesPending(): boolean {
  return !existsSync(markerPath());
}

let copying: Promise<unknown> = Promise.resolve();

/** Copies the notes once. Null when they were copied before or hold no text. */
export function copySavedNotes(notebooks: readonly SavedNotebook[]): Promise<SavedNotesCopy | null> {
  // Two windows can ask at the same start; the second must see the marker.
  const run = copying.then(() => copyOnce(notebooks));
  copying = run.catch(() => undefined);
  return run;
}

async function copyOnce(notebooks: readonly SavedNotebook[]): Promise<SavedNotesCopy | null> {
  if (!savedNotesPending()) return null;
  const names = new Map((await loadState()).workspaces.map((workspace) => [workspace.id, workspace.name]));
  const folder = savedNotesFolder();
  let files = 0;
  for (const { workspaceId, cells } of notebooks) {
    const name = names.get(workspaceId)?.trim() || "Closed workspace";
    const text = Array.isArray(cells) ? savedNotesMarkdown(name + " notes", cells) : null;
    if (!text) continue;
    await fsp.mkdir(folder, { recursive: true });
    await writeNew(folder, fileStem(name) + " notes", text);
    files += 1;
  }
  if (!files) return null;
  // Last, so a copy that failed halfway is tried again at the next start.
  await writeFileAtomic(markerPath(), JSON.stringify({ copiedAt: new Date().toISOString(), files }) + "\n");
  return { folder, files };
}

export function registerSavedNotesIpc(handle: IpcHandle): void {
  handle("saved-notes:pending", () => savedNotesPending());
  handle("saved-notes:copy", (_event, notebooks: SavedNotebook[]) => copySavedNotes(notebooks));
}
