import { syntaxTree } from "@codemirror/language";
import { findClusterBreak, Prec, StateEffect, StateField, type EditorState, type Text } from "@codemirror/state";
import { EditorView, keymap, showTooltip, type Command, type Tooltip } from "@codemirror/view";

export function frontmatterEnd(doc: Text): number {
  if (!/^\uFEFF?(---|\+\+\+)\s*$/.test(doc.line(1).text)) return -1;
  const marker = doc.line(1).text.trim();
  for (let i = 2; i <= Math.min(doc.lines, 500); i++) {
    const line = doc.line(i);
    if (line.text.trimEnd() === marker || (marker === "---" && line.text === "...")) return line.to;
  }
  return -1;
}

function literal(state: EditorState) {
  const pos = state.selection.main.head;
  if (pos <= frontmatterEnd(state.doc)) return true;
  let node = syntaxTree(state).resolve(pos, -1);
  while (true) {
    if (["FencedCode", "CodeBlock", "HTMLBlock", "HTMLTag"].includes(node.name)) return true;
    if (!node.parent) return false;
    node = node.parent;
  }
}

interface Block {
  icon: string;
  label: string;
  keywords?: string;
  insert: string;
  select?: [number, number];
}

const blocks: Block[] = [
  { icon: "H1", label: "Heading 1", keywords: "title", insert: "# " },
  { icon: "H2", label: "Heading 2", insert: "## " },
  { icon: "H3", label: "Heading 3", insert: "### " },
  { icon: "☐", label: "Checklist", keywords: "task todo", insert: "- [ ] " },
  { icon: "•", label: "Bulleted list", insert: "- " },
  { icon: "1.", label: "Numbered list", keywords: "ordered", insert: "1. " },
  { icon: "▦", label: "Table", insert: "| Column 1 | Column 2 |\n| --- | --- |\n|   |   |\n", select: [2, 10] },
  { icon: "❝", label: "Quote", insert: "> " },
  { icon: "<>", label: "Code block", insert: "```\n\n```\n", select: [4, 4] },
  { icon: "─", label: "Divider", keywords: "horizontal rule", insert: "***\n" },
];

function insertBlock(view: EditorView, block: Block) {
  const { doc, selection } = view.state;
  const line = doc.lineAt(selection.main.head);
  const gap = line.number > 1 && doc.line(line.number - 1).text.trim() ? "\n" : "";
  const start = line.from + gap.length;
  const [anchor, head] = block.select ?? [block.insert.length, block.insert.length];
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: gap + block.insert },
    selection: { anchor: start + anchor, head: start + head },
    scrollIntoView: true,
    userEvent: "input.complete",
  });
}

interface Menu { from: number; options: Block[]; index: number }
const navigate = StateEffect.define<number | null>();

function tooltip(menu: Menu | null): Tooltip | null {
  if (!menu) return null;
  return {
    pos: menu.from,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "md-commands";
      dom.setAttribute("role", "listbox");
      dom.setAttribute("aria-label", "Insert block");
      menu.options.forEach((block, index) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(index === menu.index));
        const icon = document.createElement("span");
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = block.icon;
        button.append(icon, block.label);
        button.onmousedown = e => e.preventDefault();
        button.onclick = () => insertBlock(view, block);
        dom.appendChild(button);
      });
      return { dom, mount() {
        const item = dom.children[menu.index] as HTMLElement;
        dom.scrollTop = Math.max(0, item.offsetTop + item.offsetHeight - dom.clientHeight + 4);
      } };
    },
  };
}

const menu = StateField.define<Menu | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(navigate)) {
        if (effect.value === null || !value) return null;
        const count = value.options.length;
        return { ...value, index: (value.index + effect.value + count) % count };
      }
    }
    if (!tr.docChanged) return tr.selection ? null : value;
    const { main, ranges } = tr.newSelection;
    if (!main.empty || ranges.length > 1 || (!tr.isUserEvent("input.type") && !value)) return null;
    const line = tr.newDoc.lineAt(main.head);
    if (main.head !== line.to || !/^\/[\w ]{0,30}$/.test(line.text) || literal(tr.state)) return null;
    const query = line.text.slice(1).toLowerCase();
    const options = blocks.filter(b => [b.label.toLowerCase(), b.icon.toLowerCase(), b.keywords ?? ""].some(s => s.includes(query)));
    return options.length ? { from: line.from, options, index: 0 } : null;
  },
  provide: field => showTooltip.from(field, tooltip),
});

function move(delta: number | null): Command {
  return view => {
    if (!view.state.field(menu)) return false;
    view.dispatch({ effects: navigate.of(delta) });
    return true;
  };
}

const accept: Command = view => {
  const current = view.state.field(menu);
  if (!current) return false;
  insertBlock(view, current.options[current.index]!);
  return true;
};

function inlineSelection(state: EditorState) {
  const { from, to } = state.selection.main;
  if (from === to || state.selection.ranges.length > 1 || state.doc.lineAt(from).to < to || literal(state)) return null;
  const text = state.sliceDoc(from, to);
  if (!text.trim()) return null;
  return { from: to - text.trimStart().length, to: from + text.trimEnd().length };
}

function toggle(mark: string): Command {
  return view => {
    const { state } = view;
    const selection = inlineSelection(state);
    if (!selection) return false;
    const { from, to } = selection;
    const n = mark.length;
    const opening = syntaxTree(state).resolve(from, -1);
    const around = opening.to === from && opening.from === from - n &&
      state.sliceDoc(opening.from, from) === mark && state.sliceDoc(to, to + n) === mark;
    const start = around ? from - n : from + n;
    view.dispatch({
      changes: around
        ? [{ from: from - n, to: from }, { from: to, to: to + n }]
        : [{ from, insert: mark }, { from: to, insert: mark }],
      selection: { anchor: start, head: start + to - from },
      userEvent: "input.format",
    });
    return true;
  };
}

function formatBar(state: EditorState): Tooltip | null {
  const selection = inlineSelection(state);
  if (!selection) return null;
  return {
    pos: selection.from, above: true,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "md-formats";
      dom.setAttribute("role", "toolbar");
      dom.setAttribute("aria-label", "Format text");
      for (const [label, icon, mark] of [
        ["Bold", "B", "**"], ["Italic", "I", "*"], ["Strikethrough", "S", "~~"], ["Inline code", "<>", "`"],
      ] as const) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = icon;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.onmousedown = e => e.preventDefault();
        button.onclick = () => toggle(mark)(view);
        dom.appendChild(button);
      }
      return { dom };
    },
  };
}

// Use the parser's delimiters so an escaped vertical bar stays inside its cell.
function nextCell(direction: 1 | -1): Command {
  return view => {
    const { state } = view;
    const { main, ranges } = state.selection;
    if (ranges.length > 1 || main.from <= frontmatterEnd(state.doc)) return false;
    let row = syntaxTree(state).resolve(main.from, 1);
    while (row.name !== "TableHeader" && row.name !== "TableRow") {
      if (!row.parent) return false;
      row = row.parent;
    }
    if (main.to > row.to) return false;
    const positions = (node: typeof row) => {
      const cells: { from: number; to: number }[] = [];
      let start = node.from;
      for (const pipe of node.getChildren("TableDelimiter")) {
        if (pipe.from > start) cells.push({ from: start, to: pipe.from });
        start = pipe.to;
      }
      if (node.to > start) cells.push({ from: start, to: node.to });
      return cells;
    };
    const cells = positions(row);
    const index = cells.findIndex(c => c.from <= main.from && c.to >= main.to);
    if (index < 0) return false;
    let target: typeof cells[number] | undefined = cells[index + direction];
    if (!target) {
      const adjacent = direction === 1 ? row.nextSibling : row.prevSibling;
      const next = adjacent?.name === "TableDelimiter"
        ? (direction === 1 ? adjacent.nextSibling : adjacent.prevSibling)
        : adjacent;
      if (next) target = positions(next).at(direction === 1 ? 0 : -1);
    }
    if (!target) {
      const anchor = direction === 1 ? Math.min(row.to + 1, state.doc.length) : row.from;
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
    } else {
      const text = state.sliceDoc(target.from, target.to);
      const anchor = text.trim() ? target.to - text.trimStart().length : target.from + Math.floor(text.length / 2);
      view.dispatch({ selection: { anchor, head: anchor + text.trim().length }, scrollIntoView: true });
    }
    return true;
  };
}

// Backspace after a link would otherwise delete its invisible destination.
// Delete a visible character instead, removing both delimiters with the last one.
function deleteInline(forward: boolean): Command {
  return view => {
    const { state } = view;
    const { main, ranges } = state.selection;
    if (!main.empty || ranges.length !== 1 || literal(state)) return false;
    const line = state.doc.lineAt(main.head);
    let node = syntaxTree(state).resolve(main.head, forward ? 1 : -1);
    while (node.parent) {
      const link = node.name === "Link" || node.name === "Image";
      if (link || ["Emphasis", "StrongEmphasis", "Strikethrough", "InlineCode"].includes(node.name)) {
        const start = node.firstChild?.to;
        const close = link ? node.getChildren("LinkMark")[1] : node.lastChild;
        if (!close || start == null || (link && close.to === node.to)) return false;
        const end = close.from;
        if (start >= end || start < line.from || end > line.to) return false;
        const pos = forward ? start : end;
        if (main.head !== pos && main.head !== (forward ? node.from : node.to)) return false;
        const other = line.from + findClusterBreak(line.text, pos - line.from, forward);
        const last = other === (forward ? end : start);
        const from = last ? node.from : Math.min(pos, other);
        const to = last ? node.to : Math.max(pos, other);
        view.dispatch({
          changes: { from, to }, selection: { anchor: from },
          userEvent: forward ? "delete.forward" : "delete.backward",
        });
        return true;
      }
      node = node.parent;
    }
    return false;
  };
}

const continueTask: Command = view => {
  const { state } = view;
  const { main, ranges } = state.selection;
  const line = state.doc.lineAt(main.head);
  const marker = /^(\s*[-+*] )\[[ xX]\] /.exec(line.text);
  if (!marker || !main.empty || main.head !== line.to || ranges.length !== 1 || literal(state)) return false;
  const exiting = line.text.trimEnd().length < marker[0].length;
  const insert = exiting ? "" : "\n" + marker[1] + "[ ] ";
  const from = exiting ? line.from : line.to;
  view.dispatch({
    changes: { from, to: line.to, insert }, selection: { anchor: from + insert.length },
    scrollIntoView: true, userEvent: "input",
  });
  return true;
};

export const markdownCommands = [
  menu,
  showTooltip.compute(["selection", "doc"], formatBar),
  EditorView.focusChangeEffect.of((_, focused) => focused ? null : navigate.of(null)),
  Prec.highest(keymap.of([
    { key: "ArrowUp", run: move(-1) },
    { key: "ArrowDown", run: move(1) },
    { key: "Escape", run: move(null) },
    { key: "Enter", run: accept },
    { key: "Tab", run: accept },
    { key: "Tab", run: nextCell(1), shift: nextCell(-1) },
    { key: "Enter", run: continueTask },
    { key: "Backspace", run: deleteInline(false) },
    { key: "Delete", run: deleteInline(true) },
    // Mod+B is the workspace sidebar shortcut.
    { key: "Mod-Shift-b", run: toggle("**") },
    { key: "Mod-i", run: toggle("*") },
  ])),
];
