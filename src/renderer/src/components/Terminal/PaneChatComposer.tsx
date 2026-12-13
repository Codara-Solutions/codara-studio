import React, { useId, useLayoutEffect, useRef, useState } from "react";
import type { PublicAgentRuntime } from "@shared/agent-patterns";
import { paneChatCommands, paneChatDelivery, paneChatEffort } from "@shared/pane-chat-commands";
import { PANE_CHAT_PICKER_EVENT } from "../../tabs/agentChordTarget";
import SessionAgentMark from "../session-search/SessionAgentMark";
import "./pane-chat-commands.css";

export type ComposerAction = { kind: "send" } | { kind: "stop" }
  | { kind: "command"; text: string; keepDraft: boolean };

interface Props {
  composer: React.RefObject<HTMLTextAreaElement>;
  runtime: PublicAgentRuntime;
  label: string;
  draft: string;
  ready: boolean;
  working: boolean;
  canStop: boolean;
  sending: boolean;
  onChange(text: string): void;
  onEscape?(): void;
  onSubmit(action: ComposerAction): void;
}

export default function PaneChatComposer({
  composer, runtime, label, draft, ready, working, canStop, sending, onChange, onEscape, onSubmit,
}: Props) {
  const [menu, setMenu] = useState<"button" | "typing" | null>(null);
  const [index, setIndex] = useState(0);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const text = draft.trim();
  const delivery = paneChatDelivery(runtime, text);
  const options = ready && menu ? paneChatCommands(runtime)
    .filter((option) => menu === "button" || option.text.startsWith(text.toLowerCase())) : [];
  const selected = options[index];
  const action = working ? "Stop generation" : delivery === "message" ? "Send message"
    : delivery === "command" ? "Run in Terminal" : "Continue in Terminal";

  function run(command: string, keepDraft: boolean) {
    if (!ready) return;
    setMenu(null);
    onSubmit({ kind: "command", text: command, keepDraft });
  }

  function submit() {
    if (!ready || !text) return;
    if (delivery !== "message") run(text, false);
    else onSubmit({ kind: "send" });
  }

  useLayoutEffect(() => {
    const node = composer.current;
    const open = (event: Event) => run((event as CustomEvent).detail === "model" ? "/model" : paneChatEffort(runtime), true);
    node?.addEventListener(PANE_CHAT_PICKER_EVENT, open);
    return () => node?.removeEventListener(PANE_CHAT_PICKER_EVENT, open);
  });

  useLayoutEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index, menu, text]);

  return (
    <div className="pane-chat-editor">
      {selected && <div className="pane-command-menu">
        <div className="pane-command-heading">Open in Terminal <kbd>Esc</kbd></div>
        <div id={listId} ref={list} role="listbox" aria-label={label + " commands"}>
          {options.map((option, i) => <button key={option.text} id={listId + i} type="button" role="option"
            tabIndex={-1} aria-selected={i === index} onMouseMove={() => setIndex(i)}
            onMouseDown={(event) => event.preventDefault()} onClick={() => run(option.text, menu === "button")}>
            <code>{option.text}</code><span>{option.description}</span>
          </button>)}
        </div>
      </div>}
      <textarea data-pane-chat-composer="" ref={composer} rows={1}
        title="Enter to send, Shift + Enter for a new line, / for commands" maxLength={32000} readOnly={sending}
        value={draft} aria-label={"Message " + label} placeholder={"Message " + label + "…"}
        aria-autocomplete="list" aria-controls={selected ? listId : undefined}
        aria-activedescendant={selected ? listId + index : undefined}
        onBlur={() => setMenu(null)}
        onChange={(event) => {
          const value = event.target.value;
          setMenu(/^\/[a-z-]*$/i.test(value.trimStart()) ? "typing" : null);
          setIndex(0);
          onChange(value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            if (selected) {
              event.preventDefault();
              event.stopPropagation();
              setMenu(null);
            } else if (onEscape) {
              event.preventDefault();
              onEscape();
            }
            return;
          }
          if (event.shiftKey) return;
          if (event.key !== "Enter" && (event.ctrlKey || event.metaKey || event.altKey)) return;
          if (selected && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setIndex((index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
          } else if (selected && (event.key === "Home" || event.key === "End")) {
            event.preventDefault();
            setIndex(event.key === "Home" ? 0 : options.length - 1);
          } else if (selected && event.key === "Tab" && menu === "typing") {
            event.preventDefault();
            setMenu(null);
            onChange(selected.text === "/" ? "/" : selected.text + " ");
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (event.repeat) return;
            if (selected) run(selected.text, menu === "button");
            else submit();
          }
        }} />
      <div className="pane-chat-controls">
        <SessionAgentMark agent={runtime} size={15} />
        <span className="pane-command-agent">{label}</span>
        <button type="button" className="pane-command-model" title="Change model in Terminal"
          aria-label="Change model" disabled={!ready} onClick={() => run("/model", true)}>
          Model
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
            strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 9 9 3M3.5 3H9v5.5" />
          </svg>
        </button>
        <button type="button" className="pane-command-trigger" title="Slash commands"
          aria-label="Slash commands" aria-haspopup="listbox" aria-expanded={!!selected}
          aria-controls={selected ? listId : undefined} disabled={!ready}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            composer.current?.focus({ preventScroll: true });
            setMenu(selected ? null : "button");
            setIndex(0);
          }}>
          <kbd>/</kbd><span>Commands</span>
        </button>
        {!selected && !working && delivery !== "message" && <span className="pane-command-action">{action}</span>}
        <button type="button" title={action} aria-label={action}
          disabled={working ? !canStop : !ready || !text}
          onClick={() => working ? onSubmit({ kind: "stop" }) : submit()}>
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            {working ? <rect x="4" y="4" width="10" height="10" rx="2" fill="currentColor" />
              : <path d="M9 15V3m-5 5 5-5 5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />}
          </svg>
        </button>
      </div>
    </div>
  );
}
