/** One workspace's notes as the removed Notebook stored them in IndexedDB. */
export interface SavedNotebook {
  workspaceId: string;
  cells: unknown[];
}

export interface SavedNotesCopy {
  /** The folder the copies are in. */
  folder: string;
  files: number;
}
