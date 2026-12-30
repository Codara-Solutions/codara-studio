import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { isAgentInboxNotice } from "@shared/agent-sessions";
import type { ChatItem } from "@shared/chat-engine";

interface MdNode { type: string; value?: string; lang?: string | null; children?: MdNode[] }

const LINES = new Set(["paragraph", "heading", "tableCell", "code", "html", "break"]);

function read(node: MdNode, out: string[]) {
  // A diagram shows none of its source.
  if (node.type === "code" && node.lang === "mermaid") return;
  if (node.value) out.push(node.value);
  for (const child of node.children ?? []) read(child, out);
  if (LINES.has(node.type)) out.push("\n");
}

/** The words Markdown shows, read by the parser that draws them. */
export function shownText(text: string): string {
  if (!/[\\`*_~[\]<>&#|+=-]|\d[.)]/.test(text)) return text;
  const out: string[] = [];
  ReactMarkdown({
    children: text,
    remarkPlugins: [remarkGfm, remarkBreaks, () => (tree: unknown) => {
      read(tree as MdNode, out);
      // Nothing is drawn from it.
      (tree as MdNode).children = [];
    }],
  });
  return out.join("");
}

const texts = new WeakMap<ChatItem, string>();

/** What find searches of an item: the user's messages and the agent's own replies. */
export function findText(item: ChatItem): string | null {
  if (item.parentId || item.type !== "user" && item.type !== "assistant") return null;
  if (item.type === "user" && isAgentInboxNotice(item.text)) return null;
  let text = texts.get(item);
  if (text === undefined) texts.set(item, text = shownText(item.text));
  return text;
}
