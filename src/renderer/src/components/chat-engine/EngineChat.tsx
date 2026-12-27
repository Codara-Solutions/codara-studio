import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ChatInput, ChatOpenRequest, ChatQueued, ChatSnapshot } from "@shared/chat-engine";
import { MarkdownWorkspaceContext } from "../chat/Markdown";
import { RuntimeMark } from "../BrandMarks";
import { ChatClient, chatEngineApi, type ChatView } from "./chatClient";
import { ChatRows, type ChatActions } from "./chatContext";
import { Composer, type ComposerHandle } from "./Composer";
import {
  dataUrlBytes, draftInput, EMPTY_DRAFT, inputDraft, mergeDraft, readDraft, seedDraft, writeDraft, type ComposerDraft,
} from "./composerDraft";
import { Icon, Spinner } from "./icons";
import { RequestPanel, requestTitle } from "./Requests";
import { PendingMessage, TaskList, type TodoItem } from "./rows";
import { Timeline } from "./Timeline";
import { createTimeline, type Turn, type UserItem } from "./turns";
import { useStickToBottom } from "./useStickToBottom";
import "./chat-engine.css";

const LABEL: Record<ChatOpenRequest["runtime"], string> = {
  claude: "Claude", codex: "Codex", grok: "Grok", pi: "Pi", omp: "Oh My Pi", antigravity: "Antigravity",
};

export interface EngineChatProps {
  chatId: string | null;
  opening: ChatOpenRequest;
  visible: boolean;
  active: boolean;
  paneControls?: ReactNode;
  onOpened(snapshot: ChatSnapshot): void;
  onOpenInTerminal(): void;
  /** Opens a forked session. Without it, chats offer no fork. */
  onForked?(nativeSessionId: string): void;
  draftKey: string;
  /** Used only when draftKey has no draft yet. */
  initialDraft?: string;
}

/** The text and pictures of a sent message, for an explicit resend. */
async function sentInput(item: UserItem): Promise<ChatInput> {
  const images = (item.images ?? []).map(image => {
    const bytes = dataUrlBytes(image.url);
    if (!bytes) throw new Error(`“${image.name}” is no longer available. Attach it again.`);
    return { name: image.name, mime: image.mime, bytes };
  });
  return { text: item.text, ...(images.length ? { images } : {}), ...(item.files?.length ? { files: item.files } : {}) };
}

function QueueList({ queue, held, canSteer, edit, sendNow, remove }: {
  queue: ChatQueued[];
  held: boolean;
  canSteer: boolean;
  edit(id: string): void;
  sendNow(id: string): void;
  remove(id: string): void;
}) {
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setBusy(null), [queue]);
  const shown = all || queue.length <= 3 ? queue : queue.slice(0, 2);
  const run = (id: string, action: (id: string) => void) => {
    setBusy(id);
    action(id);
  };
  return <div className="ce-queue" role="group" aria-label="Queued messages" data-held={held || undefined}>
    {held && <p className="ce-queue-note" role="status"><Icon name="alert" size={14} />
      On hold because the last turn did not finish. {queue.length === 1 ? "It goes" : "They go"} out after your next message is done.
    </p>}
    {shown.map(item => {
      const name = item.text.trim().slice(0, 60) || "message";
      return <div key={item.id} className="ce-queued">
        <p>{item.text}{item.imageCount > 0 && <span className="ce-quiet"> {item.imageCount} {item.imageCount === 1 ? "image" : "images"}</span>}</p>
        {(canSteer || held && queue.length === 1) && <button type="button" className="ce-ghost has-text" disabled={!!busy} aria-label={"Send now: " + name}
          title={held ? "Send now" : "Send into the running turn"} onClick={() => run(item.id, sendNow)}><Icon name="steer" size={14} /><span>Send now</span></button>}
        <button type="button" className="ce-ghost has-text" disabled={!!busy} aria-label={"Edit: " + name} title="Take back to the composer" onClick={() => run(item.id, edit)}><Icon name="edit" size={14} /><span>Edit</span></button>
        <button type="button" className="ce-ghost" disabled={!!busy} aria-label={"Remove: " + name} title="Remove" onClick={() => run(item.id, remove)}><Icon name="close" size={14} /></button>
      </div>;
    })}
    {queue.length > 3 && <button type="button" className="ce-link" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${queue.length} queued`}</button>}
  </div>;
}

function TaskDock({ item }: { item: TodoItem }) {
  const [open, setOpen] = useState(false);
  const done = item.steps.filter(step => step.status === "done").length;
  const now = item.steps.find(step => step.status === "running") ?? item.steps.find(step => step.status === "pending");
  return <div className="ce-task-dock">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name="tasks" size={15} /><span className="ce-num">{done}/{item.steps.length}</span><span className="ce-task-now">{now?.text ?? "All tasks done"}</span>
      <Icon name="chevron" size={13} className={open ? "ce-chevron is-open" : "ce-chevron"} />
    </button>
    {open && <TaskList steps={item.steps} live />}
  </div>;
}

function activeTasks(turns: Turn[]): TodoItem | null {
  const turn = turns[turns.length - 1];
  if (!turn?.active) return null;
  for (let index = turn.source.length - 1; index >= 0; index--) {
    const item = turn.source[index];
    if (item.type === "todo" && !item.parentId) return item.steps.length ? item : null;
  }
  return null;
}

export default function EngineChat(props: EngineChatProps) {
  const { chatId, opening, visible, active, draftKey, onForked } = props;
  const label = LABEL[opening.runtime];
  const latest = useRef(props);
  latest.current = props;
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [client] = useState(() => {
    seedDraft(draftKey, props.initialDraft ?? "");
    // The key is fixed for this client: a message returned after a switch
    // still lands in the draft it came from.
    return new ChatClient(chatEngineApi(), {
      key: draftKey,
      onReturned(_, input, reason) {
        writeDraft(draftKey, mergeDraft(inputDraft(input), readDraft(draftKey)));
        if (reason) setError(reason);
      },
      onError: setError,
    });
  });
  const current = useSyncExternalStore(client.subscribe, client.getView);
  // A hidden pane keeps its data current but does not render it.
  const frozen = useRef<ChatView>(current);
  if (visible) frozen.current = current;
  const view = frozen.current;
  const { snapshot, pending, settings } = view;

  const open = useCallback(async (id: string | null, restart = false) => {
    setError(null);
    const known = client.getView().snapshot;
    const request = latest.current.opening;
    const next = await client.open(id, {
      ...request,
      ...(known?.nativeSessionId ? { nativeSessionId: known.nativeSessionId } : {}),
      ...(restart && known ? { settings: known.settings } : {}),
    }, restart);
    if (next) latest.current.onOpened(next);
  }, [client]);

  useEffect(() => {
    client.start();
    // onOpened hands our own id back through the prop.
    if (!chatId || client.getView().snapshot?.id !== chatId) void open(chatId);
  }, [client, chatId, open]);
  useEffect(() => () => client.stop(), [client]);

  const state = snapshot?.state ?? (view.openError ? "failed" : "starting");
  const working = state === "working" || state === "waiting";
  const ended = !view.opening && (state === "failed" || state === "closed");
  useEffect(() => { if (!working) setStopping(false); }, [working]);

  const [derive] = useState(createTimeline);
  const turns = useMemo(() => derive({
    items: snapshot?.items ?? [], active: working && !!snapshot?.turnId, outcomes: view.outcomes,
  }), [derive, snapshot?.items, snapshot?.turnId, working, view.outcomes]);
  const { away, unseen, jump } = useStickToBottom(scroller, content, visible, snapshot?.items);

  useEffect(() => {
    if (!visible || !active) return;
    const focused = document.activeElement;
    // Another pane's field may hold a half-typed line.
    if (!focused || focused === document.body || !focused.matches("input, textarea, [contenteditable=true]")) composer.current?.focus();
  }, [visible, active]);

  const send = useCallback((input: ChatInput, steer = false) => {
    client.send(input, steer);
    jump();
    const now = client.getView();
    if (!now.opening && (now.openError || now.snapshot?.state === "failed" || now.snapshot?.state === "closed")) void open(null, true);
  }, [client, jump, open]);

  // Nobody should have to guess that a held message went nowhere.
  useEffect(() => {
    if (ended && pending.some(item => item.status === "held")) client.returnHeld(view.openError ?? snapshot?.error ?? `${label} could not start.`);
  }, [client, ended, label, pending, snapshot?.error, view.openError]);

  const submit = useCallback((draft: ComposerDraft, steer: boolean) => {
    const cwd = latest.current.opening.cwd;
    draftInput(draft, cwd, client.getView().snapshot?.capabilities.files ?? false).then(input => send(input, steer), () => {
      writeDraft(draftKey, mergeDraft(draft, readDraft(draftKey)));
      setError("An attached picture could not be read. Attach it again.");
    });
  }, [client, draftKey, send]);

  const stop = useCallback(() => {
    setStopping(true);
    void client.run((api, id) => api.stop(id)).then(result => { if (!result) setStopping(false); });
  }, [client]);
  const compact = useCallback(() => { void client.run((api, id) => api.compact(id)); }, [client]);
  const configure = useCallback((next: Parameters<ChatClient["configure"]>[0]) => {
    setError(null);
    void client.configure(next);
  }, [client]);

  const intoComposer = useCallback((draft: ComposerDraft) => {
    writeDraft(draftKey, mergeDraft(draft, readDraft(draftKey)));
    composer.current?.focus();
  }, [draftKey]);

  const actions = useMemo<ChatActions>(() => ({
    draft: text => {
      const now = readDraft(draftKey);
      writeDraft(draftKey, { ...now, text: now.text.trim() ? now.text.replace(/\s+$/, "") + "\n\n" + text : text });
      composer.current?.focus();
    },
    reply: text => send({ text }),
    resend: item => {
      const known = client.inputOf(item.clientId);
      (known ? Promise.resolve(known) : sentInput(item)).then(input => send(input), reason => setError((reason as Error).message));
    },
    takeBack: item => {
      const known = client.inputOf(item.clientId);
      (known ? Promise.resolve(known) : sentInput(item)).then(input => intoComposer(inputDraft(input)), reason => {
        intoComposer({ ...EMPTY_DRAFT, text: item.text, files: item.files ?? [] });
        setError((reason as Error).message);
      });
    },
    retry: item => {
      const items = client.getView().snapshot?.items ?? [];
      for (let index = items.findIndex(entry => entry.id === item.id); index >= 0; index--) {
        const entry = items[index];
        if (entry.type === "user" && !entry.parentId) return actions.resend(entry);
      }
      setError("There is no message to send again.");
    },
    rewind: async item => {
      const result = await client.run((api, id) => api.rewind(id, item.id));
      if (result) intoComposer(inputDraft(result.value));
    },
    fork: itemId => {
      void client.run((api, id) => api.fork(id, itemId)).then(result => { if (result) latest.current.onForked?.(result.value.nativeSessionId); });
    },
  }), [client, draftKey, intoComposer, send]);

  const id = snapshot?.id ?? "";
  const canRewind = !!snapshot?.capabilities.rewind;
  const canFork = !!snapshot?.capabilities.fork && !!onForked;
  const settled = state === "idle";
  const rows = useMemo(() => ({
    chatId: id, runtime: opening.runtime, label, cwd: opening.cwd, canRewind, canFork, settled, actions,
  }), [id, opening.runtime, label, opening.cwd, canRewind, canFork, settled, actions]);

  const takeQueued = async (queuedId: string, then: (input: ChatInput) => void) => {
    const result = await client.run((api, chat) => api.unqueue(chat, queuedId));
    if (result) then(result.value);
  };
  const respond = async (requestId: string, response: Parameters<ReturnType<typeof chatEngineApi>["respond"]>[2]) =>
    !!await client.run((api, chat) => api.respond(chat, requestId, response));

  const requests = snapshot?.requests ?? [];
  const queue = snapshot?.queue ?? [];
  const tasks = activeTasks(turns);
  const nothing = !turns.length && !pending.length;
  const compacting = snapshot?.items.some(item => item.type === "compact" && item.status === "running") ?? false;

  const wasWorking = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  const request = requests[0];
  useEffect(() => {
    if (request) setAnnouncement(`${label} is waiting for you: ${requestTitle(request)}`);
    else if (working) setAnnouncement(`${label} is working`);
    else if (wasWorking.current) setAnnouncement(`${label} finished`);
    wasWorking.current = working;
  }, [label, request, working]);

  return <MarkdownWorkspaceContext.Provider value={opening.cwd}><ChatRows.Provider value={rows}>
    <div className="ce-root cora-conversation" data-chat-state={state} data-dragging={dragging || undefined}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={event => {
        setDragging(false);
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        composer.current?.attach([...event.dataTransfer.files]);
        composer.current?.focus();
      }}>
      <div className="ce-body">
        <div ref={scroller} className="ce-scroll" tabIndex={-1} role="region" aria-label={"Conversation with " + label}>
          <div ref={content} className="ce-content">
            {nothing && <div className="ce-empty">
              <RuntimeMark runtime={opening.runtime} size={28} />
              {view.openError ? <h2>{label} could not start</h2>
                : view.opening || state === "starting" ? <><h2>Starting {label}</h2><p>You can already write. Your message goes out as soon as {label} is ready.</p></>
                : <><h2>What should {label} do?</h2><p title={opening.cwd}>In {opening.cwd.split(/[\\/]/).filter(Boolean).pop() ?? opening.cwd}</p></>}
            </div>}
            <Timeline turns={turns} earlier={!!snapshot?.earlier} loadEarlier={() => client.loadEarlier()} scroller={scroller}
              state={state} label={label} stopping={stopping} tail={pending.map(item => <PendingMessage key={item.clientId} item={item} label={label}
                dismiss={() => client.dismiss(item.clientId)} again={() => {
                  client.dismiss(item.clientId);
                  send(item.input);
                }} />)} />
          </div>
        </div>
        {away && <button type="button" className="ce-jump" onClick={jump}><Icon name="down" size={14} />{unseen ? "New messages" : "Jump to latest"}</button>}
      </div>
      <div className="ce-dock">
        {tasks && !requests.length && <TaskDock key={turns[turns.length - 1].key} item={tasks} />}
        {queue.length > 0 && <QueueList queue={queue} held={settled} canSteer={!!snapshot?.capabilities.steer}
          edit={queued => void takeQueued(queued, input => intoComposer(inputDraft(input)))}
          sendNow={queued => void takeQueued(queued, input => send(input, true))}
          remove={queued => void takeQueued(queued, () => {})} />}
        {error && <div className="ce-alert" role="alert"><Icon name="alert" /><p>{error}</p>
          <button type="button" className="ce-ghost" aria-label="Dismiss" onClick={() => setError(null)}><Icon name="close" size={14} /></button></div>}
        {ended && <div className="ce-alert" data-level={state === "closed" ? "info" : undefined} role="alert"><Icon name={state === "closed" ? "info" : "alert"} />
          <p>{state === "closed" ? `${label} is closed. Send a message or reopen it to continue.` : view.openError ?? snapshot?.error ?? `${label} stopped unexpectedly.`}</p>
          <button type="button" className="ce-btn" onClick={() => void open(null, true)}>{state === "closed" ? "Reopen" : nothing ? "Try again" : "Restart"}</button>
        </div>}
        {view.opening && snapshot && <p className="ce-reconnect" role="status"><Spinner />Reconnecting to {label}…</p>}
        <RequestPanel requests={requests} respond={respond} stop={stop} />
        <Composer ref={composer} draftKey={draftKey} cwd={opening.cwd} label={label} snapshot={snapshot} settings={settings}
          working={working} stopping={stopping} compacting={compacting} visible={visible} paneControls={props.paneControls}
          submit={submit} stop={stop} configure={configure} compact={compact} openInTerminal={props.onOpenInTerminal} report={setError} />
      </div>
      {dragging && <div className="ce-drop" aria-hidden="true"><Icon name="attach" size={20} />Drop to attach</div>}
      <p className="spark-sr-only" role="status" aria-live="polite">{announcement}</p>
    </div>
  </ChatRows.Provider></MarkdownWorkspaceContext.Provider>;
}
