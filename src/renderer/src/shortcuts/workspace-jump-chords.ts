import type { Chord } from "./chord";

// Default chords for the jump palette and the workspace navigation commands.
// They differ per platform because each OS reserves different keys, so they
// are pure functions of `isMac` (commands.ts passes IS_MAC) and the unit
// suite can check both sets in one process:
//
// - Jump palette: Cmd+J on macOS. Ctrl+J is a line feed in every terminal
//   (Claude Code and Pi read it as "new line"), so Windows and Linux take
//   Ctrl+Shift+J, which no shell, editor keymap or Electron menu uses.
// - Pinned session 1 to 9 (2026-12, DESIGN.md "Pinned sessions have
//   numbers"): Mod+1..9 already switches tabs. macOS takes Ctrl+1..9
//   (Cmd+Shift+3/4/5 are the system screenshot keys). Windows and Linux take
//   Alt+1..9: Ctrl+Alt is AltGr on Windows, which types @, # and | on
//   Spanish, German and French layouts. These were the workspace keys until
//   the owner asked for Alt+N to open the session he numbered.
// - Workspace 1 to 9: the same digits with Shift. macOS takes
//   Ctrl+Shift+1..9 (Cmd+Shift+digit is the screenshot family; neither the
//   system, CodeMirror nor the terminal gives Ctrl+Shift+digit a meaning).
//   Windows and Linux take Alt+Shift+1..9: still no Ctrl+Alt (AltGr), and
//   Windows lets Ctrl+Shift+digit pick a keyboard layout.
//   Alt+Shift pressed alone switches the input language on Windows, but only
//   on release with no other key, so a digit in between keeps it Codara's.
//   Shift+digit types the digit on AZERTY; the range reads the key's
//   position (digitFromEvent), so it still works there. The cost, as for
//   Alt+1..9: at a shell prompt bash reads Alt+Shift+digit as Meta bindings
//   (M-! complete-command, M-# insert-comment, M-$ complete-variable and
//   the like), and Codara takes them there. Full-screen terminal programs
//   keep them (App's chord gate), and a user who wants them back rebinds
//   or unbinds workspace.selectByIndex.
// - Back and forward: Cmd+Option+Left/Right on macOS (free in CodeMirror,
//   the terminal and the system). Ctrl+Alt+Left/Right switches virtual
//   desktops on GNOME, Cinnamon and Xfce, Alt+Left/Right moves by word in
//   the terminal and the editor, and Ctrl+[ is Escape in a terminal, so
//   Windows and Linux take Alt+[ and Alt+].

function chord(key: string, mods: Partial<Omit<Chord, "key">>): Chord {
  return {
    ctrl: mods.ctrl ?? false,
    meta: mods.meta ?? false,
    alt: mods.alt ?? false,
    shift: mods.shift ?? false,
    key,
  };
}

export function jumpPaletteDefaultChord(isMac: boolean): Chord {
  return isMac ? chord("j", { meta: true }) : chord("j", { ctrl: true, shift: true });
}

/** The representative chord of the pinned-session range: its modifiers with key "1". */
export function pinnedSessionDefaultChord(isMac: boolean): Chord {
  return isMac ? chord("1", { ctrl: true }) : chord("1", { alt: true });
}

/** The representative chord of the workspace 1 to 9 range: its modifiers with key "1". */
export function workspaceIndexDefaultChord(isMac: boolean): Chord {
  return isMac ? chord("1", { ctrl: true, shift: true }) : chord("1", { alt: true, shift: true });
}

export function workspaceBackDefaultChord(isMac: boolean): Chord {
  return isMac ? chord("ArrowLeft", { meta: true, alt: true }) : chord("[", { alt: true });
}

export function workspaceForwardDefaultChord(isMac: boolean): Chord {
  return isMac ? chord("ArrowRight", { meta: true, alt: true }) : chord("]", { alt: true });
}
