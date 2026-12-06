import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import { ThemeProvider } from "./theme/ThemeProvider";
import { registerPreviewRpcHandler } from "./components/Preview/previewRpc";
import { registerTerminalRpcHandler } from "./components/Terminal/terminalRpc";
// Bundled fonts (previously fetched from Google Fonts at runtime, which
// delayed the first styled paint on a cold cache and dropped the app to
// system fallbacks when offline). Load latin and latin-ext subsets only
// (skipping cyrillic/greek/vietnamese woff2 files to cut bundle assets).
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-ext-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-ext-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-ext-600.css";
import "@fontsource/inter/latin-700.css";
import "@fontsource/inter/latin-ext-700.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-ext-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-ext-500.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import "@fontsource/jetbrains-mono/latin-ext-700.css";
import "@fontsource/jetbrains-mono/latin-800.css";
import "@fontsource/jetbrains-mono/latin-ext-800.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

registerPreviewRpcHandler();
registerTerminalRpcHandler();

// Safety net for external file drag-and-drop. Chromium's default action for an
// unhandled file drop is to navigate the window to that file (file://…), which
// would blow away the whole app. The Explorer's own drop zone handles (and
// preventDefaults) real imports; this swallows every *other* file drop so a
// near-miss outside the drop zone is a no-op instead of a navigation. Scoped to
// file drags only ("Files" in dataTransfer.types) so internal drag-and-drop —
// terminal panes, tab reorder, panel sections, which use custom MIME types — is
// left completely untouched.
const isExternalFileDrag = (event: DragEvent): boolean =>
  Array.from(event.dataTransfer?.types ?? []).includes("Files");
window.addEventListener("dragover", (event) => {
  if (isExternalFileDrag(event)) event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (isExternalFileDrag(event)) event.preventDefault();
});

const container = document.getElementById("root");
if (!container) throw new Error("#root not found");
createRoot(container).render(
  <React.StrictMode>
    <ErrorBoundary>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
