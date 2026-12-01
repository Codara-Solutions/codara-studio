// The one mailbox writer of the running app, shared by the CI watcher and the
// Catch-up panel so their messages to one pane go one at a time.

import { join } from "node:path";
import { PANE_MAILBOX_DIR, createPaneMailbox, type PaneMailboxOutcome } from "./pane-mailbox";
import { codaraHome } from "./codara-home";

let live: ((paneId: string, text: string) => Promise<PaneMailboxOutcome>) | null = null;

export function leaveInPaneMailbox(paneId: string, text: string): Promise<PaneMailboxOutcome> {
  live ??= createPaneMailbox({ dir: join(codaraHome(), PANE_MAILBOX_DIR) });
  return live(paneId, text);
}
