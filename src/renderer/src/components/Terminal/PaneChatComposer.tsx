import { piModelLabel } from "@shared/pi-provider-label";
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PaneChatTarget } from "@shared/pane-chat";
import type { PaneChatDiscovery } from "@shared/pane-chat-discovery";
import type { PaneChatInfo } from "@shared/pane-chat-info";
import { useInstalledAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import { PaneChatSettings, PaneChatUsage } from "./PaneChatSettings";
import { chatMenuItems, insertChatCommand, isReportCommand, studioReportPrompt, type ChatCommand, type ChatMenu } from "./paneChatMenu";
import { completeMention, fileMention, fileSuggestions } from "./paneChatMentions";
import type { FileListResult } from "@shared/types";
import { paneChatDelivery, paneChatEffort } from "@shared/pane-chat-commands";
import { PANE_CHAT_PICKER_EVENT } from "../../tabs/agentChordTarget";
import SessionAgentMark from "../session-search/SessionAgentMark";
import { FileIcon } from "../icons";
import { AttachImages, ChatPictures } from "./PaneChatImages";
import { imageLabel } from "@shared/pane-chat-images";
import type { DraftImage } from "./chatImageDraft";
import "./pane-chat-commands.css";

export type ComposerAction = { kind: "send"; report?: string } | { kind: "stop" }
  | { kind: "command"; text: string; keepDraft: boolean };

interface Props extends PaneChatTarget {
  cwd?: string | null;
  paneControls?: React.ReactNode;
  identity?: string | null;
  visible: boolean;
  onTerminal(): void;
  composer: React.RefObject<HTMLTextAreaElement>;
  label: string;
  draft: string;
  images: DraftImage[];
  addImages(files: File[]): void;
  removeImage(index: number): void;
  ready: boolean;
  working: boolean;
  canStop: boolean;
  sending: boolean;
  onChange(text: string, cursor?: number): void;
  onEscape?(): void;
  onSubmit(action: ComposerAction): void;
}

export default function PaneChatComposer({
  paneId, sessionId, identity, revision, visible, onTerminal, paneControls, composer, runtime, label, draft, ready: canSend,
  images, addImages, removeImage, working, canStop, sending, onChange, onEscape, onSubmit, cwd,
}: Props) {
  const [pickerBusy, setPickerBusy] = useState(false);
  const ready = canSend && !pickerBusy;
  const [menu, setMenu] = useState<ChatMenu | null>(null);
  const [panel, setPanel] = useState<"model" | "usage" | null>(null);
  const [found, setDiscovery] = useState<(PaneChatDiscovery & { lookup: PaneChatTarget }) | null>(null);
  const [info, setInfo] = useState<PaneChatInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const details = panel === "usage";
  const [applied, setApplied] = useState<PaneChatInfo | null>(null);
  const [fast, setFast] = useState<string | null>(null);
  const [queuedReport, setQueuedReport] = useState<string | null>(null);
  const [cursor, setIndex] = useState(0);
  const [caret, setCaret] = useState(0);
  const [listing, setListing] = useState<{ root: string; result: FileListResult | "error" } | null>(null);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const markerLayer = useRef<HTMLDivElement>(null);
  const showMarkers = images.length > 0;
  useLayoutEffect(() => {
    const field = composer.current;
    const marks = markerLayer.current;
    if (!field || !marks) return;
    const align = () => {
      marks.style.width = field.clientWidth + "px";
      marks.scrollTop = field.scrollTop;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(field);
    field.addEventListener("scroll", align);
    return () => { observer.disconnect(); field.removeEventListener("scroll", align); };
  }, [composer, showMarkers]);
  const target = useMemo(() => visible && identity ? { paneId, sessionId, runtime, identity } : null,
    [visible, paneId, sessionId, runtime, identity]);
  const activeTarget = useRef(target);
  const text = draft.trim();
  const delivery = paneChatDelivery(runtime, text);
  const browsing = ready || working && !!target && !sending && !pickerBusy;
  const mention = menu === "typing" ? fileMention(draft, caret) : null;
  const root = browsing && mention ? cwd : null;
  const delegating = menu === "delegate";
  // Keep the existing @agent shortcut for a standalone prefix only.
  const agentPrefix = !!mention?.query && draft === "@" + mention.query;
  const installed = useInstalledAgentTools(delegating || agentPrefix);
  const requireChoice = !!mention || delegating || menu === "skills" || menu === "typing" && text.startsWith("$");
  const reporting = isReportCommand(text);
  const discovering = (!!menu && !mention && !delegating || reporting) && browsing;
  // A fast Enter can beat effect cleanup. Never route /report using a previous scan.
  const lookup = useMemo(() => discovering && target ? { ...target } : null, [target, discovering]);
  const { entries = null, ownReport = false } = found?.lookup === lookup ? found : {};
  const files = listing && listing.root === root ? listing.result : null;
  const query = mention?.query;
  const paths = useMemo(() => root && files && files !== "error" && query !== undefined
    ? fileSuggestions(root, files.files, query) : [], [root, files, query]);
  const commands = browsing && menu && (!mention || agentPrefix && (!root || files))
    ? chatMenuItems(runtime, menu, text, entries, installed, ownReport) : [];
  const options = mention ? [...paths, ...commands] : commands;
  const index = Math.min(cursor, Math.max(0, options.length - 1));
  const selected = options[index];
  const action = working ? "Stop generation" : reporting && !ownReport ? "Ask agent to report" : selected?.path ? "Insert file" : selected ? "Choose command" : delivery === "message" ? "Send message"
    : runtime === "codex" && text === "/fast" ? "Change fast mode"
    : delivery === "command" ? "Run in Terminal" : "Continue in Terminal";
  const rawModel = applied?.model || info?.model;
  const model = (runtime === "pi" || runtime === "omp") && rawModel ? piModelLabel(rawModel) : rawModel;
  const effort = applied ? applied.effort : info?.effort;
  const contextUsed = info?.contextWindow && info.contextTokens !== undefined
    ? Math.min(100, 100 * info.contextTokens / info.contextWindow) : null;

  useLayoutEffect(() => {
    activeTarget.current = target;
    setPickerBusy(false);
    setMenu(null);
    // A resumed CLI can confirm its identity after the panel opens. Keep
    // the read-only view, but never carry values or a model selection over.
    setPanel(previous => previous === "usage" ? previous : null);
    setInfo(null);
    setLoadingInfo(false);
    setApplied(null);
    setFast(null);
  }, [target]);

  useLayoutEffect(() => { setPanel(null); }, [visible, paneId, sessionId, runtime]);

  useEffect(() => {
    if (!target || !details && (working || runtime === "antigravity")) return;
    let current = true;
    setLoadingInfo(details);
    void window.spark.paneChat.info({ ...target, details }).then(result => {
      if (current) setInfo(result);
    }).catch(() => { if (current) setInfo(null); })
      .finally(() => { if (current) setLoadingInfo(false); });
    return () => { current = false; };
  }, [target, details, runtime, working, working ? undefined : revision]);

  useEffect(() => { setApplied(null); }, [revision]);

  useEffect(() => {
    if (!root) return;
    let current = true;
    void window.spark.fs.listFiles(root).then(result => {
      if (current) setListing({ root, result });
    }).catch(() => { if (current) setListing({ root, result: "error" }); });
    return () => { current = false; setListing(null); };
  }, [root]);

  useEffect(() => {
    if (!lookup) return;
    let current = true;
    void window.spark.paneChat.discover(lookup).then(result => {
      if (current) setDiscovery({ ...result, lookup });
    }).catch(() => { if (current) setDiscovery({ entries: [], ownReport: true, lookup }); });
    return () => { current = false; };
  }, [lookup]);

  useEffect(() => {
    if (!panel && !menu) return;
    const trigger = panel === "usage" ? ".pane-usage-trigger" : ".pane-command-model";
    const dismiss = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && editor.current?.contains(target)) {
        // The trigger owns the toggle. Dismissing on pointerdown there
        // would open it again on click. Slash completion needs the editor.
        if (panel ? target.closest(`.pane-session-menu, ${trigger}`) : !target.closest(".pane-chat-tools")) return;
      }
      setMenu(null);
      setPanel(null);
    };
    window.addEventListener("blur", dismiss);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    return () => {
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
    };
  }, [panel, menu]);

  function close() {
    setMenu(null);
    setPanel(null);
    composer.current?.focus({ preventScroll: true });
  }

  function run(command: string, keepDraft: boolean) {
    if (!ready) return;
    close();
    onSubmit({ kind: "command", text: command, keepDraft });
  }

  function choose(item: ChatCommand, keepDraft: boolean) {
    if (!browsing) return;
    if (item.action === "report") {
      close();
      if (!keepDraft && text === "/report" && ready) submitReport();
      else if (draft.length <= 31992 && !images.length) onChange("/report " + (keepDraft ? draft : ""));
      return;
    }
    if (item.action === "file") {
      if (!mention || !item.path) return;
      const update = completeMention(draft, mention, item.path);
      if (update.draft.length <= 32000) {
        close();
        onChange(update.draft, update.caret);
      }
      return;
    }
    // Let users prepare a command mid-turn. Never send it to a busy
    // terminal or execute it automatically when the turn ends.
    if (!ready && (item.action === "terminal" || item.action === "model" || item.action === "fast")) {
      close();
      if (!keepDraft || !draft) onChange(item.text);
      return;
    }
    if (item.action === "terminal") return run(item.text, keepDraft);
    const rest = keepDraft ? draft : "";
    close();
    if (item.action === "insert") {
      const updated = insertChatCommand(item, rest);
      if (updated.length <= 32000) onChange(updated);
      return;
    }
    if (!keepDraft) onChange("");
    if (item.action === "fast") void toggleFast();
    else if (item.action === "mcp") window.dispatchEvent(new CustomEvent("spark:open-capabilities"));
    else if (item.action === "delegate" || item.action === "skills") {
      setMenu(item.action);
      setIndex(0);
    } else setPanel(item.action);
  }

  // Runs in the CLI without leaving Chat: there is no menu to finish there.
  async function toggleFast() {
    if (!target || pickerBusy) return;
    setPickerBusy(true);
    setFast("Changing fast mode…");
    const result = await window.spark.paneChat.toggleFast(target).catch(() => null);
    if (activeTarget.current !== target) return;
    setPickerBusy(false);
    setFast(!result ? "Couldn’t change fast mode. Check Terminal." : result.refusal ??
      "Fast mode is " + (result.fast ? "on" : "off") + ". Codex keeps this for new sessions too.");
  }

  function openPicker(command: string) {
    const item = chatMenuItems(runtime, "button", "", [], null).find(item => item.text === command);
    if (item) choose(item, true);
  }

  function submitReport() {
    if (!entries) setQueuedReport(draft);
    else if (ownReport) run(text, false);
    else onSubmit({ kind: "send", report: studioReportPrompt(text.slice(7)) });
  }

  // Enter can come before discovery ends. Never send a draft edited since.
  useEffect(() => {
    if (queuedReport === null || queuedReport === draft && ready && !entries) return;
    setQueuedReport(null);
    if (queuedReport === draft && ready && !images.length) submitReport();
  }, [queuedReport, draft, ready, entries, images.length]);

  function submit() {
    if (panel) return;
    if (selected) return choose(selected, menu !== "typing");
    if (!ready || requireChoice || !text && !images.length) return;
    if (reporting) {
      if (images.length) return;
      close();
      submitReport();
      return;
    }
    if (delivery !== "message") {
      if (images.length) return;
      const exact = chatMenuItems(runtime, "button", "", [], null).find(item => item.text === text);
      // A completion inserts a trailing space. Keep that explicit native
      // choice even if a Studio action has the same spelling.
      if (exact && draft.trimEnd() === draft) choose(exact, false);
      else run(text, false);
    } else {
      close();
      setFast(null);
      onSubmit({ kind: "send" });
    }
  }

  useLayoutEffect(() => {
    const node = composer.current;
    const open = (event: Event) => openPicker((event as CustomEvent).detail === "model" ? "/model" : paneChatEffort(runtime));
    node?.addEventListener(PANE_CHAT_PICKER_EVENT, open);
    return () => node?.removeEventListener(PANE_CHAT_PICKER_EVENT, open);
  });

  useLayoutEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index, menu, text]);

  return (
    <div className="pane-chat-editor" ref={editor} onKeyDownCapture={event => {
      if (event.key === "Escape" && (panel || menu) && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
      {panel && target && <div className="pane-command-menu pane-session-menu spark-glass--strong spark-overlay-surface" role="dialog"
        data-panel={panel} aria-label={panel === "model" ? "Session model" : "Session details"}>
        {panel === "model" ? <PaneChatSettings key={target.identity} target={target} onBusy={setPickerBusy} onClose={close}
          onTerminal={() => { close(); onTerminal(); }}
          onApply={(model, effort) => { setApplied({ model, effort }); close(); }} /> : <>
          <PaneChatUsage loading={loadingInfo} info={applied ? { ...info, ...applied } : info} />
          <div className="pane-model-actions">
            {["claude", "grok", "antigravity"].includes(runtime) &&
              <button type="button" disabled={!ready} onClick={() => run("/usage", true)}>Limits in Terminal</button>}
            <button type="button" onClick={close}>Close</button>
          </div>
        </>}
      </div>}
      {(selected || requireChoice) && <div className="pane-command-menu spark-glass--strong spark-overlay-surface">
        <div className="pane-command-heading">{mention ? commands.length ? "Project files and agents" : "Project files" : delegating ? "Add a delegation request" :
          menu === "skills" ? "Skills and commands" : label + " commands"} <kbd>Esc</kbd></div>
        {!selected && <p role="status">{mention ? !root || files === "error" ? "Project files unavailable."
          : !files ? "Finding files…" : files.truncated ? "No matches in the first 10,000 files." : "No matching files."
          : delegating ? installed ? "No matching installed agents." : "Checking installed agents…"
          : entries ? "No matching skills or commands." : "Looking for skills…"}</p>}
        <div id={listId} ref={list} role="listbox" aria-label={mention ? "Project files" : label + " commands"}>
          {options.map((option, i) => <button key={option.path ?? option.text + option.action} id={listId + i} type="button" role="option"
            className={option.path ? "pane-file-choice" : undefined} title={option.path}
            disabled={working && menu === "button" && !!draft && ["model", "terminal", "fast"].includes(option.action)}
            tabIndex={-1} aria-selected={i === index} onMouseMove={() => setIndex(i)}
            onMouseDown={(event) => event.preventDefault()} onClick={() => choose(option, menu !== "typing")}>
            {option.agent && <SessionAgentMark agent={option.agent} size={15} />}
            {option.path && <FileIcon />}
            <code>{option.text}</code><span>{option.description}</span>
            {option.hint && <small>{option.hint}</small>}
          </button>)}
        </div>
        {delegating && <p>Review and send the request to {label}. It can start a separate session.</p>}
        {working && selected && ["model", "terminal", "fast"].includes(selected.action) &&
          <p>{menu === "button" && draft ? "Finish your draft before inserting a command." :
            "Inserts the command as a draft. Run it when " + label + " finishes."}</p>}
      </div>}
      <div className="pane-input">
      {showMarkers && <div ref={markerLayer} aria-hidden="true" className="pane-image-marks">
        {images.map((image, i) => <React.Fragment key={i}>
          {draft.slice(i ? images[i - 1].at + imageLabel(i - 1).length : 0, image.at)}
          <mark>{imageLabel(i)}</mark>
        </React.Fragment>)}
        {draft.slice(images.at(-1)!.at + imageLabel(images.length - 1).length) + "\u200b"}
      </div>}
      <textarea data-pane-chat-composer={visible ? "" : undefined} ref={composer} rows={1}
        title="Enter to send, Shift + Enter for a new line, / for commands, @ for files" maxLength={32000} readOnly={sending}
        value={draft} aria-label={"Message " + label} placeholder={"Message " + label + "…"}
        aria-autocomplete="list" aria-controls={selected ? listId : undefined}
        aria-activedescendant={selected ? listId + index : undefined}
        onSelect={event => {
          if (mention && (event.currentTarget.selectionStart !== caret || event.currentTarget.selectionEnd !== caret)) setMenu(null);
        }}
        onChange={(event) => {
          const value = event.target.value;
          const at = event.currentTarget.selectionStart;
          setCaret(at);
          setPanel(null);
          setMenu(fileMention(value, at) || /^[/$][\p{L}\p{N}_.:-]*$/u.test(value.trimStart()) ? "typing" : null);
          setIndex(0);
          onChange(value, event.currentTarget.selectionStart);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            if (onEscape) {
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
            if (selected.action === "insert" || selected.action === "file") choose(selected, false);
            else {
              setMenu(null);
              onChange(selected.text === "/" ? "/" : selected.text + " ");
            }
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (event.repeat) return;
            submit();
          }
        }} />
      </div>
      {images.length > 0 && <>
        <ChatPictures files={images.map(image => image.file)} remove={removeImage} disabled={sending} />
        {delivery !== "message" ? <small className="pane-image-hint">Remove images before running a slash command.</small> :
        runtime !== "codex" && runtime !== "claude" &&
          <small className="pane-image-hint">{label} receives local image paths in the marked positions.</small>}
      </>}
      {fast && <small className="pane-image-hint" role="status">{fast}</small>}
      <div className="pane-chat-controls">
        <AttachImages disabled={sending || pickerBusy} add={files => { close(); addImages(files); }} />
        <button type="button" className="pane-command-model" title={[model || "Change model", effort].filter(Boolean).join(" · ")}
          aria-label="Change model" aria-haspopup="dialog" aria-expanded={panel === "model"} disabled={!ready}
          onClick={() => panel === "model" ? close() : openPicker("/model")}>
          <SessionAgentMark agent={runtime} size={15} />
          <span>{model || label}</span>{effort && <small>{effort}</small>}
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
            strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m3 5 3 3 3-3" />
          </svg>
        </button>
        <button type="button" className="pane-command-trigger" title="Slash commands"
          aria-label="Slash commands" aria-haspopup="listbox" aria-expanded={!mention && (!!selected || requireChoice)}
          aria-controls={selected && !mention ? listId : undefined} disabled={!browsing}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            composer.current?.focus({ preventScroll: true });
            setPanel(null);
            setMenu(menu ? null : "button");
            setIndex(0);
          }}>
          <kbd>/</kbd><span>Commands</span>
        </button>
        {paneControls}
        <button type="button" className="pane-usage-trigger" aria-label="Session details" aria-haspopup="dialog"
          title={contextUsed === null ? "Session details and token counts" : Math.round(contextUsed) + "% of context used · Session details"} disabled={!target} aria-expanded={panel === "usage"}
          onClick={() => { setMenu(null); setPanel(panel === "usage" ? null : "usage"); }}>
          <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="6" strokeWidth="1.5" opacity=".45"/>
            {contextUsed !== null ?
              <circle cx="8" cy="8" r="6" strokeWidth="2" transform="rotate(-90 8 8)" pathLength="100"
                strokeDasharray={contextUsed + " 100"} /> :
              <path d="M8 11V7M8 5h.01" strokeLinecap="round" strokeWidth="1.5" />}
          </svg>
          {contextUsed !== null && <span className="pane-usage-value">{Math.round(contextUsed)}%</span>}
        </button>
        {!selected && !working && delivery !== "message" && <span className="pane-command-action">{action}</span>}
        <button type="button" title={action} aria-label={action}
          disabled={working ? !canStop : !ready || !text && !images.length || images.length > 0 && delivery !== "message" || !!panel || requireChoice && !selected}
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
