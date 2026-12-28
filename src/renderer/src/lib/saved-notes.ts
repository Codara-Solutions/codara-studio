import type { SavedNotebook } from "@shared/saved-notes";
import { emitLocalToast } from "../notifications/local-toast";

const DATABASE = "codara-notebooks";
const STORE = "notebooks";

/** What the removed Notebook saved, read only. Never creates or upgrades the database. */
export async function readSavedNotebooks(): Promise<SavedNotebook[]> {
  if (!(await indexedDB.databases()).some((database) => database.name === DATABASE)) return [];
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE);
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains(STORE)) return [];
    return await new Promise<SavedNotebook[]>((resolve, reject) => {
      const found: SavedNotebook[] = [];
      const request = db.transaction(STORE).objectStore(STORE).openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(found);
        const cells = (cursor.value as { cells?: unknown } | null)?.cells;
        if (Array.isArray(cells) && cells.length) found.push({ workspaceId: String(cursor.key), cells });
        cursor.continue();
      };
    });
  } finally {
    db.close();
  }
}

/** Once after the Notebook was removed: copies its notes to files and says where they are. */
export async function copySavedNotesOnce(): Promise<void> {
  try {
    if (!(await window.spark.savedNotes.pending())) return;
    const notebooks = await readSavedNotebooks();
    const copy = notebooks.length ? await window.spark.savedNotes.copy(notebooks) : null;
    if (!copy) return;
    emitLocalToast(
      "Your notes are now files",
      "The Notebook was removed. Click to open the folder with your notes.",
      "success",
      undefined,
      copy.folder,
    );
  } catch (error) {
    console.warn("[saved-notes] copy failed, trying again at the next start", error);
  }
}
