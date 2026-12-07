import type { Terminal as HeadlessTerminal } from "@xterm/headless";
import type { Unicode11Addon } from "@xterm/addon-unicode11";

// Mirrors TERMINAL_UNICODE_VERSION in src/shared/terminal-unicode.ts without
// statically importing that module (which pulls in @xterm/addon-unicode11 at
// main-process startup).
const HEADLESS_UNICODE_VERSION = "11";

let terminalCtor: (typeof import("@xterm/headless"))["Terminal"] | null = null;
let unicode11Ctor: (typeof import("@xterm/addon-unicode11"))["Unicode11Addon"] | null = null;

/** Lazy constructor for @xterm/headless so cold boot skips loading it until a headless screen is built. */
export function getHeadlessTerminalCtor(): (typeof import("@xterm/headless"))["Terminal"] {
  if (!terminalCtor) {
    terminalCtor = (require("@xterm/headless") as typeof import("@xterm/headless")).Terminal;
  }
  return terminalCtor;
}

/** Lazy Unicode 11 width setup matching @shared/terminal-unicode. */
export function applyHeadlessUnicode11Widths(terminal: HeadlessTerminal): void {
  if (!unicode11Ctor) {
    unicode11Ctor = (require("@xterm/addon-unicode11") as typeof import("@xterm/addon-unicode11")).Unicode11Addon;
  }
  terminal.loadAddon(new unicode11Ctor() as Unicode11Addon);
  terminal.unicode.activeVersion = HEADLESS_UNICODE_VERSION;
}
