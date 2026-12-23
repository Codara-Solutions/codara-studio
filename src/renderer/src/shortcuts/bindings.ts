import {
  chordEquals,
  chordFromStorage,
  chordMatches,
  chordToAria,
  chordToDisplay,
  chordToHint,
  chordToStorage,
  type Chord,
} from "./chord";
import { IS_MAC } from "./platform";
import {
  COMMANDS,
  type Command,
  type CommandId,
} from "./commands";

// A user override per command id:
//   - `string` (serialized chord) → user-bound chord. Replaces the defaults.
//   - `null` → user explicitly unbound the command. No chord triggers it.
//   - missing key → use defaults.
//
// We keep the storage shape narrow so future migrations (e.g. multi-chord
// overrides) can extend it without churning existing files.
export type KeybindingOverrides = Partial<Record<CommandId, string | null>>;

export type EffectiveBinding = {
  command: Command;
  // The list of chords that triggers this command. Empty when the user
  // unbound the default and didn't bind a replacement.
  chords: Chord[];
  // Whether the user has customized the chord (used by the settings UI to
  // show "modified" + "reset" affordances).
  customized: boolean;
};

export type BindingTable = ReadonlyArray<EffectiveBinding>;

// Build the runtime binding table. Default chords are used unless the user
// has an entry in `overrides` for that command. The `fixed` commands
// (variable-key chords) ignore overrides entirely.
export function buildBindingTable(overrides: KeybindingOverrides): BindingTable {
  return COMMANDS.map<EffectiveBinding>((command) => {
    if (command.fixed) {
      return { command, chords: command.defaultChords, customized: false };
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, command.id)) {
      return { command, chords: command.defaultChords, customized: false };
    }
    const raw = overrides[command.id];
    if (raw === null) {
      return { command, chords: [], customized: true };
    }
    if (typeof raw !== "string") {
      return { command, chords: command.defaultChords, customized: false };
    }
    const parsed = chordFromStorage(raw);
    if (!parsed) {
      // Corrupt entry — fall back to defaults rather than disabling the
      // command silently.
      return { command, chords: command.defaultChords, customized: false };
    }
    return { command, chords: [parsed], customized: true };
  });
}

function bindingMatches(binding: EffectiveBinding, e: KeyboardEvent): boolean {
  const cmd = binding.command;
  if (cmd.customMatch) return cmd.customMatch(e);
  if (cmd.digitRange) return binding.chords.some((chord) => digitRangeMatches(chord, e) !== null);
  return binding.chords.some((chord) => chordMatches(chord, e));
}

/** The key hint ("Alt+Z") for a command as bound now, with the user's overrides; "" when unbound. */
export function commandHint(overrides: KeybindingOverrides, id: CommandId): string {
  const chord = buildBindingTable(overrides).find((b) => b.command.id === id)?.chords[0];
  return chord ? chordToHint(chord) : "";
}

/**
 * One digit of a range command as bound now ("Alt+3", "⌃3" on macOS); ""
 * when unbound, or when the user bound another command to those keys (they
 * win, so the hint would name keys that do something else).
 */
export function digitRangeHint(table: BindingTable, id: CommandId, digit: number): string {
  const binding = table.find((b) => b.command.id === id);
  const chord = binding?.command.digitRange ? binding.chords[0] : undefined;
  if (!chord || hiddenDefaults(table, id).some((hidden) => hidden.chord === chord)) return "";
  return chordToHint({ ...chord, key: String(digit) });
}

/** A visible tab's shortcut, unless a user binding takes that digit. */
export function tabPositionChord(table: BindingTable, position: number): Chord | undefined {
  const key = String(position);
  if (!isRangeDigit(key)) return undefined;
  const command = "view.selectByIndex";
  const base = table.find((binding) => binding.command.id === command)?.chords[0];
  if (!base || findBinding(table, syntheticEvent(base, key))?.command.id !== command) return undefined;
  return { ...base, key };
}

/** The key caps for a command as bound now ("Ctrl", "Shift", "H"); empty when unbound. */
export function commandKeys(table: BindingTable, id: CommandId, mac: boolean = IS_MAC): string[] {
  const binding = table.find((b) => b.command.id === id);
  return binding ? bindingChips(binding, (chord) => chordToDisplay(chord, mac)) : [];
}

/** The `aria-keyshortcuts` value for a command as bound now; undefined when unbound or a digit range. */
export function commandAriaKeys(table: BindingTable, id: CommandId): string | undefined {
  const binding = table.find((b) => b.command.id === id);
  if (!binding || binding.command.digitRange || binding.command.customMatch) return undefined;
  return binding.chords.length ? binding.chords.map(chordToAria).join(" ") : undefined;
}

/**
 * Whether a terminal keeps this chord for itself. Alt+Z is a shell's meta-z
 * (readline, zsh) and the word wrap toggle only acts on a file editor.
 */
export function terminalKeepsChord(id: CommandId, target: EventTarget | null): boolean {
  if (id !== "editor.toggleWordWrap") return false;
  const closest = (target as Element | null)?.closest;
  return typeof closest === "function" && !!(target as Element).closest(".codara-terminal-session");
}

// Find which command should fire for a given event: the first match in
// registration order (matching the legacy SHORTCUTS loop), except that a
// chord the user bound beats one a command ships with. Keybindings says
// "Replaces ..." when a recorded chord is taken, and a default added in an
// update must not silently take over a chord someone already bound.
export function findBinding(
  table: BindingTable,
  e: KeyboardEvent,
): EffectiveBinding | undefined {
  let firstMatch: EffectiveBinding | undefined;
  for (const binding of table) {
    if (!bindingMatches(binding, e)) continue;
    if (binding.customized) return binding;
    // Ctrl+B is tmux's prefix and readline's backward-char. Keep Cmd+B on macOS.
    if (binding.command.id === "sidebar.toggleLeft" && e.ctrlKey &&
        (e.target as Element | null)?.closest?.(".xterm-helper-textarea")) continue;
    firstMatch ??= binding;
  }
  return firstMatch;
}

// Look up bindings that share the same chord (used by the settings UI to
// surface conflicts when the user tries to assign a chord that another
// command is already bound to). Returns commands other than `exclude` that
// match.
export function findConflicts(
  table: BindingTable,
  chord: Chord,
  exclude?: CommandId,
): EffectiveBinding[] {
  const out: EffectiveBinding[] = [];
  const recordingRange = table.find((b) => b.command.id === exclude)?.command.digitRange === true;
  for (const binding of table) {
    if (binding.command.id === exclude) continue;
    if (binding.command.customMatch) {
      // A chord or digit range recorded over a fixed command (Switch tab 1
      // to 9) takes those keys from it, so name it even though it cannot be
      // rebound.
      if (binding.command.customMatch(syntheticEvent(chord, recordingRange ? "1" : chord.key))) {
        out.push(binding);
      }
      continue;
    }
    if (binding.command.fixed) continue;
    for (const existing of binding.chords) {
      const clash =
        recordingRange || binding.command.digitRange
          ? sameModifiers(chord, existing) &&
            isRangeDigit(recordingRange ? existing.key : chord.key)
          : chordEquals(chord, existing);
      if (clash) {
        out.push(binding);
        break;
      }
    }
  }
  return out;
}

export interface HiddenDefault {
  /** The command's own default chord that no longer reaches it. */
  chord: Chord;
  /** The command the user bound to that chord. */
  by: EffectiveBinding;
}

// Default chords of `id` that a user binding on another command now takes
// (findBinding lets a chord the user bound beat one a command ships with). A
// command the user rebound or unbound has no default in effect, so it has
// none to lose. Lets Keybindings say so, for example after an update gives a
// command a default that someone already bound to something else.
export function hiddenDefaults(table: BindingTable, id: CommandId): HiddenDefault[] {
  const binding = table.find((b) => b.command.id === id);
  if (!binding || binding.customized || binding.command.fixed) return [];
  const out: HiddenDefault[] = [];
  for (const chord of binding.chords) {
    const by = findConflicts(table, chord, id).find((other) => other.customized);
    if (by) out.push({ chord, by });
  }
  return out;
}

// ── Digit ranges ────────────────────────────────────────────────────────────
// A `digitRange` command binds its chord's modifiers to every digit 1 to 9.
// The digit comes from `code` when `key` is not one (AZERTY digits need Shift,
// Option+digit types a symbol on macOS), so the range works on any layout.

function isRangeDigit(key: string): boolean {
  return /^[1-9]$/.test(key);
}

function sameModifiers(a: Chord, b: Chord): boolean {
  return a.ctrl === b.ctrl && a.meta === b.meta && a.alt === b.alt && a.shift === b.shift;
}

/** The digit 1 to 9 a key event carries, or null. */
export function digitFromEvent(e: Pick<KeyboardEvent, "key" | "code">): number | null {
  if (isRangeDigit(e.key)) return Number(e.key);
  const fromCode = /^Digit([1-9])$/.exec(e.code ?? "");
  return fromCode ? Number(fromCode[1]) : null;
}

/** The digit when `e` is `chord`'s modifiers plus a digit 1 to 9, else null. */
export function digitRangeMatches(chord: Chord, e: KeyboardEvent): number | null {
  // Bare digits (or Shift+digit) must keep typing numbers everywhere.
  if (!chord.ctrl && !chord.meta && !chord.alt) return null;
  if (
    e.ctrlKey !== chord.ctrl ||
    e.metaKey !== chord.meta ||
    e.altKey !== chord.alt ||
    e.shiftKey !== chord.shift
  ) {
    return null;
  }
  // AltGr reports Ctrl+Alt on Windows; a character typed with it is text.
  if (typeof e.getModifierState === "function" && e.getModifierState("AltGraph")) return null;
  // Alt plus numpad digits types a character by its code on Windows
  // (Alt+0233 is é), so only the digit row counts while Alt is held.
  if (e.altKey && /^Numpad/.test(e.code ?? "")) return null;
  return digitFromEvent(e);
}

/** Whether a recorded chord can stand for a digit range at all. */
export function isUsableDigitRangeChord(chord: Chord): boolean {
  return chord.ctrl || chord.meta || chord.alt;
}

function syntheticEvent(chord: Chord, key: string): KeyboardEvent {
  return {
    key,
    code: isRangeDigit(key) ? `Digit${key}` : "",
    ctrlKey: chord.ctrl,
    metaKey: chord.meta,
    altKey: chord.alt,
    shiftKey: chord.shift,
    getModifierState: () => false,
  } as unknown as KeyboardEvent;
}

/** Key chips for a binding: a digit range shows its modifiers and "1…9". */
export function bindingChips(
  binding: EffectiveBinding,
  display: (chord: Chord) => string[],
): string[] {
  const chord = binding.chords[0];
  if (!chord) return [];
  if (binding.command.digitRange || binding.command.id === "view.selectByIndex") {
    return [...display(chord).slice(0, -1), "1…9"];
  }
  return display(chord);
}

// Helpers for the settings UI to compute the override patch needed to
// either set a chord or reset to defaults.
export function overrideForChord(chord: Chord): string {
  return chordToStorage(chord);
}

export function unboundOverride(): null {
  return null;
}
