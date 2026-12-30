import { FIND_SKIP_ATTR } from "../find/dom-find";

// The selected part of a reply as Markdown, read from the page: only the page
// knows what the user selected. Line breaks, lists and code keep their form.

const SKIP = `button, svg, [${FIND_SKIP_ATTR}], [aria-hidden=true]`;
const BLOCKS = new Set(["P", "DIV", "UL", "OL", "LI", "PRE", "BLOCKQUOTE", "TABLE", "H1", "H2", "H3", "H4", "H5", "H6", "HR", "SECTION"]);

function clipped(node: Text, range: Range): string {
  return node.data.slice(node === range.startContainer ? range.startOffset : 0, node === range.endContainer ? range.endOffset : undefined);
}

const picked = (node: Node, range: Range): Node[] =>
  [...node.childNodes].filter(child => range.intersectsNode(child) && !(child instanceof Element && child.matches(SKIP)));

/** The text as it is, for code. */
function raw(node: Node, range: Range): string {
  return node instanceof Text ? clipped(node, range) : picked(node, range).map(child => raw(child, range)).join("");
}

/** Longer than any run of backticks inside. */
const ticks = (code: string, least: number): string =>
  "`".repeat(Math.max(least, ...[...code.matchAll(/`+/g)].map(([run]) => run.length + 1)));

function codeSpan(code: string): string {
  const fence = ticks(code, 1);
  return code && (fence.length > 1 ? `${fence} ${code} ${fence}` : fence + code + fence);
}

function inline(node: Node, range: Range): string {
  if (node instanceof Text) return clipped(node, range).replace(/\s+/g, " ");
  if (!(node instanceof Element)) return "";
  if (node.tagName === "BR") return "\n";
  if (node.tagName === "CODE") return codeSpan(raw(node, range));
  return picked(node, range).map(child => inline(child, range)).join("");
}

function list(node: Element, range: Range): string {
  const items = [...node.children];
  const from = node.tagName === "OL" ? (node as HTMLOListElement).start : 0;
  return picked(node, range).flatMap(item => {
    const text = item instanceof Element ? blocks(item, range) : "";
    if (!text) return [];
    const mark = node.tagName === "OL" ? `${from + items.indexOf(item as Element)}. ` : "- ";
    return [mark + text.replace(/\n(?=[^\n])/g, "\n" + " ".repeat(mark.length))];
  }).join("\n");
}

function block(node: Element, range: Range): string {
  switch (node.tagName) {
    case "PRE": {
      const code = raw(node, range).replace(/^\n+|\s+$/g, "");
      if (!code) return "";
      const fence = ticks(code, 3);
      return `${fence}${/\blanguage-([\w+#-]+)/.exec(node.querySelector("code")?.className ?? "")?.[1] ?? ""}\n${code}\n${fence}`;
    }
    case "UL": case "OL": return list(node, range);
    case "BLOCKQUOTE": return quoted(blocks(node, range));
    case "TABLE": return [...node.querySelectorAll("tr")].filter(row => range.intersectsNode(row)).map(row =>
      picked(row, range).map(cell => inline(cell, range).trim()).join(" | ")).filter(row => row.replace(/[ |]/g, "")).join("\n");
    default: return blocks(node, range);
  }
}

function blocks(node: Node, range: Range): string {
  const out: string[] = [];
  let line = "";
  const end = () => {
    const text = line.replace(/ *\n */g, "\n").trim();
    if (text) out.push(text);
    line = "";
  };
  for (const child of picked(node, range)) {
    if (!(child instanceof Element) || !BLOCKS.has(child.tagName)) {
      line += inline(child, range);
      continue;
    }
    end();
    const text = block(child, range);
    if (text) out.push(text);
  }
  end();
  // The items of a list stay together with the list inside them.
  return out.join(node instanceof Element && node.tagName === "LI" && !node.querySelector(":scope > p") ? "\n" : "\n\n");
}

const quoted = (text: string): string => text && text.split("\n").map(line => line ? "> " + line : ">").join("\n");

/** The reply a selection lies in, and the range inside it. Null when it holds words of anything else. */
export function replySelection(selection: Selection | null): { reply: HTMLElement; range: Range } | null {
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0).cloneRange();
  const at = range.startContainer;
  const reply = (at instanceof Element ? at : at.parentElement)?.closest<HTMLElement>(".ce-reply");
  if (!reply || !range.toString().trim()) return null;
  if (!reply.contains(range.endContainer)) {
    // A triple click ends at the start of whatever comes after the reply.
    const rest = range.cloneRange();
    rest.setStartAfter(reply);
    if (rest.toString().trim()) return null;
    range.setEnd(reply, reply.childNodes.length);
  }
  return { reply, range };
}

export function quoteOf({ range }: { range: Range }): string {
  const common = range.commonAncestorContainer;
  const inside = common instanceof Element ? common : common.parentElement!;
  const pre = inside.closest("pre");
  if (pre) {
    const code = raw(pre, range).trim();
    // Part of one line reads better in the line.
    return quoted(code.includes("\n") ? block(pre, range) : codeSpan(code));
  }
  const whole = inside.closest("code") ?? (/^(T|UL|OL)/.test(inside.tagName) && !/^T[DH]$/.test(inside.tagName) ? inside.closest("table, ul, ol") : null);
  if (!whole) return quoted(blocks(inside, range));
  return quoted(whole.tagName === "CODE" ? inline(whole, range) : block(whole, range));
}
