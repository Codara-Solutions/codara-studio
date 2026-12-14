import type { PaneChatModel, PaneChatModelChange, PaneChatModels, PaneChatModelTarget } from "@shared/pane-chat-models";
import { bracketedPaste } from "@shared/terminal-text";
import { codexComposerBox, readComposer } from "./agent-composer-screen";
import { CodexTerminalScreen } from "./codex-terminal-screen";
import * as pty from "./pty-manager";
import { codexRewindScreen } from "./terminal-agent-notify";

type Runtime = PaneChatModelTarget["runtime"];
type View = NonNullable<ReturnType<CodexTerminalScreen["alternateFrame"]>>;
type Menu = {
  kind: "models" | "efforts";
  choices: PaneChatModel[];
  selected: number;
  current?: string;
  effort?: string;
  subject?: string;
  above?: boolean;
  below?: boolean;
};
type Idle = { kind: "idle"; lines: string[]; model?: string; effort?: string };
type Frame = Menu | Idle;
type Guard = (commit: () => void) => Promise<void>;

// Limit the Chat controls to the standard steps. A change still needs
// the CLI to highlight the requested level before it can be committed.
const reasoning = ["low", "medium", "high", "xhigh"];
const claudeEfforts = [...reasoning, "max"];
const refused = { models: [], refusal: "Check the model and reasoning in Terminal." };
const stale = { models: [], refusal: "Reopen the model picker. The session or available choices changed." };

function menu(kind: Menu["kind"], choices: PaneChatModel[], selected: number, current?: string): Menu | null {
  if (selected < 0 || !choices[selected] || new Set(choices.map(c => c.id)).size !== choices.length) return null;
  return { kind, choices, selected, current };
}

// Pin the native picker's footer as well as its heading. Enter on the
// reasoning page or Claude's model list changes the user's global default.
function codexMenu(lines: string[]): Menu | null {
  const footer = lines.at(-1);
  const selecting = footer === "enter select · esc back";
  if (!selecting && footer !== "enter default · s session · esc back") return null;
  let header = lines.length - 2;
  while (header >= 0 && lines[header] !== "Select Model and Effort" &&
         !lines[header].startsWith("Select Reasoning Level for ")) header--;
  const model = lines[header] === "Select Model and Effort";
  if (header < 0 || model && !selecting) return null;
  const choices: PaneChatModel[] = [];
  let selected = -1;
  let current: string | undefined;
  const body = lines.slice(header + 1, -1);
  for (const line of body) {
    // Codex leaves the keyboard shortcut column blank after row 9.
    const row = /^(› +)?(?:\d+\. |(?=GPT-\d))(.+?)(?: {2,}|$)/.exec(line);
    if (!row) {
      if (line.startsWith("›")) return null;
      continue;
    }
    const label = row[2].replace(/(?: \((?:current|default)\))+$/, "");
    // At Max or Ultra the CLI starts on a submenu, not an effort. It
    // can be navigated away from but must never receive Enter or S.
    const more = label === "More reasoning…";
    if (model ? !/^GPT-\d[\w.-]*(?: [\w.-]+)?$/i.test(label) :
        !more && !/^(?:Low|Medium|High|Extra high)$/i.test(label)) return null;
    const id = more ? "more" : label === "Extra high" ? "xhigh" : label.toLowerCase().replace(" ", "-");
    if (row[1]) {
      if (selected !== -1 || !model && selecting !== more) return null;
      selected = choices.length;
    }
    if (row[2].includes(" (current)")) {
      if (current) return null;
      current = id;
    }
    choices.push({ id, label, efforts: model ? reasoning : [] });
  }
  const result = menu(model ? "models" : "efforts", choices, selected, current);
  if (result && model) {
    result.above = body.includes("↑");
    result.below = body.includes("↓");
  }
  if (result && !model) result.subject = lines[header].slice("Select Reasoning Level for ".length);
  return result;
}

function claudeMenu(lines: string[], cursorY: number): Menu | null {
  if (lines.at(-1) !== "↑/↓ to navigate · s to use this session only · enter to save · esc to cancel") return null;
  const header = lines.lastIndexOf("Select model");
  if (header < 1 || !/^▔+$/.test(lines[header - 1])) return null;
  const choices: PaneChatModel[] = [];
  let selected = -1;
  let current: string | undefined;
  let effort: string | undefined;
  for (let i = header + 1; i < lines.length; i++) {
    const level = /\b(low|medium|high|xhigh|max) effort(?: \(default\))? ←\/→ to adjust$/i.exec(lines[i]);
    if (level) effort = level[1].toLowerCase();
    const row = /^(❯ )?\d+\. (Default \(recommended\)|Opus|Sonnet|Fable|Haiku)( ✔)? {2,}(.+)$/i.exec(lines[i]);
    if (!row) {
      if (/^(?:❯ )?\d+\. /.test(lines[i])) return null;
      continue;
    }
    const id = row[2].split(" ")[0].toLowerCase();
    const name = /\b((?:Opus|Sonnet|Fable|Haiku) \d+(?:\.\d+)?)\b/i.exec(row[4])?.[1];
    if (!name || id !== "default" && !name.toLowerCase().startsWith(id + " ")) return null;
    if (row[1] && cursorY === i) selected = choices.length;
    if (row[3]) current = id;
    choices.push({ id, label: id === "default" ? "Default (" + name + ")" : name, efforts: claudeEfforts });
  }
  const result = menu("models", choices, selected, current);
  return result && current && effort ? { ...result, effort } : null;
}

function piMenu(lines: string[], cursorY: number): Menu | null {
  if (lines.at(-4) !== "Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel" ||
      lines[cursorY] !== ">" || !/^─+$/.test(lines.at(-3) ?? "")) return null;
  const thinking = lines[cursorY - 4] === "Thinking Level";
  const choices: PaneChatModel[] = [];
  let current: string | undefined;
  let selected = -1;
  for (const line of lines.slice(cursorY + 1, -4)) {
    const row = thinking
      ? /^(→ )?\s*(✓ )?(off|minimal|low|medium|high|xhigh|max) +/.exec(line)
      : /^(→ )?\s*(✓ )?([\w./:+-]+)(?: \(.+\))? \[([\w.-]+)\](?: · default)?$/.exec(line);
    if (!row) continue;
    const id = thinking ? row[3] : row[4] + "/" + row[3];
    if (row[1]) selected = choices.length;
    if (row[2]) current = id;
    choices.push({ id, label: id, efforts: [] });
  }
  return menu(thinking ? "efforts" : "models", choices, selected, current);
}

function parse(view: View, runtime: Runtime): Frame | null {
  const { rows, cols, cursorX, cursorY } = view;
  const lines = rows.map(row => row.map(c => c.ch).join("").trim());
  const rule = (i: number) => lines[i] === "─".repeat(cols);
  if (runtime === "pi") {
    if (!/(?:\d+\.\d%|\?)\/\d+(?:\.\d+)?[kM] \(auto\)/.test(lines.at(-1) ?? "")) return null;
    if (cursorX === 0 && cursorY === rows.length - 4 && !lines[cursorY] && rule(cursorY - 1) && rule(cursorY + 1)) {
      return { kind: "idle", lines };
    }
    return cursorX === 2 ? piMenu(lines, cursorY) : null;
  }
  if (runtime === "codex") {
    const box = codexComposerBox(rows, cols);
    if (!box) return codexMenu(lines);
    if (cursorX !== 2 || cursorY !== box.first || rows[cursorY][0].dim ||
        readComposer(rows, runtime, cols) !== "empty" || lines.includes("Resuming session…")) return null;
    const footer = lines.slice(cursorY + 2);
    const status = footer.map(line => /^(.+?) (low|medium|high|xhigh|max|ultra)(?: fast)? ·/.exec(line)).find(Boolean);
    // Codex animates the empty box between the read and the foreground
    // process check. Compare the transcript and footer across that check.
    return { kind: "idle", lines: [...lines.slice(0, cursorY - 1), ...footer], model: status?.[1], effort: status?.[2] };
  }
  if (runtime !== "claude") return null;
  if (cursorX === 2 && cursorY >= rows.length - 5 && rule(cursorY - 1) && rule(cursorY + 1) &&
      lines[cursorY].startsWith("❯") && readComposer(rows, runtime, cols) === "empty") {
    return { kind: "idle", lines };
  }
  return claudeMenu(lines, cursorY);
}

function waitForFrame(
  screen: CodexTerminalScreen, read: () => Frame | null, expected: (frame: Frame) => boolean,
): Promise<Frame> {
  return new Promise((resolve, reject) => {
    const finish = (frame?: Frame) => {
      unsubscribe();
      clearTimeout(timer);
      if (frame) resolve(frame);
      else reject(new Error("Model picker not recognized"));
    };
    const check = (closed = false) => {
      if (closed) return finish();
      const frame = read();
      if (frame && expected(frame)) finish(frame);
    };
    const timer = setTimeout(() => finish(), 1800);
    const unsubscribe = screen.onFrame(check);
    check();
  });
}

function picker(target: PaneChatModelTarget, screen: CodexTerminalScreen, guard: Guard) {
  const { runtime, paneId } = target;
  function read(): Frame | null {
    if (runtime === "codex" && codexRewindScreen(paneId) !== screen) return null;
    const size = pty.sessionDimensions(paneId);
    if (!size || !screen.matchesSize(size.cols, size.rows)) return null;
    const view = screen.alternateFrame();
    const frame = view && parse(view, runtime);
    if (runtime === "codex" && frame?.kind === "idle" && screen.state() !== "idle") return null;
    return frame;
  }
  async function press(before: Frame, key: string, expected: (frame: Frame) => boolean) {
    await guard(() => {
      if (JSON.stringify(read()) !== JSON.stringify(before)) throw new Error("Model picker changed");
      // A local menu selection is not a turn. Routing this through
      // noteTerminalUserInput would start one for the slash command.
      pty.write(paneId, key);
    });
    return waitForFrame(screen, read, expected);
  }
  async function open(idle: Idle, kind: Menu["kind"]): Promise<Menu> {
    const key = bracketedPaste(kind === "models" ? "/model" : "/thinking") + "\r";
    return await press(idle, key, f => f.kind === kind) as Menu;
  }
  async function close(before: Menu): Promise<Idle> {
    return await press(before, "\x1b", f => f.kind === "idle") as Idle;
  }
  async function cancel(): Promise<void> {
    let active = read();
    if (runtime === "codex" && active?.kind === "efforts") {
      active = await press(active, "\x1b", f => f.kind === "models");
    }
    if (active && active.kind !== "idle") await close(active);
  }
  async function highlight(before: Menu, id: string): Promise<Menu> {
    const index = before.choices.findIndex(choice => choice.id === id);
    if (index < 0) throw new Error("Choice unavailable");
    const distance = index - before.selected;
    if (!distance) return before;
    const keys = (distance > 0 ? "\x1b[B" : "\x1b[A").repeat(Math.abs(distance));
    return await press(before, keys, f => f.kind === before.kind && f.subject === before.subject &&
      f.choices[f.selected]?.id === id && (runtime === "pi" && f.kind === "models"
        // Pi scrolls a ten-row window as the selection crosses the middle.
        // Match every shared row relative to the selected provider/model.
        ? f.choices.every((item, i) => {
            const prior = before.choices[index + i - f.selected];
            return !prior || item.id === prior.id;
          })
        : JSON.stringify(f.choices) === JSON.stringify(before.choices))) as Menu;
  }
  return { read, press, open, close, highlight, cancel };
}

type Picker = ReturnType<typeof picker>;

// Codex shows a sliding window of models. Move just beyond each visible
// edge and verify the overlap before adding any newly visible choices.
async function codexPages(ui: Picker, first: Menu, target?: string) {
  let page = first;
  const found = () => target !== undefined && page.choices.some(c => c.id === target);
  if (page.above && !found()) {
    page = await ui.press(page, "\x1b[H", f => f.kind === "models" && !f.above && f.selected === 0) as Menu;
  }
  const models = [...page.choices];
  while (page.below && !found() && models.length < 32) {
    const down = "\x1b[B".repeat(page.choices.length - page.selected);
    page = await ui.press(page, down, f => f.kind === "models" && !!f.above && f.selected > 0 &&
      f.choices.slice(0, f.selected).every((item, i) => item.id === models.at(i - f.selected)?.id) &&
      !models.some(item => item.id === f.choices[f.selected].id)) as Menu;
    models.push(...page.choices.slice(page.selected));
  }
  if (new Set(models.map(c => c.id)).size !== models.length ||
      !target && first.current && !models.some(c => c.id === first.current)) throw new Error("Ambiguous Codex picker");
  return { page, models };
}

async function list(ui: Picker, runtime: Runtime, start: Idle, menu: Menu): Promise<PaneChatModels> {
  const { page, models } = runtime === "codex" ? await codexPages(ui, menu) : { page: menu, models: menu.choices };
  const idle = await ui.close(page);
  let effort = menu.effort ?? start.effort;
  if (runtime === "pi" && menu.current && idle.lines.at(-1)?.includes(" • ")) {
    // Pi exposes the thinking levels for its current model only.
    const options = await ui.open(idle, "efforts");
    await ui.close(options);
    effort = options.current;
    const active = menu.choices.find(c => c.id === menu.current);
    if (active) active.efforts = options.choices.map(c => c.id);
  }
  return { models, model: menu.current, effort, refusal: null };
}

async function apply(ui: Picker, menu: Menu, change: PaneChatModelChange): Promise<PaneChatModels> {
  const { runtime, model, effort } = change;
  let active = await ui.highlight(menu, model);
  const choice = active.choices[active.selected];
  let selectedEffort = effort ?? (runtime === "pi" ? undefined : active.effort);
  if (runtime === "pi") {
    if (effort) {
      if (model !== menu.current) return stale;
      active = await ui.open(await ui.close(active), "efforts");
      active = await ui.highlight(active, effort);
    }
    const label = model.slice(model.indexOf("/") + 1);
    const expected = effort ? "Thinking level: " + effort : "Model: " + label;
    const suffix = effort === "off" ? "thinking off" : effort;
    await ui.press(active, "\r", f => {
      if (f.kind !== "idle" || !f.lines.includes(expected)) return false;
      const [modelLine, level] = f.lines.at(-1)!.split(" • ");
      return modelLine.endsWith(" " + label) && (!suffix || level === suffix);
    });
  } else if (runtime === "codex") {
    active = await ui.press(active, "\r", f => f.kind === "efforts" && f.subject === choice.label) as Menu;
    if (effort) active = await ui.highlight(active, effort);
    const selected = active.choices[active.selected].id;
    if (!reasoning.includes(selected)) throw new Error("Unverified reasoning level");
    selectedEffort = selected;
    const expected = "• Model changed to " + model + " " + selected + " for this session only";
    await ui.press(active, "s", f => f.kind === "idle" && f.lines.includes(expected) &&
      f.model === choice.label && f.effort === selected);
  } else {
    if (effort && effort !== active.effort) {
      const distance = claudeEfforts.indexOf(effort) - claudeEfforts.indexOf(active.effort!);
      const keys = (distance > 0 ? "\x1b[C" : "\x1b[D").repeat(Math.abs(distance));
      active = await ui.press(active, keys, f => f.kind === "models" && f.effort === effort &&
        f.choices[f.selected]?.id === model) as Menu;
    }
    const name = choice.label.replace(/^Default \((.+)\)$/, "$1");
    await ui.press(active, "s", f => {
      if (f.kind !== "idle") return false;
      const index = f.lines.lastIndexOf("❯ /model");
      if (index < 0) return false;
      const reply = f.lines.slice(index + 1).join(" ").replace(/\s+/g, " ");
      const prefix = "⎿ Set model to " + name + (model === "default" ? " (default)" : "") + " for this session only";
      return reply.startsWith(prefix) && (!effort || effort === menu.effort ||
        reply.toLowerCase().startsWith(prefix.toLowerCase() + " with " + effort + " effort"));
    });
  }
  return { models: [], model: choice.label, effort: selectedEffort, refusal: null };
}

// An apply must follow this exact pane's inventory with no intervening
// terminal input. Never paste the renderer-provided model or level.
const offers = new Map<string, { identity: string; input: number; result: PaneChatModels }>();

export async function selectPaneChatModel(
  target: PaneChatModelTarget, change: PaneChatModelChange | undefined, guard: Guard,
): Promise<PaneChatModels> {
  const { paneId, identity, runtime } = target;
  const offer = offers.get(paneId);
  offers.delete(paneId);
  if (change) {
    const model = offer?.result.models.find(c => c.id === change.model);
    if (!offer || offer.identity !== identity || offer.input !== pty.inputRevision(paneId) ||
        !model || change.effort !== undefined && !model.efforts.includes(change.effort)) return stale;
  }
  const size = pty.sessionDimensions(paneId);
  if (!size || size.cols < 80 || size.rows < 20) return refused;
  const screen = runtime === "codex" ? codexRewindScreen(paneId) : new CodexTerminalScreen(size.cols, size.rows);
  if (!screen) return refused;
  const ui = picker(target, screen, guard);
  let untap: (() => void) | undefined;
  let opened = false;
  try {
    if (runtime !== "codex") {
      for (const chunk of pty.readTailChunks(paneId, 4 * 1024 * 1024) ?? []) screen.write(chunk);
      untap = pty.tap(paneId, chunk => screen.write(chunk));
    }
    await screen.settled();
    const start = ui.read();
    if (start?.kind !== "idle") return refused;
    let menu = await ui.open(start, "models");
    opened = true;
    let result: PaneChatModels;
    if (change) {
      const current = menu.current;
      if (current === offer?.result.model && runtime === "codex") menu = (await codexPages(ui, menu, change.model)).page;
      const model = menu.choices.find(c => c.id === change.model);
      if (current !== offer?.result.model || !model ||
          model.label !== offer?.result.models.find(c => c.id === change.model)?.label) {
        await ui.close(menu);
        return stale;
      }
      result = await apply(ui, menu, change);
    } else {
      result = await list(ui, runtime, start, menu);
    }
    await guard(() => {
      if (ui.read()?.kind !== "idle") throw new Error("Model picker still open");
      if (!change) {
        if (offers.size >= 64) offers.delete(offers.keys().next().value!);
        offers.set(paneId, { identity, input: pty.inputRevision(paneId), result });
      }
    });
    return result;
  } catch {
    // Unknown screens and intervening terminal input belong to the user.
    // A recognized picker we still own can be closed one level at a time.
    if (opened) await ui.cancel();
    if (ui.read()?.kind !== "idle") throw new Error("Unconfirmed model picker state");
    return refused;
  } finally {
    untap?.();
    if (runtime !== "codex") screen.dispose();
  }
}
