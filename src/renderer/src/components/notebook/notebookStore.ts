import type { Result } from "./formulas";

export type Cell = {
  id: string;
  type: "note" | "code";
  source: string;
  preview?: boolean;
  result?: Result;
};

type Notebook = { revision: number; cells: Cell[] };

const STORE = "notebooks";

// Crash recovery can clear localStorage to reset the layout. User content
// lives separately, in a device-local database keyed by workspace.
export async function openNotebook(workspaceId: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("codara-notebooks", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const read = db.transaction(STORE).objectStore(STORE).get(workspaceId);
  const initial = await new Promise<Notebook>((resolve, reject) => {
    read.onsuccess = () => resolve(read.result ?? { revision: 0, cells: [] });
    read.onerror = () => {
      db.close();
      reject(read.error);
    };
  });

  // IDB serializes readwrite transactions. Compare inside the transaction
  // so a second Studio window cannot overwrite a more recent edit.
  let revision = initial.revision;
  function save(cells: Cell[]) {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const old = store.get(workspaceId);
      old.onsuccess = () => {
        if ((old.result?.revision ?? 0) !== revision) {
          reject(new Error("Notebook changed elsewhere. Copy your edits before reopening."));
          tx.abort();
          return;
        }
        store.put({ revision: revision + 1, cells }, workspaceId);
      };
      tx.oncomplete = () => {
        revision++;
        resolve();
      };
      tx.onabort = () => reject(new Error("Couldn't save. Copy your edits before closing."));
    });
  }

  return { cells: initial.cells, save, close: () => db.close() };
}
