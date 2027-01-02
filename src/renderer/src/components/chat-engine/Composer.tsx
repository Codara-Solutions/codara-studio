import {
  useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  forwardRef, type KeyboardEvent, type ReactNode,
} from "react";
import type { ChatEngineRuntime, ChatSettings, ChatSnapshot } from "@shared/chat-engine";
import { commandFirst } from "@shared/image-marks";
import { TAB_LINK_SCHEME } from "@shared/tab-links";
import { PANE_CHAT_PICKER_EVENT } from "../../tabs/agentChordTarget";
import { linkTarget, openAgents, openAgentStates, type OpenAgent, type OpenAgentState } from "../agent-board/openAgents";
import LazyFileNodeIcon from "../file-icons/LazyFileNodeIcon";
import { editText, heldMarks } from "./imageMarks";
import { useDraftMarks } from "./useDraftMarks";
import { pasteDraftImages } from "./pasteImages";
import { completeMention, enterFolder } from "@shared/file-mentions";
import { composerPlaceholder, findTrigger, menuItems, reportPrompt, scopeLabel, skillName, type MenuItem, type StudioAction, type Trigger } from "./commandMenu";
import {
  EMPTY_DRAFT, isEmptyDraft, readDraft, stepHistory, subscribeDraft, writeDraft, type ComposerDraft, type HistoryPosition,
} from "./composerDraft";
import { DraftMarks, type DraftMark } from "./DraftMarks";
import { addMention, collapseMentions, expandMentions, findMentions, mentionAt } from "./draftMentions";
import { AgentMark, Icon, Spinner } from "./icons";
import { DraftPictureView } from "./pictures";
import { SecretPrompt, type SecretSlot } from "../chat-visuals/SecretPrompt";
import { currentModel, ModelPicker, PermissionPicker, UsageMeter, type AgentChange, type AgentChoice } from "./pickers";

// The composer's layout, its command menu and the choice between queue and
// steer follow T3 Code (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.:
// ChatComposer, ComposerControlsBar, ComposerPrimaryActions,
// ComposerCommandMenu, composerCommandKey and composerPromptHistory).

const MAX_HEIGHT = 208;
const MOD = navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl";

export interface ComposerHandle {
  focus(): void;
  /** Focuses with the caret after everything written. */
  focusEnd(): void;
  attach(files: File[]): void;
}

export const Composer = forwardRef<ComposerHandle, {
  draftKey: string;
  cwd: string;
  label: string;
  runtime: ChatEngineRuntime;
  /** The user's own earlier messages, oldest first. */
  history(): { id: string; text: string; recall(): ComposerDraft }[];
  /** Set while text typed here answers a waiting approval with "no". */
  decline?(text: string): void;
  snapshot: ChatSnapshot | null;
  settings: ChatSettings;
  working: boolean;
  stopping: boolean;
  compacting: boolean;
  visible: boolean;
  paneControls?: ReactNode;
  submit(draft: ComposerDraft, steer: boolean): void;
  stop(): void;
  configure(settings: ChatSettings): void;
  compact(): void;
  openInTerminal?(): void;
  report(message: string | null): void;
  /** The list of the agents this conversation started. */
  subagents?: ReactNode;
  /** Before a chat exists (Home): which agent gets the message. There is no session yet to open in Terminal. */
  agentChoice?: AgentChoice;
  /** The agent is on another computer: it can get pictures, and no file or tab of this one. */
  remote?: boolean;
  /** Goes on with another agent in a running chat. */
  agentChange?: AgentChange;
  /** Why nothing can be sent for now. */
  hold?: string | null;
  /** A secret an agent waits for. It takes the box until it is answered; the draft stays below it. */
  secretSlot?: SecretSlot;
  /** Where the chat will run, at the start of the strip. */
  place?: ReactNode;
}>(function Composer(props, ref) {
  const { draftKey, cwd, label, snapshot, settings, working, stopping, visible, configure, report, secretSlot } = props;
  const secret = secretSlot?.secret;
  const draft = useSyncExternalStore(listener => subscribeDraft(draftKey, listener), () => readDraft(draftKey));
  const capabilities = snapshot?.capabilities;
  const model = currentModel(snapshot?.models ?? [], settings);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const secretBox = useRef<HTMLDivElement>(null);
  const lastSecret = useRef<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [placed, setPlaced] = useState<{ position: number } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState(0);
  const [open, setOpen] = useState<"model" | "permissions" | null>(null);
  const [files, setFiles] = useState<{ cwd: string; list: { path: string }[]; error?: string } | null>(null);
  const [agents, setAgents] = useState<{ list: OpenAgent[]; states: Record<string, OpenAgentState> } | null>(null);
  const [alternate, setAlternate] = useState(false);
  const position = useRef<HistoryPosition | null>(null);
  const menuId = useId();
  const empty = isEmptyDraft(draft);
  const canSteer = !!capabilities?.steer;

  const marks = useDraftMarks(draftKey, textarea, position => {
    setCaret(position);
    setPlaced({ position });
  });
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const update = (patch: Partial<ComposerDraft>) => writeDraft(draftKey, { ...readDraft(draftKey), ...patch });

  // Shows what a click would do while the key is down.
  const choosing = working && !empty && canSteer;
  useEffect(() => {
    if (!choosing) return;
    const track = (event: KeyboardEventInit) => setAlternate(!!(event.metaKey || event.ctrlKey));
    const release = () => setAlternate(false);
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", release);
    return () => {
      release();
      window.removeEventListener("keydown", track);
      window.removeEventListener("keyup", track);
      window.removeEventListener("blur", release);
    };
  }, [choosing]);

  const attach = (added: File[]) => {
    const takesImages = !capabilities || capabilities.images && model?.images !== false;
    const pictures: File[] = [];
    const paths: string[] = [];
    let error: string | null = null;
    for (const file of added) {
      if (file.type.startsWith("image/") && takesImages) {
        pictures.push(file);
        continue;
      }
      // A picture from the clipboard has no path to fall back on.
      const path = props.remote ? "" : window.spark.fs.getPathForFile(file);
      if (path) paths.push(path);
      else error = file.type.startsWith("image/") ? `${model?.label ?? label} does not take images.` : props.remote ? "Only pictures can go to another computer." : `“${file.name}” has no path on this computer.`;
    }
    if (paths.length) update({ files: [...new Set([...readDraft(draftKey).files, ...paths])] });
    report((pictures.length ? marks.add(pictures) : null) ?? error);
  };
  const attachRef = useRef(attach);
  attachRef.current = attach;

  useImperativeHandle(ref, () => ({
    focus: () => (secretBox.current?.querySelector("input") ?? textarea.current)?.focus({ preventScroll: true }),
    focusEnd: () => {
      const { length } = readDraft(draftKey).text;
      setCaret(length);
      setPlaced({ position: length });
      requestAnimationFrame(() => textarea.current?.scrollTo(0, textarea.current.scrollHeight));
    },
    attach: added => attachRef.current(added),
  }), [draftKey]);

  // Only the user's own Save or Skip moves the focus on. After any other change
  // they may still be typing, and the rest would go to the wrong place.
  const secretId = secret?.id ?? null;
  useLayoutEffect(() => {
    const last = lastSecret.current;
    lastSecret.current = secretId;
    if (last && last !== secretId && secretSlot?.answered(last) && document.activeElement === document.body) {
      (secretBox.current?.querySelector("input") ?? textarea.current)?.focus({ preventScroll: true });
    }
  }, [secretId]);

  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || !visible) return;
    const fit = () => {
      // Measuring takes the text's height away for a moment. The conversation
      // above would grow into it and lose its scroll position for good.
      const box = node.parentElement!;
      box.style.minHeight = box.offsetHeight + "px";
      node.style.height = "0";
      const height = node.scrollHeight;
      node.style.height = Math.min(height, MAX_HEIGHT) + "px";
      node.style.overflowY = height > MAX_HEIGHT ? "auto" : "hidden";
      box.style.minHeight = "";
    };
    fit();
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return;
      width = node.clientWidth;
      fit();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [draft.text, visible]);

  useEffect(() => {
    const node = textarea.current;
    if (!node) return;
    const paste = (event: ClipboardEvent) => {
      if (pasteDraftImages(event, added => attachRef.current(added))) return;
      const pasted = event.clipboardData?.getData("text/plain") ?? "";
      if (event.defaultPrevented || !pasted.includes(TAB_LINK_SCHEME + "//")) return;
      const current = readDraft(draftKey);
      const named = collapseMentions(pasted, current.agents, link => linkTarget(link)?.name ?? null);
      if (named.text === pasted) return;
      event.preventDefault();
      writeDraft(draftKey, { ...current, agents: named.agents });
      marksRef.current.paste(named.text);
    };
    const pick = (event: Event) => {
      // The app has one chord for the model and one for effort. One menu holds both.
      if ((event as CustomEvent).detail === "model" || (event as CustomEvent).detail === "effort") setOpen("model");
    };
    node.addEventListener("paste", paste);
    node.addEventListener(PANE_CHAT_PICKER_EVENT, pick);
    return () => {
      node.removeEventListener("paste", paste);
      node.removeEventListener(PANE_CHAT_PICKER_EVENT, pick);
    };
  }, [draftKey]);

  const mentions = useMemo(() => findMentions(draft.text, draft.agents), [draft.text, draft.agents]);
  const chips = useMemo<DraftMark[]>(() => [
    ...mentions.map(({ start, end, mention }) => {
      const runtime = linkTarget(mention.link)?.runtime;
      return { start, end, icon: runtime ? <AgentMark runtime={runtime} size={12} /> : <Icon name="external" size={12} /> };
    }),
    ...heldMarks(draft).map(({ start, end }) => ({ start, end })),
  ].sort((a, b) => a.start - b.start), [mentions, draft.text, draft.pictures]);
  const trigger = useMemo<Trigger | null>(() => {
    const found = caret === null || mentionAt(mentions, caret) ? null : findTrigger(draft.text, caret);
    return found?.kind === "file" && props.remote ? null : found;
  }, [draft.text, mentions, caret, props.remote]);
  const triggerKey = trigger && trigger.kind + ":" + trigger.start;
  const wantsFiles = trigger?.kind === "file";
  useEffect(() => {
    if (!wantsFiles) return;
    let current = true;
    void window.spark.fs.listFiles(cwd).then(
      result => { if (current) setFiles({ cwd, list: result.files }); },
      () => { if (current) setFiles({ cwd, list: [], error: "Studio could not list this folder." }); },
    );
    return () => { current = false; };
  }, [wantsFiles, cwd]);
  const ownPane = snapshot?.paneId;
  useEffect(() => {
    if (!wantsFiles) return;
    let current = true;
    const list = openAgents(ownPane);
    setAgents({ list, states: {} });
    if (list.length) void openAgentStates().then(states => { if (current) setAgents({ list, states }); }, () => undefined);
    return () => { current = false; };
  }, [wantsFiles, ownPane]);
  const known = files?.cwd === cwd ? files : null;
  const items = useMemo(() => trigger ? menuItems(trigger, { snapshot, cwd, files: known?.list ?? null, agents: agents?.list, agentStates: agents?.states, terminal: !!props.openInTerminal }) : [],
    [trigger, snapshot?.commands, snapshot?.capabilities, snapshot?.models, cwd, known, agents]);
  const menuOpen = !!trigger && triggerKey !== dismissed && (items.length > 0 || trigger.kind === "file" || !draft.text.slice(0, trigger.start).trim());
  const active = Math.min(highlighted, Math.max(0, items.length - 1));
  useEffect(() => setHighlighted(0), [trigger?.query, triggerKey]);
  useEffect(() => {
    menuRef.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [active, menuOpen]);

  const place = (text: string, position: number) => {
    const next = editText(readDraft(draftKey), text, position);
    update({ text: next.text, pictures: next.pictures });
    setCaret(next.caret);
    setPlaced({ position: next.caret });
  };
  // Before the next key: a caret set a frame later would jump under fast typing.
  useLayoutEffect(() => {
    if (!placed) return;
    textarea.current?.focus({ preventScroll: true });
    textarea.current?.setSelectionRange(placed.position, placed.position);
  }, [placed]);

  const act = (action: StudioAction) => {
    if (action === "model" || action === "permissions") setOpen(action);
    else if (action === "fast") configure({ fastMode: !settings.fastMode });
    else if (action === "compact") props.compact();
    else if (action === "mcp") window.dispatchEvent(new CustomEvent("spark:open-capabilities", { detail: { tab: "mcp" } }));
    else props.openInTerminal?.();
  };

  const accept = (item: MenuItem, goInside = false) => {
    if (!trigger) return;
    const without = draft.text.slice(0, trigger.start) + draft.text.slice(trigger.end).replace(/^ /, "");
    if (item.type === "mention") {
      const added = addMention(draft.agents ?? [], item.agent);
      const rest = draft.text.slice(trigger.end);
      const text = draft.text.slice(0, trigger.start) + "@" + added.name + (/^\s/.test(rest) ? "" : " ");
      update({ agents: added.agents });
      place(text + rest, text.length);
    } else if (item.type === "file") {
      const next = (goInside && item.isDir ? enterFolder : completeMention)(draft.text, trigger, item.path);
      place(next.draft, next.caret);
      setHighlighted(0);
    } else if (item.type === "studio" && item.action !== "report") {
      place(without, trigger.start);
      act(item.action);
    } else if (item.type === "agent" && item.command.kind === "skill") {
      update({ skill: { name: item.command.name, ...(item.command.path ? { path: item.command.path } : {}) } });
      place(without, trigger.start);
    } else {
      const text = "/" + (item.type === "agent" ? item.command.name : "report") + " ";
      place(draft.text.slice(0, trigger.start) + text + draft.text.slice(trigger.end), trigger.start + text.length);
    }
  };

  // While a turn runs a message joins it. With the key held it waits for the end.
  const send = (queue: boolean) => {
    if (empty) return;
    if (props.hold) return report(props.hold);
    const written = readDraft(draftKey);
    const taken = written.pictures.length ? { ...written, text: commandFirst(written.text) } : written;
    const typed = /^\/([\w-]+)$/.exec(taken.text.trim());
    const local = typed && !taken.pictures.length && !taken.files.length && !taken.skill &&
      menuItems({ kind: "command", query: typed[1], start: 0, end: 0 }, { snapshot, cwd, files: null, terminal: !!props.openInTerminal })
        .find(item => item.type === "studio" && item.action !== "report" && item.label === "/" + typed[1]);
    const issue = props.decline ? null : reportPrompt(taken.text, snapshot);
    writeDraft(draftKey, EMPTY_DRAFT);
    marks.reset();
    setCaret(null);
    report(null);
    position.current = null;
    if (issue) props.submit({ ...taken, text: issue }, !queue && working && canSteer);
    else if (local && local.type === "studio") act(local.action);
    else if (props.decline && taken.text.trim() && !taken.pictures.length && !taken.files.length && !taken.skill) props.decline(expandMentions(taken.text.trim(), taken.agents));
    else props.submit(taken, !queue && working && canSteer);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || composing.current) return;
    if (menuOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(triggerKey);
        return;
      }
      if (items.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        setHighlighted((active + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
        return;
      }
      if (items.length && (event.key === "Tab" || event.key === "Enter") && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        accept(items[active], event.key === "Tab");
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      send(event.metaKey || event.ctrlKey);
    } else if (event.key === "Escape" && working && !stopping) {
      event.preventDefault();
      props.stop();
    } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
      const node = event.currentTarget;
      const back = event.key === "ArrowUp";
      if (node.selectionStart !== node.selectionEnd || node.selectionStart !== (back ? 0 : draft.text.length) && draft.text !== position.current?.recalled) return;
      // In a recalled message of several lines the arrows first move through it.
      if (draft.text && (back ? draft.text.slice(0, node.selectionStart) : draft.text.slice(node.selectionStart)).includes("\n")) return;
      const entries = props.history();
      const step = stepHistory(entries, position.current, draft.text, back);
      if (!step) return;
      event.preventDefault();
      const { text, pictures, agents } = entries.find(entry => entry.id === step.position?.id)?.recall() ?? EMPTY_DRAFT;
      position.current = step.position && { ...step.position, recalled: text };
      marks.reset();
      update({ text, pictures, agents });
      setPlaced({ position: text.length });
    } else if (event.key === "Backspace" && draft.skill && !event.currentTarget.selectionStart && !event.currentTarget.selectionEnd) {
      event.preventDefault();
      update({ skill: undefined });
    } else if ((event.key === "Backspace" || event.key === "Delete") && !event.metaKey) marks.beforeDelete(event.currentTarget, event.key);
  };

  const queues = working && (!canSteer || alternate);
  const sendLabel = props.decline ? "Decline with this message" : !working ? "Send message" : queues ? "Queue message" : "Steer message";
  const sendTitle = props.decline || !working ? sendLabel : canSteer ? `Click to steer, ${MOD}-click to queue` : "Queue message";
  const emptyMenu = trigger?.kind === "file" ? !known ? "Searching workspace files..." : known.error ?? "No matching files or folders."
    : trigger?.kind === "skill" ? "No skills found. Try / to browse commands." : "No matching command.";

  return <div className="ce-dock-inner">
    {secret && <div ref={secretBox}><SecretPrompt key={secret.id} slot={secretSlot} secret={secret} visible={visible} /></div>}
    <div className="ce-composer" hidden={!!secret}>
      {menuOpen && <div ref={menuRef} id={menuId} className="ce-command-menu" role="listbox"
        aria-label={trigger.kind === "file" ? "Agents and files" : trigger.kind === "skill" ? "Skills" : "Commands"}>
        {items.map((item, index) => <button key={item.id} id={menuId + index} type="button" role="option" tabIndex={-1} aria-selected={index === active}
          // The text keeps the focus, so typing goes on filtering.
          onMouseDown={event => event.preventDefault()} onMouseMove={() => setHighlighted(index)} onClick={() => accept(item)}>
          {item.type === "file" ? <LazyFileNodeIcon name={item.label} isDir={item.isDir} size={16} />
            : item.type === "mention" ? <AgentMark runtime={item.agent.runtime} />
            : <Icon name={item.type === "agent" && item.command.kind === "skill" ? "skill" : "command"} />}
          <strong>{item.label}</strong><span title={item.detail}>{item.detail}</span>
          {item.type === "agent" && item.command.scope && <small>{scopeLabel(item.command, trigger.kind === "skill")}</small>}
          {item.type === "file" && item.isDir && index === active && item.path.toLowerCase() !== trigger.query.toLowerCase() && <small>Tab to look inside</small>}
        </button>)}
        {!items.length && <p className="ce-quiet">{emptyMenu}</p>}
      </div>}
      {(draft.pictures.length > 0 || draft.files.length > 0 || draft.skill) && <div className="ce-attachments">
        {draft.pictures.map((picture, index) => <DraftPictureView key={picture.id} picture={picture} number={index + 1} remove={() => marks.remove(picture.id)} />)}
        {draft.skill && <span className="ce-file is-removable"><Icon name="skill" size={13} />{skillName(draft.skill.name)}
          <button type="button" aria-label={"Remove skill " + skillName(draft.skill.name)} onClick={() => update({ skill: undefined })}><Icon name="close" size={11} /></button>
        </span>}
        {draft.files.map(file => {
          const name = file.replace(/[\\/]$/, "").split(/[\\/]/).pop();
          return <span key={file} className="ce-attached" title={file}><Icon name="file" /><span>{name}</span>
            <button type="button" className="ce-ghost" aria-label={"Remove " + name} onClick={() => update({ files: readDraft(draftKey).files.filter(item => item !== file) })}><Icon name="close" size={14} /></button>
          </span>;
        })}
      </div>}
      <div className="ce-draft"><textarea ref={textarea} rows={1} value={draft.text} data-pane-chat-composer="" aria-label={"Message " + label} spellCheck
        placeholder={props.decline ? "Send feedback to decline this request" : props.remote ? "Ask anything. / commands" : composerPlaceholder(snapshot)}
        aria-autocomplete="list" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined} role="combobox"
        aria-activedescendant={menuOpen && items.length ? menuId + active : undefined}
        onChange={event => {
          marks.change(event.target, (event.nativeEvent as InputEvent).inputType);
          setCaret(event.target.selectionStart);
          setDismissed(null);
        }}
        onSelect={event => {
          marks.skip(event.currentTarget);
          setCaret(event.currentTarget.selectionStart === event.currentTarget.selectionEnd ? event.currentTarget.selectionStart : null);
        }}
        onBlur={() => setCaret(null)}
        onCompositionStart={() => { composing.current = true; }}
        // Safari's engine sends the closing Enter after compositionend.
        onCompositionEnd={() => { setTimeout(() => { composing.current = false; }); }}
        onKeyDown={onKeyDown} />
        <DraftMarks text={draft.text} marks={chips} textarea={textarea} /></div>
      <div className="ce-composer-bar">
        <input ref={picker} type="file" multiple hidden accept={props.remote ? "image/*" : undefined} onChange={event => {
          attach([...event.target.files ?? []]);
          event.target.value = "";
        }} />
        <button type="button" className="ce-ghost ce-attach" aria-label={props.remote ? "Attach images" : "Attach files or images"} title={props.remote ? "Attach images" : "Attach files or images"} onClick={() => picker.current?.click()}><Icon name="attach" /></button>
        <span className="ce-hint">{props.decline && !empty ? "Declines the request" : ""}</span>
        {capabilities && <ModelPicker runtime={props.runtime} agents={props.agentChoice} change={props.agentChange} remote={props.remote} models={snapshot.models} settings={settings} capabilities={capabilities} configure={configure}
          open={open === "model"} setOpen={next => setOpen(next ? "model" : null)} returnFocus={textarea} />}
        {working && empty ? <button type="button" className="ce-round is-stop" aria-label={stopping ? "Stopping" : "Stop"} title={stopping ? "Stopping" : "Stop (Esc)"} disabled={stopping} onClick={props.stop}>
          {stopping ? <Spinner /> : <i />}
        </button> : <button type="button" className="ce-round is-send" aria-label={sendLabel} title={sendTitle}
          disabled={empty} onClick={event => {
            send(event.metaKey || event.ctrlKey);
            textarea.current?.focus({ preventScroll: true });
          }}><Icon name={props.decline || !working ? "send" : queues ? "queue" : "steer"} /></button>}
      </div>
    </div>
    <div className="ce-strip">
      {props.place && <>{props.place}<span className="ce-grow" /></>}
      {capabilities && <PermissionPicker settings={settings} capabilities={capabilities} configure={configure}
        open={open === "permissions"} setOpen={next => setOpen(next ? "permissions" : null)} returnFocus={textarea} />}
      {!props.place && <span className="ce-grow" />}
      {snapshot && <UsageMeter usage={snapshot.usage} compact={props.compact} canCompact={!!capabilities?.compact && !working && !props.compacting} />}
      {props.subagents}
      {!props.agentChoice && props.openInTerminal && <button type="button" className="ce-strip-btn" aria-label="Open in Terminal" title="Open in Terminal" onClick={props.openInTerminal}><Icon name="command" size={14} /><span>Open in Terminal</span></button>}
      {props.paneControls}
    </div>
  </div>;
});
