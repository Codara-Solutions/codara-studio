import { useMemo, useRef } from "react";
import type { ChatItem } from "@shared/chat-engine";
import { MarkdownWorkspaceContext } from "../chat/Markdown";
import Markdown from "../chat/Markdown";
import { ChatRows } from "./chatContext";
import { Icon } from "./icons";
import type { OpenChatView } from "./openChats";
import { BlockView, Bubble } from "./rows";
import { deriveBlocks, reuseBlocks, type Block, type ToolItem } from "./turns";
import { useStickToBottom } from "./useStickToBottom";
import "./chat-engine.css";

/** What this subagent did, and those it started itself. */
export function stepsOf(items: readonly ChatItem[], id: string): ChatItem[] {
  const known = new Set([id]);
  return items.filter(item => {
    if (!item.parentId || !known.has(item.parentId)) return false;
    known.add(item.id);
    return true;
  });
}

/** What it was told to do. Claude puts the kind of subagent in `detail`. */
export function taskOf(item: ToolItem): string {
  const brief = item.session && (item.mcp?.arguments as { brief?: unknown } | undefined)?.brief;
  return (typeof brief === "string" ? brief : item.agent?.task ?? (item.agent?.runtime === "claude" ? "" : item.detail) ?? "").trim();
}

/** One of the agent's own subagents, drawn from its chat. It takes no messages. */
export default function AgentSteps({ chat, item, visible, open }: {
  chat: OpenChatView;
  item: ToolItem;
  visible: boolean;
  open(item: ToolItem): void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const running = item.status === "running";
  const steps = useMemo(() => stepsOf(chat.items, item.id), [chat.items, item.id]);
  const previous = useRef<Block[]>();
  const blocks = useMemo(() => previous.current = reuseBlocks(previous.current, deriveBlocks(steps, running, item.id)), [steps, running, item.id]);
  const { away, unseen, jump } = useStickToBottom(scroller, content, visible, steps);
  const rows = useMemo(() => ({
    ...chat.rows, canRewind: false, canFork: false, actions: { ...chat.rows.actions, openSession: open },
  }), [chat.rows, open]);
  const task = taskOf(item);
  const output = item.output?.trim() ?? "";
  const last = steps[steps.length - 1];
  // Most agents repeat the last thing the subagent said as its result.
  const answer = last?.type === "assistant" && last.text.trim() === output ? "" : output;
  const missing = steps.length ? null : running ? "No steps yet. Some agents only pass on the answer."
    : answer ? `${chat.rows.label} passed on no steps of this subagent, only its answer.` : `${chat.rows.label} passed on no steps of this subagent.`;
  return <MarkdownWorkspaceContext.Provider value={chat.rows.cwd}><ChatRows.Provider value={rows}>
    <div className="ce-root cora-conversation ce-agent-view">
      <div className="ce-body">
        <div ref={scroller} className="ce-scroll" tabIndex={-1} role="region" aria-label={"What " + item.title + " did"}>
          <div ref={content} className="ce-content"><section className="ce-turn">
            {task && <div className="ce-user" role="article" aria-label="Task"><Bubble text={task} /></div>}
            {missing && <p className="ce-quiet">{missing}</p>}
            {blocks.map(block => <BlockView key={block.key} block={block} />)}
            {answer && <div className="ce-reply"><Markdown text={answer} /></div>}
          </section></div>
        </div>
        {away && <button type="button" className="ce-jump" onClick={jump}><Icon name="down" size={14} />Scroll to end{unseen && <span> · New steps</span>}</button>}
      </div>
      <p className="ce-read-only">Read only. This subagent cannot take messages.</p>
    </div>
  </ChatRows.Provider></MarkdownWorkspaceContext.Provider>;
}
