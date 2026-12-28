/// <reference lib="dom" />
import { ipcRenderer } from "electron";

import { installChordReporter } from "./guest/chord-report";
import { installPageDialogs } from "./guest/page-dialogs";

// Both must run before any page script: the chord listener has to be the
// first one registered, and the page must never reach the native dialogs.
installChordReporter();
installPageDialogs();

// A controlled input can mirror its value into defaultValue on every edit.
// Report the edit itself, never a field name or its contents.
for (const type of ["input", "change"]) {
  window.addEventListener(type, () => ipcRenderer.sendToHost("spark:page-edited"), { capture: true, once: true });
}
