import { layTabs, type OpenedDocx } from "./docxPage";
import {
  applyEdits, BLOCKED, markRange, paraText, parasAt, readParagraphs, replaceRange,
  type Edits, type Item, type Mark, type Para, type Place, type Source,
} from "./docxXml";

// Typing on the drawn pages of a Word file. Every change goes to the model in
// docxXml.ts and the paragraphs it touched are drawn again from there, so the
// browser never rewrites the page by its own rules. Only an input method (an
// accent, Japanese) types into the page itself, until its text is final.

interface RunLook {
  el: HTMLElement;
  link?: HTMLElement;
}
type ParaLook = HTMLElement | { style: string };

export interface DocxEditor {
  enable: (on: boolean) => void;
  toggle: (mark: Mark) => void;
  active: (mark: Mark) => boolean;
  step: (back: boolean) => void;
  canStep: (back: boolean) => boolean;
  edits: () => Edits;
  xml: () => string;
}

interface Hooks {
  onChange: () => void;
  onSelect: () => void;
  onHint: (text: string) => void;
  zoom: () => number;
}

const paras = (host: HTMLElement, n: number) => [...host.querySelectorAll<HTMLElement>(`p[data-wp="${n}"]`)];

/** What a drawn piece says, in the model's characters. */
function drawnText(node: Node): string {
  if (node.nodeType === 3) return (node as Text).data;
  if (node.nodeName === "BR") return (node as HTMLElement).dataset.fill === undefined ? "\n" : "";
  if ((node as Element).classList?.contains("docx-tab")) return "\t";
  let text = "";
  node.childNodes.forEach((child) => (text += drawnText(child)));
  return text;
}

export function createDocxEditor(host: HTMLElement, opened: OpenedDocx, hooks: Hooks): DocxEditor {
  const base = opened.xml!;
  const sources: Source[] = readParagraphs(base);
  const wrapper = host.querySelector<HTMLElement>(".docx-wrapper")!;
  let edits: Edits = new Map();
  type Step = { edits: Edits; from: Place; to: Place };
  let undo: Step[] = [];
  let redo: Step[] = [];
  let lastTyped = { time: 0, n: -1, i: -1, at: -1 };
  let pending: Partial<Record<Mark, boolean>> = {};
  let composing: { from: Place; to: Place } | null = null;

  // Each run keeps the element docx-preview drew it with. Where the page and
  // the file do not say the same, the paragraph stays locked.
  const drawn = new Set<number>();
  for (const p of wrapper.querySelectorAll<HTMLElement>("article p[data-wp]")) {
    const n = Number(p.dataset.wp);
    const source = sources[n];
    if (!source?.para) continue;
    const spans = [...p.children].flatMap((el): RunLook[] =>
      el.nodeName === "A"
        ? [...el.children].map((run) => ({ el: run as HTMLElement, link: el.cloneNode(false) as HTMLElement }))
        : el.id && !el.childNodes.length ? [] : [{ el: el as HTMLElement }],
    );
    const runs = source.para.items.filter((item) => item.src?.startsWith("<w:r"));
    if (drawn.has(n) || spans.length !== runs.length || runs.some((run, i) => run.text !== drawnText(spans[i].el))) {
      source.para = undefined;
      continue;
    }
    drawn.add(n);
    runs.forEach((run, i) => {
      const { el, link } = spans[i];
      const shell = el.cloneNode(false) as HTMLElement;
      const raised = el.firstElementChild;
      if (raised && /^SU[BP]$/.test(raised.nodeName)) shell.append(raised.cloneNode(false));
      run.look = { el: shell, link } satisfies RunLook;
    });
    source.para.look = p.cloneNode(false);
  }
  sources.forEach((source, n) => {
    if (!drawn.has(n)) source.para = undefined;
  });

  const lock = (el: HTMLElement, what: string) => {
    el.contentEditable = "false";
    el.dataset.lock = "";
    el.title = `This has ${what}. Change it in Word.`;
  };

  function runEl(item: Item): HTMLElement {
    const el = (item.look as RunLook | undefined)?.el.cloneNode(true) as HTMLElement ?? document.createElement("span");
    const { b, i, u } = item.marks ?? {};
    if (b !== undefined) el.style.fontWeight = b ? "bold" : "normal";
    if (i !== undefined) el.style.fontStyle = i ? "italic" : "normal";
    if (u !== undefined) el.style.textDecoration = u ? "underline" : "none";
    const into = el.firstElementChild ?? el;
    for (const part of item.text.split(/([\t\n])/)) {
      if (part === "\n") into.append(document.createElement("br"));
      else if (part === "\t") {
        const tab = into.appendChild(document.createElement("span"));
        tab.className = "docx-tab";
        tab.textContent = "\u2003";
      } else if (part) into.append(part);
    }
    return el;
  }

  function paraEl(para: Para, n: number): HTMLElement {
    const look = para.look as ParaLook;
    const p = look instanceof HTMLElement ? (look.cloneNode(false) as HTMLElement) : document.createElement("p");
    // docx-preview's class for a style.
    if (!(look instanceof HTMLElement)) p.className = `docx_${look.style.replace(/[ .]+/g, "-").replace(/&+/g, "and").toLowerCase()}`;
    p.dataset.wp = String(n);
    let link = "";
    let into = p;
    for (const item of para.items) {
      if (item.link !== link) {
        link = item.link;
        into = link ? p.appendChild(((item.look as RunLook | undefined)?.link?.cloneNode(false) as HTMLElement) ?? document.createElement("a")) : p;
      }
      if (item.text) into.append(runEl(item));
      else if (item.src?.startsWith("<w:bookmarkStart")) {
        // Links inside the document still find their place.
        const at = into.appendChild(document.createElement("span"));
        at.id = /\sw:name="([^"]*)"/.exec(item.src)?.[1] ?? "";
      }
    }
    if (!paraText(para) || paraText(para).endsWith("\n")) p.appendChild(document.createElement("br")).dataset.fill = "";
    return p;
  }

  function draw(n: number): void {
    const old = paras(host, n);
    const next = parasAt(sources, edits, n).map((para) => paraEl(para, n));
    if (!next.length) {
      // Holds the place of a deleted paragraph, for its undo.
      const gone = document.createElement("p");
      gone.dataset.wp = String(n);
      gone.hidden = true;
      next.push(gone);
    }
    if (old.length) old[0].before(...next);
    else paras(host, n - 1).pop()?.after(...next);
    old.forEach((p) => p.remove());
    next.forEach((p) => layTabs(p, hooks.zoom()));
  }

  function placeOf(node: Node, offset: number): Place | null {
    let at: [Node, number] = [node, offset];
    let p = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("p[data-wp]");
    if (!p && node instanceof Element) {
      // Between two paragraphs: the start of the one after, or the end of the one before.
      const after = node.childNodes[offset];
      const near = after ?? node.childNodes[offset - 1];
      p = near instanceof HTMLElement ? (near.matches("p[data-wp]") ? near : near.querySelector<HTMLElement>("p[data-wp]")) : null;
      if (p) at = after ? [p, 0] : [p, p.childNodes.length];
    }
    if (!p || !host.contains(p)) return null;
    const n = Number(p.dataset.wp);
    if (!sources[n]?.para) return null;
    const range = document.createRange();
    range.setStart(p, 0);
    range.setEnd(...at);
    return { n, i: paras(host, n).indexOf(p), at: drawnText(range.cloneContents()).length };
  }

  function pointAt(place: Place): [Node, number] | null {
    const p = paras(host, place.n)[place.i];
    if (!p) return null;
    let left = place.at;
    const walk = (node: Node): [Node, number] | null => {
      for (const child of node.childNodes) {
        const length = drawnText(child).length;
        if (child.nodeType === 3 && left <= length) return [child, left];
        if (child.nodeType === 3 || child.nodeName === "BR" || (child as Element).classList?.contains("docx-tab")) {
          if (left < length || (child as HTMLElement).dataset?.fill !== undefined) return [node, [...node.childNodes].indexOf(child as ChildNode)];
          left -= length;
        } else {
          const found = walk(child);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(p) ?? [p, p.childNodes.length];
  }

  const selection = (): { from: Place; to: Place } | null => {
    const range = getSelection()?.rangeCount ? getSelection()!.getRangeAt(0) : null;
    if (!range || !host.contains(range.commonAncestorContainer)) return null;
    const from = placeOf(range.startContainer, range.startOffset);
    const to = range.collapsed ? from : placeOf(range.endContainer, range.endOffset);
    return from && to ? { from, to } : null;
  };

  function select(from: Place, to: Place): void {
    const a = pointAt(from);
    const b = pointAt(to);
    if (!a || !b) return;
    getSelection()?.setBaseAndExtent(...a, ...b);
    const p = paras(host, to.n)[to.i];
    p.scrollIntoView({ block: "nearest" });
  }

  const samePlace = (a: Place, b: Place) => a.n === b.n && a.i === b.i && a.at === b.at;

  function show(next: Edits, from: Place, to: Place): void {
    const before = edits;
    edits = next;
    for (const n of new Set([...before.keys(), ...next.keys()])) if (before.get(n) !== next.get(n)) draw(n);
    select(from, to);
    hooks.onChange();
  }

  function commit(next: Edits, was: { from: Place; to: Place }, from: Place, to: Place, typing = false): void {
    // A stretch of typing is one undo.
    const goesOn = typing && Date.now() - lastTyped.time < 1500 && samePlace(lastTyped, was.from) && samePlace(was.from, was.to);
    if (!goesOn) undo.push({ edits, ...was });
    lastTyped = typing ? { time: Date.now(), ...to } : { time: 0, n: -1, i: -1, at: -1 };
    redo = [];
    show(next, from, to);
  }

  function step(back: boolean): void {
    const [take, give] = back ? [undo, redo] : [redo, undo];
    const to = take.pop();
    if (!to) return;
    const now = selection() ?? to;
    give.push({ edits, from: now.from, to: now.to });
    lastTyped.time = 0;
    show(to.edits, to.from, to.to);
  }

  function put(range: { from: Place; to: Place }, pieces: string[], typing = false): void {
    const result = replaceRange(sources, edits, range.from, range.to, pieces, pending, (id) => opened.styles.get(id)?.next);
    if (!result) return hooks.onHint(BLOCKED);
    pending = {};
    commit(result.edits, range, result.caret, result.caret, typing);
  }

  function active(mark: Mark): boolean {
    if (pending[mark] !== undefined) return pending[mark]!;
    const range = selection();
    if (!range) return false;
    // A selection's first character, not the end of the run before it.
    const at = pointAt(samePlace(range.from, range.to) ? range.from : { ...range.from, at: range.from.at + 1 });
    let el = at && (at[0] instanceof Element ? at[0] : at[0].parentElement);
    if (!el) return false;
    const style = getComputedStyle(el);
    if (mark === "b") return Number(style.fontWeight) >= 600;
    if (mark === "i") return style.fontStyle === "italic";
    for (; el && el.nodeName !== "P"; el = el.parentElement) if (getComputedStyle(el).textDecorationLine.includes("underline")) return true;
    return false;
  }

  function toggle(mark: Mark): void {
    const range = selection();
    if (!range) return;
    const on = !active(mark);
    if (samePlace(range.from, range.to)) {
      pending = { ...pending, [mark]: on };
      hooks.onSelect();
    } else commit(markRange(sources, edits, range.from, range.to, mark, on), range, range.from, range.to);
  }

  const onBeforeInput = (event: InputEvent) => {
    if (composing || event.isComposing) return;
    event.preventDefault();
    const type = event.inputType;
    if (type === "historyUndo" || type === "historyRedo") return step(type === "historyUndo");
    const format = ({ formatBold: "b", formatItalic: "i", formatUnderline: "u" } as Record<string, Mark>)[type];
    if (format) return toggle(format);
    const target = event.getTargetRanges()[0];
    const from = target && placeOf(target.startContainer, target.startOffset);
    const to = target && placeOf(target.endContainer, target.endOffset);
    if (!from || !to) return hooks.onHint(BLOCKED);
    const range = { from, to };
    if (type === "insertParagraph") put(range, ["", ""]);
    else if (type === "insertLineBreak") put(range, ["\n"]);
    else if (type.startsWith("delete")) {
      if (!samePlace(from, to)) put(range, [""]);
    } else if (type.startsWith("insert")) {
      const text = (event.data ?? event.dataTransfer?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
      if (text) put(range, text.split("\n"), type === "insertText");
    }
  };
  const onCompositionStart = () => (composing = selection());
  const onCompositionEnd = (event: CompositionEvent) => {
    const range = composing;
    composing = null;
    if (!range) return;
    // The page holds the browser's version of it: draw the model's.
    for (let n = range.from.n; n <= range.to.n; n += 1) draw(n);
    if (event.data || !samePlace(range.from, range.to)) put(range, [event.data], true);
    else select(range.from, range.to);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (/^(Arrow|Home|End|Page)/.test(event.key)) pending = {};
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    if (key === "z" || key === "y") step(key === "z" && !event.shiftKey);
    else if ((key === "b" || key === "i" || key === "u") && !event.shiftKey) toggle(key);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onPointerDown = () => (pending = {});
  const stop = (event: Event) => event.preventDefault();
  const onSelectionChange = () => hooks.onSelect();

  wrapper.spellcheck = false;
  let enabled = false;
  function enable(on: boolean): void {
    if (on === enabled) return;
    enabled = on;
    if (on) {
      for (const el of wrapper.querySelectorAll<HTMLElement>("header, footer, section.docx > ol")) lock(el, "a header, footer or note");
      for (const p of wrapper.querySelectorAll<HTMLElement>("article p")) {
        const source = sources[Number(p.dataset.wp)];
        if (!source?.para) lock(p, source?.lock ?? "something only Word can edit");
      }
    } else {
      for (const el of wrapper.querySelectorAll<HTMLElement>("[data-lock]")) {
        el.removeAttribute("contenteditable");
        el.removeAttribute("title");
        delete el.dataset.lock;
      }
    }
    wrapper.contentEditable = on ? "true" : "false";
    const listen = on ? "addEventListener" : "removeEventListener";
    wrapper[listen]("beforeinput", onBeforeInput as EventListener);
    wrapper[listen]("compositionstart", onCompositionStart);
    wrapper[listen]("compositionend", onCompositionEnd as EventListener);
    wrapper[listen]("keydown", onKeyDown as EventListener);
    wrapper[listen]("pointerdown", onPointerDown);
    wrapper[listen]("dragstart", stop);
    wrapper[listen]("drop", stop);
    document[listen]("selectionchange", onSelectionChange);
  }

  return { enable, toggle, active, step, canStep: (back) => (back ? undo : redo).length > 0, edits: () => edits, xml: () => applyEdits(base, sources, edits) };
}
