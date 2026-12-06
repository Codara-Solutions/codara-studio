// Splits chat markdown into top-level pieces that parse the same on their own
// as they do inside the whole text, so a streamed reply re-parses only its
// last piece per flush instead of everything written so far.
//
// A cut is made only at a blank line that CommonMark guarantees closes every
// open block: the next line starts at column 0, is not a list item while a
// list may be open (it would continue that list, and could turn it loose) or
// right after indented code (micromark then reads the item, quoted or not, as
// paragraph text), no blank line in between is indented enough to continue
// code (at the top or in a list item), and no top-level code fence is open.
// Anything this scanner cannot be sure of stops cutting from there on, which
// only makes the last piece longer. Raw HTML is one of
// those: an HTML block can run past blank lines, and a fence line inside one
// is not a fence, so the first line that may start one ends the cutting: a
// "<" after any quote and list markers, at any indent inside a list (the
// item's column is unknown), and up to 3 columns outside one (deeper is
// indented code). A
// fence opened on a list or quote marker line is another: its container, not
// a closing fence, may end it, with or without the blank lines before. A
// fence indented 4 or more columns while a list is open sits in an item too,
// but cutting goes on once a closer at its own column ends it.
// Link reference and footnote definitions apply to the whole document, so a
// text that may contain one is never cut at all: a line opening a bracket
// whose first unescaped "]" is followed by ":" (a label can hold escaped
// brackets and line breaks).
// A lone CR is a line ending to the parser but not to this scanner, and a
// byte-order mark is dropped only at the start of a document, so a text with
// either past its first character is never cut either. A CR ending the text
// is the first half of a CRLF still streaming in and ends the last line
// either way.

const DEFINITION_START = /^[ \t>*+\-.)\d]*\[/gm;
const UNCUTTABLE = /\r(?!\n|$)|[^]\uFEFF/;
const BLANK = /^[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const QUOTED_LIST_ITEM = /^(?: {0,3}>[ \t]?)+ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const BACKTICK_FENCE = /^( {0,3})(`{3,})[^`]*$/;
const TILDE_FENCE = /^( {0,3})(~{3,})[^]*$/;
const FENCE_CLOSE = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)))*[ \t]*/;
const INDENTED_FENCE = /^([ \t]*)(`{3,}(?=[^`]*$)|~{3,})/;
const DEEP_CLOSE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
const CONTAINER_FENCE = /^ {0,3}(?:[-*+]|\d{1,9}[.)]|>)[ \t>*+\-.)\d]*(?:`{3}|~{3})/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;

// CommonMark section 4.6 HTML blocks:
// Types 1-5 can span blank lines, so stop cutting from that line onward.
const HTML_BLOCK_MULTILINE =
  /^<(?:(?:pre|script|style|textarea)(?:[\s>]|$)|!--|\?|![A-Za-z]|!\[CDATA\[)/i;
// Type 6: standard block-level HTML tags. Always closes at the next blank line.
const HTML_BLOCK_6 =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s>]|\/?>|$)/i;
// Type 7: a complete open or close tag alone on the line (cannot interrupt a
// paragraph). Always closes at the next blank line.
const HTML_BLOCK_7 =
  /^<(?:[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^'\n]*'|"[^"\n]*"))?)*[ \t]*\/?|\/[A-Za-z][A-Za-z0-9-]*[ \t]*)>[ \t]*$/;

interface OpenFence {
  char: string;
  length: number;
  indent: number;
  deep?: boolean;
}

function indentOf(line: string): number {
  let column = 0;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column;
}

function openingFence(line: string): OpenFence | null {
  const match = BACKTICK_FENCE.exec(line) ?? TILDE_FENCE.exec(line);
  return match ? { char: match[2][0], length: match[2].length, indent: match[1].length } : null;
}

// CommonMark section 4.7 link destination + optional title tail check. Rejects
// ordinary prose such as "[step 1]: run the build" where multiple bare words
// follow the colon, while still matching every genuine link-reference
// definition (including single-word destinations and multi-line definitions).
function hasPlausibleDefinitionTail(text: string, afterColon: number): boolean {
  let pos = afterColon;
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
  if (pos >= text.length) return false;
  if (text[pos] === "\r") pos += 1;
  if (text[pos] === "\n") {
    pos += 1;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
    if (pos >= text.length || text[pos] === "\n" || text[pos] === "\r") return false;
  }
  const lineEndIdx = text.indexOf("\n", pos);
  const rawTail = lineEndIdx === -1 ? text.slice(pos) : text.slice(pos, lineEndIdx);
  const tail = rawTail.endsWith("\r") ? rawTail.slice(0, -1) : rawTail;
  if (!tail) return false;
  let afterDest = 0;
  if (tail[0] === "<") {
    let idx = 1;
    while (idx < tail.length) {
      if (tail[idx] === "\\") {
        idx += 2;
        continue;
      }
      if (tail[idx] === "<") return false;
      if (tail[idx] === ">") {
        afterDest = idx + 1;
        break;
      }
      idx += 1;
    }
    if (afterDest === 0) return false;
  } else {
    while (afterDest < tail.length && tail[afterDest] !== " " && tail[afterDest] !== "\t") {
      afterDest += 1;
    }
  }
  while (afterDest < tail.length && (tail[afterDest] === " " || tail[afterDest] === "\t")) {
    afterDest += 1;
  }
  if (afterDest >= tail.length) return true;
  const nextChar = tail[afterDest];
  return nextChar === '"' || nextChar === "'" || nextChar === "(";
}

function mayHoldDefinition(text: string): boolean {
  for (const match of text.matchAll(DEFINITION_START)) {
    const labelStart = match.index + match[0].length;
    const isFootnote = text[labelStart] === "^";
    let sawNonSpace = false;
    let prevWasNewline = false;
    let onlySpaceOnLine = false;
    const limit = Math.min(text.length, labelStart + 1000);
    for (let index = labelStart; index < limit; index += 1) {
      const char = text[index];
      if (char === "\\") {
        sawNonSpace = true;
        prevWasNewline = false;
        onlySpaceOnLine = false;
        index += 1;
      } else if (char === "[") {
        // CommonMark forbids unescaped "[" inside a link label.
        break;
      } else if (char === "]") {
        if (text[index + 1] === ":" && sawNonSpace) {
          if (isFootnote) return true;
          if (hasPlausibleDefinitionTail(text, index + 2)) return true;
        }
        break;
      } else if (char === "\n") {
        if (isFootnote || (prevWasNewline && onlySpaceOnLine)) break;
        prevWasNewline = true;
        onlySpaceOnLine = true;
      } else if (char === " " || char === "\t" || char === "\r") {
        if (isFootnote) break;
      } else {
        sawNonSpace = true;
        prevWasNewline = false;
        onlySpaceOnLine = false;
      }
    }
  }
  return false;
}

export function splitMarkdownBlocks(text: string): string[] {
  if (UNCUTTABLE.test(text) || mayHoldDefinition(text)) return [text];
  const blocks: string[] = [];
  let start = 0;
  let offset = 0;
  let fence: OpenFence | null = null;
  let htmlType67 = false;
  let inParagraph = false;
  let blankFrom = -1;
  let listOpen = false;
  let lastIndent = 0;
  let blankIndent = 0;
  for (const raw of text.split("\n")) {
    const lineStart = offset;
    offset += raw.length + 1;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence) {
      const close = (fence.deep ? DEEP_CLOSE : FENCE_CLOSE).exec(line);
      if (close && close[2][0] === fence.char && close[2].length >= fence.length) {
        // An indented fence may sit in a list item; a closer left of the
        // opener could end that item instead and open a new fence. A fence
        // indented 4+ columns is in an item whose content column is unknown,
        // so a closer right of it may be 4+ columns into that item: code.
        const column = indentOf(close[1]);
        if (column < fence.indent || (fence.deep && column > fence.indent)) break;
        fence = null;
      } else if (fence.indent > 0 && !BLANK.test(line) && indentOf(line) < fence.indent) {
        break;
      }
      continue;
    }
    if (BLANK.test(line)) {
      htmlType67 = false;
      inParagraph = false;
      if (blankFrom < 0) {
        blankFrom = lineStart;
        blankIndent = 0;
      }
      blankIndent = Math.max(blankIndent, indentOf(line));
      continue;
    }
    const listItem = LIST_ITEM.test(line);
    const indent = indentOf(line);
    const codeContinues =
      (lastIndent >= 4 && (listItem || QUOTED_LIST_ITEM.test(line))) || (blankIndent >= 4 && (lastIndent >= 4 || listOpen));
    if (blankFrom > start && indent === 0 && !codeContinues && !(listItem && listOpen)) {
      blocks.push(text.slice(start, blankFrom - 1));
      start = lineStart;
      listOpen = false;
      inParagraph = false;
    }
    blankFrom = -1;
    lastIndent = indent;
    if (htmlType67) {
      // A top-level CommonMark type 6/7 HTML block runs until the next blank
      // line and swallows fence-like lines inside it.
      continue;
    }
    if (listItem) listOpen = true;
    const prefix = CONTAINER_PREFIX.exec(line)![0];
    if (line[prefix.length] === "<" && (indent < 4 || listOpen)) {
      const rest = line.slice(prefix.length);
      if (HTML_BLOCK_MULTILINE.test(rest)) break;
      const inContainer = prefix.trim().length > 0 || listOpen;
      if (HTML_BLOCK_6.test(rest) || HTML_BLOCK_7.test(rest)) {
        if (inContainer) break;
        if (HTML_BLOCK_6.test(rest) || !inParagraph) {
          htmlType67 = true;
          inParagraph = false;
          continue;
        }
      }
    }
    if (CONTAINER_FENCE.test(line)) break;
    const deep = listOpen && indent >= 4 ? INDENTED_FENCE.exec(line) : null;
    fence = deep ? { char: deep[2][0], length: deep[2].length, indent, deep: true } : openingFence(line);
    if (fence) {
      inParagraph = false;
    } else if (ATX_HEADING.test(line) || THEMATIC_BREAK.test(line)) {
      inParagraph = false;
    } else {
      inParagraph = true;
    }
  }
  blocks.push(text.slice(start));
  return blocks;
}

// Fast check for whether a streaming tail block currently ends inside an open
// fenced code block (``` or ~~~). Lets Markdown defer syntax highlighting until
// the fence closes or the reply settles, keeping streaming flushes O(1).
export function hasUnclosedFence(text: string): boolean {
  if (!text.includes("```") && !text.includes("~~~")) return false;
  let fence: OpenFence | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[2][0] === fence.char && close[2].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    fence = openingFence(line);
  }
  return fence !== null;
}
