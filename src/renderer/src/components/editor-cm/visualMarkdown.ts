import { syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import { frontmatterEnd, markdownCommands } from "./markdownCommands";
import "../file-preview/reader.css";
import "./visualMarkdown.css";

// Markdown stays in the document. The only DOM made from file content is text.
// In particular an image, HTML tag or link never requests a resource in Edit.
class Marker extends WidgetType {
  constructor(readonly label: string, readonly position?: number) { super(); }
  eq(other: Marker) { return this.label === other.label && this.position === other.position; }
  toDOM(view: EditorView) {
    if (this.position === undefined) {
      const span = document.createElement("span");
      span.className = "md-marker";
      span.textContent = this.label;
      return span;
    }
    const position = this.position;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.label !== " ";
    box.setAttribute("aria-label", "Toggle task");
    box.onchange = () => {
      view.dispatch({
        changes: { from: position, to: position + 1, insert: box.checked ? "x" : " " },
        userEvent: "input",
      });
      view.focus();
    };
    return box;
  }
}

const inline: Record<string, string> = {
  StrongEmphasis: "strong", Emphasis: "em", Strikethrough: "strike", InlineCode: "code",
  Autolink: "link", URL: "link",
};

function decorate(view: EditorView) {
  const { state } = view;
  const { doc } = state;
  const tree = syntaxTree(state);
  const meta = frontmatterEnd(doc);
  const marks: Range<Decoration>[] = [];
  const hidden: Range<Decoration>[] = [];
  const cells: Range<Decoration>[] = [];
  function replace(from: number, to: number, widget?: Marker) {
    if (to > from && doc.lineAt(from).to >= to) hidden.push(Decoration.replace({ widget }).range(from, to));
  }
  function mark(from: number, to: number, style: string) {
    if (from < to) marks.push(Decoration.mark({ class: "md-" + style }).range(from, to));
  }
  function line(from: number, style: string) {
    marks.push(Decoration.line({ class: "md-" + style }).range(doc.lineAt(from).from));
  }
  const afterSpace = (pos: number) => doc.sliceString(pos, pos + 1) === " " ? pos + 1 : pos;
  for (const range of view.visibleRanges) {
    const rows = (from: number, to: number, style: string) => {
      const end = Math.min(range.to, to);
      for (let pos = Math.max(range.from, from); pos <= end; pos = doc.lineAt(pos).to + 1) line(pos, style);
    };
    if (meta >= 0) rows(0, meta, "metadata");
    tree.iterate({
      ...range,
      enter({ name, from, to, node }) {
        if (name === "Document") return;
        if (from <= meta) return false;
        if (/^(ATX|Setext)Heading/.test(name)) {
          line(from, "h" + name.slice(-1));
        } else if (name === "HeaderMark") {
          replace(from, afterSpace(to));
        } else if (name === "FencedCode" || name === "CodeBlock") {
          rows(from, to, "pre");
          if (name === "FencedCode") {
            for (const fence of node.getChildren("CodeMark")) {
              replace(fence.from, fence.to);
              line(fence.from, "fence");
            }
          }
          return false;
        } else if (name === "HTMLBlock" || name === "HTMLTag") {
          return false;
        } else if (name === "Link" || name === "Image") {
          const close = node.getChildren("LinkMark")[1];
          if (!close || close.to === to || doc.lineAt(close.from).to < to) return false;
          const start = node.firstChild!.to;
          replace(from, start, name === "Image" ? new Marker("▧") : undefined);
          replace(close.from, to);
          mark(start, close.from, "link");
        } else if (name === "EmphasisMark" || name === "StrikethroughMark" || name === "CodeMark" ||
          (name === "LinkMark" && node.parent?.name === "Autolink")) {
          replace(from, to);
        } else if (inline[name]) {
          mark(from, to, inline[name]!);
        } else if (name === "ListMark") {
          const task = node.nextSibling?.getChild("TaskMarker");
          const bullet = node.parent?.parent?.name === "OrderedList" ? doc.sliceString(from, to) : "•";
          replace(from, afterSpace(task?.to ?? to), task
            ? new Marker(doc.sliceString(task.from + 1, task.to - 1), task.from + 1)
            : new Marker(bullet));
          line(from, "item");
        } else if (name === "QuoteMark") {
          replace(from, afterSpace(to));
          line(from, "quote");
        } else if (name === "HorizontalRule") {
          replace(from, to);
          line(from, "rule");
        } else if (name === "TableHeader" || name === "TableRow") {
          line(from, name === "TableHeader" ? "row md-header" : "row");
          const cell = (start: number, end: number) => {
            if (start < end) cells.push(Decoration.mark({ class: "md-cell" }).range(start, end));
          };
          let start = from;
          for (const pipe of node.getChildren("TableDelimiter")) {
            cell(start, pipe.from);
            replace(pipe.from, pipe.to);
            start = pipe.to;
          }
          cell(start, to);
        } else if (name === "TableDelimiter" && node.parent?.name === "Table") {
          line(from, "separator");
          replace(from, to);
        }
      },
    });
  }
  return {
    decorations: Decoration.set([...marks, ...hidden], true),
    atomic: Decoration.set(hidden, true),
    cells: Decoration.set(cells, true),
  };
}

// Only the visible lines need styling. Atomic ranges let the cursor skip
// delimiters, and outer marks keep a table cell intact around nested styles.
const formatting = ViewPlugin.fromClass(class {
  ranges;
  constructor(view: EditorView) { this.ranges = decorate(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.ranges = decorate(update.view);
    }
  }
}, {
  decorations: plugin => plugin.ranges.decorations,
  provide: plugin => [
    EditorView.atomicRanges.of(view => view.plugin(plugin)?.ranges.atomic ?? Decoration.none),
    EditorView.outerDecorations.of(view => view.plugin(plugin)?.ranges.cells ?? Decoration.none),
  ],
});

export const visualMarkdown: Extension = [
  markdown({ base: markdownLanguage, completeHTMLTags: false }),
  EditorView.editorAttributes.of({ class: "md-writing" }),
  EditorView.contentAttributes.of({ "aria-label": "Markdown editor" }),
  formatting,
  markdownCommands,
];
