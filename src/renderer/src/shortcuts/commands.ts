import { ctrl, mod, type Chord } from "./chord";
import { IS_MAC } from "./platform";
import {
  jumpPaletteDefaultChord,
  pinnedSessionDefaultChord,
  workspaceBackDefaultChord,
  workspaceForwardDefaultChord,
  workspaceIndexDefaultChord,
} from "./workspace-jump-chords";

// The command registry. Every keyboard-triggerable action is an entry here:
// an `id` for handler dispatch, a human label for the cheat sheet / settings
// UI, the group it falls under, and a list of default chords (multiple so
// `Ctrl+=` and `Ctrl++` can both resolve to "Zoom in" without inventing a
// special matcher).
//
// User overrides live in AppPreferences.keybindings; see ./bindings.ts for
// how defaults merge with overrides. The dispatcher in useGlobalShortcuts
// consults the effective table built by `buildBindingTable`.

export type CommandId =
  | "shortcuts.open"
  | "runSwitcher.open"
  | "jump.open"
  | "sessions.openPicker"
  | "agents.openPinned"
  | "workspace.selectByIndex"
  | "workspace.back"
  | "workspace.forward"
  | "settings.open"
  | "capabilities.open"
  | "feedback.open"
  | "automations.open"
  | "usage.open"
  | "review.open"
  | "worktrees.cleanup"
  | "board.open"
  | "session.openInspector"
  | "composer.focus"
  | "chat.new"
  | "sidebar.toggleLeft"
  | "sidebar.toggleRight"
  | "search.open"
  | "terminal.toggle"
  | "terminal.newBalancedPane"
  | "terminal.splitRight"
  | "terminal.splitDown"
  | "terminal.closePane"
  | "terminal.toggleZoom"
  | "terminal.copyContext"
  | "terminal.focusNext"
  | "terminal.focusNextAll"
  | "quickCommands.open"
  | "view.selectByIndex"
  | "view.zoomIn"
  | "view.zoomOut"
  | "view.zoomReset"
  | "tab.newTerminal"
  | "tab.newEditor"
  | "tab.newPreview"
  | "tab.newWhiteboard"
  | "tab.close"
  | "tab.closeOthers"
  | "tab.cycleNext"
  | "tab.cyclePrev"
  | "tab.group"
  | "tab.ungroup"
  | "worker.newClaude"
  | "worker.newCodex"
  | "worker.newGrok"
  | "worker.newPi"
  | "worker.claudeSessions"
  | "worker.codexSessions"
  | "worker.grokSessions"
  | "worker.piSessions"
  | "agent.cycleModel"
  | "agent.cycleEffort"
  | "agent.openModelPicker"
  | "agent.openEffortPicker"
  | "chat.stop"
  | "markdown.togglePreview"
  | "editor.toggleWordWrap"
  | "browser.pickElement"
  | "browser.comment"
  | "browser.fullScreen"
  | "browser.devTools";

export type CommandGroup =
  | "General"
  | "Navigation"
  | "View"
  | "Tabs"
  | "Terminal"
  | "Agent";

export type Command = {
  id: CommandId;
  label: string;
  group: CommandGroup;
  defaultChords: Chord[];
  // When true, the chord can't be rebound from the Keybindings UI — used
  // for commands whose key portion varies at runtime (e.g. "Switch tab 1 to 9").
  // The cheat sheet still shows the default chord; the settings UI marks
  // the row as fixed.
  fixed?: boolean;
  // Optional custom matcher used INSTEAD of the chord list. Only set on
  // `fixed` commands where the chord shape can't be expressed as a fixed
  // key (e.g. variable digit). The dispatcher calls this directly.
  customMatch?: (e: KeyboardEvent) => boolean;
  // The chord stands for a range: its modifiers with any digit 1 to 9 (the
  // stored key is a representative "1"). Unlike `fixed`, the modifiers can be
  // rebound; see digitRangeMatches in ./bindings.ts.
  digitRange?: boolean;
};

export const COMMAND_GROUPS: CommandGroup[] = [
  "General",
  "Navigation",
  "View",
  "Tabs",
  "Terminal",
  "Agent",
];

export const COMMANDS: Command[] = [
  {
    id: "shortcuts.open",
    label: "Show keyboard shortcuts",
    group: "General",
    // Mod+? (Shift+/) — the keyboard cheat sheet. Mod+K belongs to the run
    // switcher; Mod+/ is free again (composer.focus moved to Mod+L).
    defaultChords: [mod("/", { shift: true })],
  },
  {
    id: "runSwitcher.open",
    label: "Switch Cora run",
    group: "Navigation",
    // Mod+K — quick access to recent Cora work in registered workspaces.
    defaultChords: [mod("k")],
  },
  // The jump palette and workspace navigation. Per-platform defaults and why:
  // ./workspace-jump-chords.ts. On macOS Ctrl+1..9 is the pinned-session
  // range, so view.selectByIndex answers only Cmd+digit there.
  {
    id: "jump.open",
    label: "Jump to a workspace, tab or agent",
    group: "Navigation",
    defaultChords: [jumpPaletteDefaultChord(IS_MAC)],
  },
  {
    id: "sessions.openPicker",
    label: "Resume a session",
    group: "Navigation",
    defaultChords: [mod("h", { shift: true })],
  },
  {
    id: "agents.openPinned",
    label: "Open pinned session or workspace 1 to 9",
    group: "Navigation",
    defaultChords: [pinnedSessionDefaultChord(IS_MAC)],
    digitRange: true,
  },
  {
    id: "workspace.selectByIndex",
    label: "Switch to workspace 1 to 9",
    group: "Navigation",
    defaultChords: [workspaceIndexDefaultChord(IS_MAC)],
    digitRange: true,
  },
  {
    id: "workspace.back",
    label: "Back to the previous workspace",
    group: "Navigation",
    defaultChords: [workspaceBackDefaultChord(IS_MAC)],
  },
  {
    id: "workspace.forward",
    label: "Forward to the next workspace",
    group: "Navigation",
    defaultChords: [workspaceForwardDefaultChord(IS_MAC)],
  },
  {
    id: "settings.open",
    label: "Open settings",
    group: "General",
    defaultChords: [mod(",")],
  },
  {
    id: "capabilities.open",
    label: "Open Capability Center (tools, skills, memory)",
    group: "General",
    // No default chord: the obvious Mod+Shift+K is CodeMirror's delete-line.
    // Bind one in Settings, Keybindings if you open it often.
    defaultChords: [],
  },
  {
    id: "feedback.open",
    label: "Send feedback to Codara",
    group: "General",
    defaultChords: [],
  },
  {
    id: "automations.open",
    label: "Open Automations",
    group: "Navigation",
    // Mod+Shift+A — jump to the Automations Hub. Free chord (no built-in or
    // browser binding collides with it). The same view is reachable from the
    // tray menu and a matching global accelerator in main.
    defaultChords: [mod("a", { shift: true })],
  },
  {
    id: "usage.open",
    label: "Open Usage",
    group: "Navigation",
    // Mod+Shift+U — free chord, and the only U binding in the table. Opens the
    // token/cost analytics scanned from the provider CLIs' transcripts.
    defaultChords: [mod("u", { shift: true })],
  },
  {
    id: "review.open",
    label: "Review changes",
    group: "Navigation",
    // No default chord: Mod+Shift+G is the editor's find-previous. The Source
    // Control header has a button for it too.
    defaultChords: [],
  },
  {
    id: "worktrees.cleanup",
    label: "Clean up worktrees",
    group: "General",
    // No default chord: an occasional screen. It lists every worktree of the
    // workspaces' repositories with size, activity and merge state, and
    // removes the ones picked under the guarded removal.
    defaultChords: [],
  },
  {
    id: "board.open",
    label: "Open Cora Board",
    group: "Navigation",
    // Mod+Shift+B — free chord: Mod+B is the left sidebar and Mod+Alt+B the
    // right one (which deliberately vacated Mod+Shift+B, see sidebar.toggleRight).
    // The board lives INSIDE the Cora chat now (a sub-view next to Runs): the
    // chord focuses the active chat's Board view, surfacing a chat tab first
    // if the user isn't on one (see the spark:open-cora-board listener).
    defaultChords: [mod("b", { shift: true })],
  },
  {
    id: "session.openInspector",
    label: "Show run details",
    group: "General",
    // Mod+Shift+I — overlay with cost / events / context window / failure
    // tabs against the active chat run. Mod+I alone often triggers DevTools
    // in Chromium contexts, so the inspector lives on its Shifted variant.
    defaultChords: [mod("i", { shift: true })],
  },
  {
    id: "composer.focus",
    label: "Focus chat composer",
    group: "Navigation",
    // Mod+L — a familiar "focus AI chat" convention. Frees Mod+/
    // for the universal Toggle Line Comment chord that editors expect.
    defaultChords: [mod("l")],
  },
  {
    id: "sidebar.toggleLeft",
    label: "Toggle left sidebar",
    group: "View",
    // Mod+B toggles the left rail (workspaces / source control / explorer),
    // mirroring VS Code's primary-sidebar chord.
    defaultChords: [mod("b")],
  },
  {
    id: "sidebar.toggleRight",
    label: "Toggle right sidebar",
    group: "View",
    // Mod+Alt+B toggles the right panel — VS Code's "Toggle Secondary Side
    // Bar" chord (Cmd+Opt+B / Ctrl+Alt+B). Frees Mod+Shift+B (VS Code's Run
    // Build Task muscle memory).
    defaultChords: [mod("b", { alt: true })],
  },
  {
    id: "search.open",
    label: "Search in files",
    group: "Navigation",
    // Mod+Shift+F is the established project-wide content-search chord.
    // Unshifted Mod+F remains local Find in the active terminal/editor.
    defaultChords: [mod("f", { shift: true })],
  },
  {
    id: "terminal.toggle",
    label: "Toggle terminal",
    group: "View",
    // Physical Ctrl+` on every platform — VS Code's terminal-toggle chord.
    // Cmd+` on macOS is the OS "next window" shortcut, so we avoid Mod here.
    defaultChords: [ctrl("`")],
  },
  {
    id: "terminal.newBalancedPane",
    label: "New terminal pane (equal sizes)",
    group: "Terminal",
    // Mod+Alt+D — Windows Terminal's "split pane, automatic". Frees Mod+Shift+T
    // (Reopen Closed Tab in Chrome/VS Code, New Tab in Windows Terminal).
    defaultChords: [mod("d", { alt: true })],
  },
  {
    id: "terminal.splitRight",
    label: "Split terminal pane right",
    group: "Terminal",
    // Native macOS terminal convention: Cmd+D splits right. `mod` keeps the
    // same discoverable default on other platforms while still allowing a
    // user override in Settings.
    defaultChords: [mod("d")],
  },
  {
    id: "terminal.splitDown",
    label: "Split terminal pane down",
    group: "Terminal",
    defaultChords: [mod("d", { shift: true })],
  },
  {
    id: "terminal.closePane",
    label: "Close active terminal pane",
    group: "Terminal",
    // Mod+W is context-aware through tab.close: when a terminal tab has more
    // than one pane it closes the selected pane. Keep this command available
    // for custom bindings without imposing a second default close chord.
    defaultChords: [],
  },
  {
    id: "terminal.toggleZoom",
    label: "Toggle terminal pane zoom",
    group: "Terminal",
    // Mod+Shift+Enter — iTerm2's "Toggle Maximize Pane". Frees Mod+Shift+Z,
    // which is the universal Redo chord an editor must not consume.
    defaultChords: [mod("Enter", { shift: true })],
  },
  {
    id: "terminal.copyContext",
    label: "Copy terminal context",
    group: "Terminal",
    // The active pane's recent output (or its selection) and working
    // directory, ready to paste into an agent. No default chord: the free
    // Ctrl+Alt letters are AltGr characters on many keyboard layouts, which a
    // terminal must keep receiving. The pane toolbar has a button for it.
    defaultChords: [],
  },
  // The next terminal pane (shell or agent CLI) to the right, then on along
  // the tab strip; see ../components/jump/terminal-switch.ts. Literal Ctrl on
  // every platform, since Cmd+Tab is the macOS app switcher. Claude Code's
  // mode cycling is Shift+Tab without Ctrl, so it still reaches the CLI.
  {
    id: "terminal.focusNext",
    label: "Next terminal pane in this workspace",
    group: "Terminal",
    defaultChords: [ctrl("Tab")],
  },
  {
    id: "terminal.focusNextAll",
    label: "Next terminal pane, on into the next workspace",
    group: "Terminal",
    defaultChords: [ctrl("Tab", { shift: true })],
  },
  {
    id: "quickCommands.open",
    label: "Run a quick command",
    group: "Terminal",
    // Mod+Shift+P, the command palette chord of VS Code and Sublime, opens
    // the palette of saved shell commands and agent prompts. Mod+P stays
    // Quick Open.
    defaultChords: [mod("p", { shift: true })],
  },
  {
    id: "view.selectByIndex",
    label: "Switch tab 1 to 9",
    group: "Tabs",
    // Variable-key chord — the digit is the tab index. Not rebindable.
    defaultChords: [mod("1")],
    fixed: true,
    customMatch: (e) =>
      (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      /^[1-9]$/.test(e.key),
  },
  {
    id: "view.zoomIn",
    label: "Zoom in",
    group: "View",
    // On most layouts `+` requires Shift (Shift+= → "+") while Ctrl+= alone
    // produces "=". Our key canonicalizer aliases "+" → "=", so the two
    // defaults below differ only in their shift state.
    defaultChords: [mod("="), mod("=", { shift: true })],
  },
  {
    id: "view.zoomOut",
    label: "Zoom out",
    group: "View",
    defaultChords: [mod("-"), mod("-", { shift: true })],
  },
  {
    id: "view.zoomReset",
    label: "Reset zoom",
    group: "View",
    defaultChords: [mod("0")],
  },
  {
    id: "chat.new",
    label: "New chat",
    group: "Tabs",
    // Mod+Alt+N opens a fresh chat tab. It vacated the bare Mod+N so the
    // agent.cycleEffort chord could take it; the "+" picker's hint is derived
    // from the live binding table, so it follows this default automatically.
    defaultChords: [mod("n", { alt: true })],
  },
  {
    id: "tab.newTerminal",
    label: "New terminal tab",
    group: "Tabs",
    defaultChords: [mod("t")],
  },
  {
    id: "tab.newEditor",
    label: "Quick Open file",
    group: "Tabs",
    // Mod+P — the dominant Quick Open / Go to File chord (VS Code, Sublime).
    // This filters file names and paths; it is deliberately distinct from
    // Mod+F local Find and Mod+Shift+F project-wide content search.
    defaultChords: [mod("p")],
  },
  {
    id: "tab.newPreview",
    label: "New browser tab",
    group: "Tabs",
    // Mod+E — swapped with Open File (which took the standard Mod+P quick-open).
    defaultChords: [mod("e")],
  },
  {
    id: "tab.newWhiteboard",
    label: "New whiteboard",
    group: "Tabs",
    // Mod+Shift+W — free chord: Mod+W is Close tab, and nothing binds the
    // shifted variant by default (terminal.closePane ships unbound; no main-
    // process accelerator claims it either).
    defaultChords: [mod("w", { shift: true })],
  },
  {
    id: "tab.close",
    label: "Close active tab",
    group: "Tabs",
    defaultChords: [mod("w")],
  },
  {
    id: "tab.closeOthers",
    label: "Close other tabs",
    group: "Tabs",
    // Mod+Alt+T — VS Code mac "Close Other Editors". Vacates Mod+Shift+W for
    // terminal.closePane (Windows Terminal's Close-pane chord).
    defaultChords: [mod("t", { alt: true })],
  },
  {
    id: "tab.cycleNext",
    label: "Cycle to next tab",
    group: "Tabs",
    // Ctrl+PageDown / Ctrl+PageUp, the tab chords of Chrome, Firefox and
    // VS Code. Ctrl+Tab steps through terminal panes instead.
    defaultChords: [ctrl("PageDown")],
  },
  {
    id: "tab.cyclePrev",
    label: "Cycle to previous tab",
    group: "Tabs",
    defaultChords: [ctrl("PageUp")],
  },
  // Tab groups from the keyboard. No default chord: the free ones collide
  // with editor and terminal bindings. A group's chip is focusable too: Enter
  // folds it, Shift+F10 opens the same editor.
  {
    id: "tab.group",
    label: "Group active tab (or edit its group)",
    group: "Tabs",
    defaultChords: [],
  },
  {
    id: "tab.ungroup",
    label: "Remove active tab from its group",
    group: "Tabs",
    defaultChords: [],
  },
  // Agent pane spawners. No default chord: the chord-space we'd want
  // (Mod+Shift+C/Mod+Alt+C/…) all collide with built-in or browser
  // bindings. Users bind their own from Settings → Keybindings.
  // "New ... agent pane" starts a new session at once. The "... agent
  // sessions" variants show that agent's past sessions first, as its row in the
  // + menus does. Split on purpose: a binding made for an instant session must
  // not grow a dialog in front of it.
  {
    id: "worker.newClaude",
    label: "New Claude agent pane",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.newCodex",
    label: "New Codex agent pane",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.newGrok",
    label: "New Grok agent pane",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.newPi",
    label: "New Pi agent pane",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.claudeSessions",
    label: "Open Claude agent sessions…",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.codexSessions",
    label: "Open Codex agent sessions…",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.grokSessions",
    label: "Open Grok agent sessions…",
    group: "Agent",
    defaultChords: [],
  },
  {
    id: "worker.piSessions",
    label: "Open Pi agent sessions…",
    group: "Agent",
    defaultChords: [],
  },
  // Model / reasoning-effort chords. They act on whatever the active tab is:
  // a Cora chat gets the same treatment as clicking its composer pills, while
  // a terminal pane hosting a live Claude/Codex CLI gets the matching slash
  // command typed into its REPL, opening the CLI's own picker — `/model`, and
  // `/effort` for Claude Code (Codex has no effort command; its model picker
  // carries reasoning depth, so the effort chord opens that and says so).
  {
    id: "agent.cycleModel",
    label: "Cycle model",
    group: "Agent",
    // Mod+M — no other default in this table uses "m". Known macOS caveat:
    // Electron's stock application menu binds Cmd+M to Minimize (the app never
    // installs its own menu template), so on macOS this may need rebinding.
    defaultChords: [mod("m")],
  },
  {
    id: "agent.cycleEffort",
    label: "Cycle thinking effort",
    group: "Agent",
    // Mod+N, taken over from chat.new (now Mod+Alt+N).
    defaultChords: [mod("n")],
  },
  {
    id: "agent.openModelPicker",
    label: "Open model picker",
    group: "Agent",
    // Mod+Shift+M — opens the composer's model dropdown for arrow-key picking
    // rather than cycling blind.
    defaultChords: [mod("m", { shift: true })],
  },
  {
    id: "agent.openEffortPicker",
    label: "Open thinking effort picker",
    group: "Agent",
    defaultChords: [mod("n", { shift: true })],
  },
  {
    // Stop is not a soft interrupt: it ends the manager turn and kills live
    // workers. Bare Escape already closes menus, the mention picker and
    // overlays, so a stray press must never reach this; Mod+. is the
    // conventional "cancel" chord and nothing else in this table uses it.
    id: "chat.stop",
    label: "Stop Cora",
    group: "Agent",
    defaultChords: [mod(".")],
  },
  {
    // Mirrors VS Code's "Markdown: Open Preview" (Cmd/Ctrl+Shift+V). Only the
    // focused editor reacts, including files inside a split pane.
    id: "markdown.togglePreview",
    label: "Toggle markdown preview",
    group: "View",
    defaultChords: [mod("v", { shift: true })],
  },
  {
    // VS Code's "View: Toggle Word Wrap" is Alt+Z. On macOS Option+Z types a
    // character, which the matcher (it reads e.key) never sees as "z", so
    // there it is Cmd+Option+Z. Only the focused file editor reacts.
    id: "editor.toggleWordWrap",
    label: "Toggle word wrap in the editor",
    group: "View",
    defaultChords: [
      IS_MAC
        ? mod("z", { alt: true })
        : { ctrl: false, meta: false, alt: true, shift: false, key: "z" },
    ],
  },
  {
    // Mod+Shift+E sits next to Mod+E (new browser tab) and is otherwise free.
    // The focused browser tab, or the one docked in the focused cell, reacts.
    id: "browser.pickElement",
    label: "Point at an element to send to an agent",
    group: "View",
    defaultChords: [mod("e", { shift: true })],
  },
  {
    // Mod+Shift+X ("mark"): Alt chords are dead keys on macOS layouts.
    id: "browser.comment",
    label: "Comment on the browser page",
    group: "View",
    defaultChords: [mod("x", { shift: true })],
  },
  {
    // F11 and F12 as in a browser. Bare keys, so they only act while a
    // browser tab is on screen (App's isDisabled); a page in the tab passes
    // them up too (main/browser/guest-chords.ts).
    id: "browser.fullScreen",
    label: "Browser full screen (again for the whole display)",
    group: "View",
    defaultChords: [{ ctrl: false, meta: false, alt: false, shift: false, key: "F11" }],
  },
  {
    id: "browser.devTools",
    label: "Browser developer tools",
    group: "View",
    defaultChords: [{ ctrl: false, meta: false, alt: false, shift: false, key: "F12" }],
  },
];
