export const PANE_CHAT_FILE_LIMIT = 64;

/** A display-only transcript path and the edits the tool reported applying.
 * Counts cover the recorded hunks in order. A write without a before image
 * has no counts. A missing patch can also mean the file contains credentials. */
export interface PaneChatFile {
  path: string;
  previousPath?: string;
  added?: number;
  removed?: number;
  patch?: string;
  truncated?: boolean;
}
