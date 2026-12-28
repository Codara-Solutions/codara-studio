// Rich text pasted into formatted writing, as Markdown: what a web page, Word
// or a mail puts on the clipboard. Parsed without running or loading anything.

const FORMATTED = /<(?:h[1-6]|strong|b|em|i|a|li|table|blockquote|pre|code)[\s>]/i;
const BLOCK = /^(?:P|DIV|H[1-6]|UL|OL|LI|TABLE|BLOCKQUOTE|PRE|HR|SECTION|ARTICLE|HEADER|FOOTER|MAIN)$/;

/** Null when the clipboard has nothing its plain text would lose. */
export function htmlToMarkdown(html: string): string | null {
  if (!FORMATTED.test(html)) return null;
  const body = new DOMParser().parseFromString(html, "text/html").body;
  body.querySelectorAll("script,style,meta,title,template").forEach((el) => el.remove());
  return blocks(body).join("\n\n").trim() || null;
}

const wrap = (text: string, mark: string) =>
  text.trim() ? text.replace(/^(\s*)([^]*?)(\s*)$/, `$1${mark}$2${mark}$3`) : text;

function inline(node: Node): string {
  if (node.nodeType === 3) return (node.textContent ?? "").replace(/\s+/g, " ").replace(/[\\`*<[\]]/g, "\\$&");
  if (!(node instanceof HTMLElement)) return "";
  const tag = node.tagName;
  if (tag === "BR") return "\n";
  if (tag === "CODE") return wrap(node.textContent ?? "", "`");
  const text = Array.from(node.childNodes, inline).join("");
  if (tag === "A") {
    const href = node.getAttribute("href") ?? "";
    const target = href.replace(/[()\s<>]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    return /^(?:https?|mailto):/i.test(href) && text.trim() ? `[${text.trim()}](${target})` : text;
  }
  // Google Docs wraps everything in a <b> that is not bold, and marks bold on spans.
  const { fontWeight, fontStyle } = node.style;
  const bold = fontWeight ? fontWeight === "bold" || Number(fontWeight) >= 600 : tag === "B" || tag === "STRONG";
  const italic = fontStyle ? fontStyle === "italic" : tag === "I" || tag === "EM";
  const marked = italic ? wrap(text, "*") : text;
  return bold && !/^H[1-6]$/.test(node.parentElement?.tagName ?? "") ? wrap(marked, "**") : marked;
}

function blocks(parent: Element): string[] {
  const out: string[] = [];
  let run = "";
  const flush = () => {
    const text = run.replace(/ *\n */g, "\n").trim();
    if (text) out.push(text);
    run = "";
  };
  for (const node of parent.childNodes) {
    const el = node instanceof HTMLElement ? node : null;
    if (!el || !(BLOCK.test(el.tagName) || el.querySelector("p,div,ul,ol,table,h1,h2,h3"))) {
      run += inline(node);
      continue;
    }
    flush();
    const heading = /^H([1-6])$/.exec(el.tagName);
    if (heading) out.push(`${"#".repeat(Number(heading[1]))} ${inline(el).replace(/\s+/g, " ").trim()}`);
    else if (el.tagName === "HR") out.push("***");
    else if (el.tagName === "PRE") out.push(`\`\`\`\n${(el.textContent ?? "").trimEnd()}\n\`\`\``);
    else if (el.tagName === "BLOCKQUOTE") out.push(blocks(el).join("\n\n").replace(/^/gm, "> "));
    else if (el.tagName === "UL" || el.tagName === "OL") out.push(list(el));
    else if (el.tagName === "TABLE") out.push(table(el));
    else out.push(...blocks(el));
  }
  flush();
  return out.filter(Boolean);
}

function list(el: Element): string {
  let number = 0;
  return Array.from(el.children, (item) => {
    // Some editors put a nested list beside its item, not inside it.
    if (item.tagName !== "LI") return list(item).replace(/^/gm, "  ");
    const mark = el.tagName === "OL" ? `${++number}. ` : "- ";
    return mark + blocks(item).join("\n").replace(/\n/g, `\n${" ".repeat(mark.length)}`);
  }).join("\n");
}

function table(el: Element): string {
  const rows = Array.from(el.querySelectorAll("tr"), (row) =>
    Array.from(row.children, (cell) => inline(cell).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()));
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (!width) return "";
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  return [line(rows[0]!), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
}
