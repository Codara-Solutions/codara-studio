import { studioTypedMessage } from "@shared/studio-message";
import { isAgentInboxNotice, type ChatChild } from "@shared/agent-sessions";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type {
  ChatEngineApi, ChatEngineRuntime, ChatInput, ChatItem, ChatOpenRequest, ChatRequest, ChatQueued, ChatResult, ChatSettings, ChatSnapshot,
} from "@shared/chat-engine";
import { limitStop } from "@shared/chat-limit";
import { withoutImageMarks } from "@shared/image-marks";
import { plainMentions } from "@shared/tab-links";
import { isRemotePath } from "@shared/remote";
import { MarkdownWorkspaceContext } from "../chat/Markdown";
import { DocumentFindContext } from "../find/useFindSession";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { openSubagent } from "../../lib/subagentPanels";
import type { PaneAgentChild } from "@shared/pane-agent";
import { openAgentRow, publishPaneAgents, sameChildren } from "../Terminal/paneAgentsStore";
import SubagentMenu from "../Terminal/SubagentMenu";
import { ChatClient, chatEngineApi, keptChat, type ChatView } from "./chatClient";
import { ChatRows, type ChatActions } from "./chatContext";
import { ChatFind } from "./ChatFind";
import { askedToContinue, continueText } from "./continueAgents";
import { skillName } from "./commandMenu";
import { Composer, type ComposerHandle } from "./Composer";
import {
  draftInput, editedInput, EMPTY_DRAFT, inputDraft, isEmptyDraft, mergeDraft, readDraft, recalledDraft, seedDraft, sentInput, writeDraft, type ComposerDraft,
} from "./composerDraft";
import { collapseMentions } from "./draftMentions";
import { chosenAgent, rememberAgent, rememberChosenSettings } from "./agentMemory";
import { takeFirstMessage } from "./firstMessage";
import { Icon, Spinner } from "./icons";
import { secretFieldHeld } from "../../lib/secretHold";
import { asSecret, useSecretSlot } from "../chat-visuals/SecretPrompt";
import { publishChat } from "./openChats";
import { QuoteButton } from "./QuoteButton";
import { inTimeline, RequestPanel, requestTitle } from "./Requests";
import { atTime, MarkedWords, PendingMessage, QueuedImages, TaskList, Time, type TodoItem } from "./rows";
import { chatAgentRows, createSessionRows, useChatChildren } from "./sessions";
import { Timeline, type TimelineHandle } from "./Timeline";
import { createTimeline, type Turn, type UserItem } from "./turns";
import { useReveal } from "./useReveal";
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
  /** Without it, the chat has no terminal to move to. */
  onOpenInTerminal?(): void;
  /** Opens a forked session. Without it, chats offer no fork. */
  onForked?(nativeSessionId: string): void;
  /** Puts another agent in this pane once it runs. Without it, the chat keeps its agent. */
  onContinueWith?(runtime: ChatEngineRuntime, settings?: ChatSettings): Promise<ChatResult<unknown>>;
  draftKey: string;
  /** A subagent at rest: shown as it was. The next message starts its process. */
  saved?: ChatSnapshot;
  /** A subagent that works now, also when somebody else set it to work. */
  live?: boolean;
  /** Used only when draftKey has no draft yet. */
  initialDraft?: string;
  /** The chat runs on another computer and is reached through this. Paths and files here mean nothing there. */
  remote?: ChatEngineApi;
  /** Approvals cannot be allowed from here: why, in words for the user. */
  declineOnly?: string;
  /** A message that may have arrived is back in the draft, because this view went. */
  onUnsure?(): void;
}

// The queue at the end of the timeline and the banners above the composer
// follow T3 Code (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.:
// QueuedRunsControl, ComposerBanner and TimelineOverlays).

const STOP_AGAIN_MS = 10_000;

function QueueList({ queue, held, canSteer, edit, sendNow, remove, reorder }: {
  queue: ChatQueued[];
  held: boolean;
  canSteer: boolean;
  edit(id: string): void;
  sendNow(id: string): void;
  remove(id: string): void;
  reorder(ids: string[]): Promise<boolean>;
}) {
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setBusy(null), [queue]);
  const shown = all || queue.length <= 3 ? queue : queue.slice(0, 2);
  const run = (id: string, action: (id: string) => void) => {
    setBusy(id);
    action(id);
  };
  const move = (index: number, by: number) => {
    const ids = queue.map(item => item.id);
    const [id] = ids.splice(index, 1);
    ids.splice(index + by, 0, id);
    setBusy(id);
    // Below the fold the message would vanish from under the pointer.
    if (index + by >= shown.length) setAll(true);
    void reorder(ids).then(moved => { if (!moved) setBusy(null); });
  };
  return <div className="ce-queue" role="group" aria-label="Queued messages" data-held={held || undefined}>
    {held && <p className="ce-queue-note" role="status"><Icon name="alert" size={14} />
      On hold. {queue.length === 1 ? "It goes" : "They go"} out after your next message is done.
    </p>}
    {shown.map((item, index) => {
      const name = plainMentions(item.text).trim().slice(0, 60) || "message";
      return <div key={item.id} className="ce-queued" role="article" aria-label={`Queued message ${index + 1} of ${queue.length}, not sent`}>
        <div>{item.text && <span><MarkedWords text={item.text} images={item.images} /></span>}<QueuedImages item={item} /></div>
        <p>
          <span className="ce-queued-time"><Time at={item.at} /></span>
          {queue.length > 1 && <span className="ce-queued-move">
            {index > 0 && <button type="button" className="ce-ghost" disabled={!!busy} aria-label={"Move up: " + name} title="Move up" onClick={() => move(index, -1)}><Icon name="down" size={14} className="is-up" /></button>}
            {index < queue.length - 1 && <button type="button" className="ce-ghost" disabled={!!busy} aria-label={"Move down: " + name} title="Move down" onClick={() => move(index, 1)}><Icon name="down" size={14} /></button>}
          </span>}
          {(canSteer || held && queue.length === 1) && <button type="button" className="ce-ghost has-text" disabled={!!busy} aria-label={"Send now: " + name}
            title={held ? "Send now" : "Send into the running turn"} onClick={() => run(item.id, sendNow)}><Icon name="send" size={14} />Send now</button>}
          <button type="button" className="ce-ghost" disabled={!!busy} aria-label={"Edit: " + name} title="Edit in the composer" onClick={() => run(item.id, edit)}><Icon name="edit" size={14} /></button>
          <button type="button" className="ce-ghost" disabled={!!busy} aria-label={"Remove: " + name} title="Remove from queue" onClick={() => run(item.id, remove)}><Icon name="close" size={14} /></button>
        </p>
      </div>;
    })}
    {queue.length > 3 && <button type="button" className="ce-inline is-quiet" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? "Show fewer" : `Show all ${queue.length} queued`}<Icon name="down" size={14} className={all ? "ce-flip is-open" : "ce-flip"} />
    </button>}
  </div>;
}

function TaskDock({ item }: { item: TodoItem }) {
  const [open, setOpen] = useState(false);
  const done = item.steps.filter(step => step.status === "done").length;
  const now = item.steps.find(step => step.status === "running") ?? item.steps.find(step => step.status === "pending");
  return <div className="ce-task-dock ce-banner">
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

const NOBODY: ReadonlySet<string> = new Set();

/** The subagents behind the open requests: the row that asks sits below them. */
function askingAgents(items: ChatItem[], requests: ChatRequest[]): ReadonlySet<string> {
  const from = requests.flatMap(request => request.itemId ?? []);
  if (!from.length) return NOBODY;
  const byId = new Map(items.map(item => [item.id, item]));
  const found = new Set<string>();
  for (const id of from) {
    const own = byId.get(id);
    // Antigravity and Codex can name the subagent itself as the one that asks.
    if (own?.type === "tool" && own.kind === "subagent") found.add(id);
    for (let up = own?.parentId; up && !found.has(up); up = byId.get(up)?.parentId) found.add(up);
  }
  return found.size ? found : NOBODY;
}

export default function EngineChat(props: EngineChatProps) {
  const { chatId, opening, visible, active, draftKey, onForked } = props;
  const [engine] = useState(() => props.remote ?? chatEngineApi());
  const label = LABEL[opening.runtime];
  const latest = useRef(props);
  latest.current = props;
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [client] = useState(() => {
    seedDraft(draftKey, props.initialDraft ?? "");
    // The key is fixed for this client: a message returned after a switch
    // still lands in the draft it came from.
    const made = new ChatClient(engine, {
      key: draftKey,
      onReturned(_, input, reason) {
        writeDraft(draftKey, mergeDraft(inputDraft(input), readDraft(draftKey)));
        if (reason) setError(reason);
      },
      onError: setError,
      ...(props.onUnsure ? { onUnsure(input: ChatInput) {
        writeDraft(draftKey, mergeDraft(inputDraft(input), readDraft(draftKey)));
        latest.current.onUnsure?.();
      } } : {}),
    });
    const last = props.saved ? null : keptChat(draftKey, opening);
    if (last) made.show(last);
    return made;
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
    const { saved } = latest.current;
    if (saved && !client.getView().snapshot) return client.show(saved);
    // onOpened hands our own id back through the prop.
    if (!chatId || client.getView().snapshot?.id !== chatId) void open(chatId);
  }, [client, chatId, open]);
  useEffect(() => () => client.stop(), [client]);
  const { live } = props;
  useEffect(() => {
    const now = client.getView();
    if (live && !now.opening && now.snapshot?.state === "closed") void open(null);
  }, [client, live, open]);

  const state = snapshot?.state ?? (view.openError ? "failed" : "starting");
  const working = state === "working" || state === "waiting";
  const ended = !view.opening && (state === "failed" || state === "closed");
  useEffect(() => { if (!working) setStopping(false); }, [working]);
  // An agent that ignores the first Stop can be told again.
  useEffect(() => {
    if (!stopping) return;
    const timer = setTimeout(() => setStopping(false), STOP_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [stopping]);

  useEffect(() => { if (snapshot && snapshot.state !== "closed" && !latest.current.remote && !isRemotePath(snapshot.cwd)) rememberAgent(snapshot); },
    [snapshot?.models, snapshot?.capabilities, snapshot?.commands]);

  const { paneId } = opening;
  const sessionId = snapshot?.nativeSessionId ?? null;
  const parent = useMemo(() => paneId ? { paneId, runtime: opening.runtime, sessionId } : null, [paneId, opening.runtime, sessionId]);
  const { children, refresh } = useChatChildren(parent, visible, working);
  const [join] = useState(createSessionRows);
  const items = useMemo(() => join(snapshot?.items ?? [], children), [join, snapshot?.items, children]);
  const [derive] = useState(createTimeline);
  const turns = useMemo(() => derive({
    items, active: working && !!snapshot?.turnId, turns: snapshot?.turns,
  }), [derive, items, snapshot?.turnId, snapshot?.turns, working]);
  const secrets = useMemo(() => (snapshot?.items ?? []).flatMap(item => item.type === "visual" ? asSecret(item.visual) ?? [] : []), [snapshot?.items]);
  const secretSlot = useSecretSlot(secrets);
  const { away, unseen, jump, unpin } = useStickToBottom(scroller, content, visible, snapshot?.items);
  const [finding, setFinding] = useState(false);
  const findingNow = useRef(finding);
  findingNow.current = finding;
  // Find counts what is loaded, so nothing goes while it is open.
  useEffect(() => client.follow(!away && !finding), [client, away, finding]);
  const timeline = useRef<TimelineHandle>(null);
  const findKeys = useRef<((event: KeyboardEvent<HTMLElement>) => void) | null>(null);
  const findScope = useMemo(() => ({ active: visible, focused: active }), [visible, active]);
  const itemsNow = useCallback(() => client.getView().snapshot?.items ?? [], [client]);
  useReveal(content, paneId, visible, itemsNow);

  useEffect(() => {
    if (!visible || !active || secretFieldHeld()) return;
    const focused = document.activeElement;
    // Another pane's field may hold a half-typed line.
    if (!focused || focused === document.body || !focused.matches("input, textarea, [contenteditable=true]")) composer.current?.focus();
  }, [visible, active]);

  const send = useCallback((input: ChatInput, steer = false, answer?: (error: string | null) => void, atOnce = false) => {
    if (answer) void client.answer(input).then(answer);
    else client.send(input, steer, atOnce);
    jump();
    client.follow(!findingNow.current);
    const now = client.getView();
    if (!now.opening && (now.openError || now.snapshot?.state === "failed" || now.snapshot?.state === "closed")) void open(null, true);
  }, [client, jump, open]);

  // Nobody should have to guess that a held message went nowhere.
  useEffect(() => {
    if (ended && pending.some(item => item.status === "held")) client.returnHeld(view.needsTrust ? "" : view.openError ?? snapshot?.error ?? `${label} could not start.`);
  }, [client, ended, label, pending, snapshot?.error, view.needsTrust, view.openError]);

  const trust = useCallback(async () => {
    const problem = await client.trust(latest.current.opening.cwd);
    if (problem) setError(problem);
    else await open(null, true);
  }, [client, open]);

  const submit = useCallback((draft: ComposerDraft, steer: boolean) => {
    const cwd = latest.current.opening.cwd;
    draftInput(draft, cwd, client.getView().snapshot?.capabilities.files ?? false).then(input => send(input, steer), () => {
      writeDraft(draftKey, mergeDraft(draft, readDraft(draftKey)));
      setError("An attached picture could not be read. Attach it again.");
    });
  }, [client, draftKey, send]);

  useEffect(() => {
    const first = takeFirstMessage(draftKey);
    if (!first) return;
    // The agent has not said yet what it takes. All of them take files.
    void draftInput(first, latest.current.opening.cwd, true).then(input => send(input), () => {
      writeDraft(draftKey, mergeDraft(first, readDraft(draftKey)));
      setError("An attached picture could not be read. Attach it again.");
    });
  }, [draftKey, send]);

  const intoComposer = useCallback((draft: ComposerDraft) => {
    writeDraft(draftKey, mergeDraft(draft, readDraft(draftKey)));
    composer.current?.focus();
  }, [draftKey]);

  const stop = useCallback(() => {
    setStopping(true);
    void client.run((api, id) => api.stop(id)).then(async result => {
      if (!result) return setStopping(false);
      const input = await client.takeBackStopped();
      if (input) intoComposer(inputDraft(input));
    });
  }, [client, intoComposer]);
  const compact = useCallback(() => { void client.run((api, id) => api.compact(id)); }, [client]);
  const configure = useCallback((next: Parameters<ChatClient["configure"]>[0]) => {
    setError(null);
    if (!latest.current.remote) rememberChosenSettings(latest.current.opening.runtime, next);
    void client.configure(next);
  }, [client]);

  const [next, setNext] = useState<{ runtime: ChatEngineRuntime; untrusted?: string } | null>(null);
  const continueWith = useCallback(async (runtime: ChatEngineRuntime, trusted = false) => {
    setError(null);
    setNext({ runtime });
    const problem = trusted ? await client.trust(latest.current.opening.cwd) : null;
    const result = problem ? { ok: false as const, error: problem }
      : await latest.current.onContinueWith!(runtime, chosenAgent().settings[runtime]).catch((reason: Error) => ({ ok: false as const, error: reason.message }));
    if (!result.ok) {
      if ("needsTrust" in result && result.needsTrust) return setNext({ runtime, untrusted: result.error });
      setNext(null);
      return setError(result.error);
    }
    // The other agent has no such skill to pick, but it can read which one was meant.
    const { skill, ...draft } = readDraft(draftKey);
    if (skill) writeDraft(draftKey, mergeDraft({ ...EMPTY_DRAFT, text: `Use the ${skillName(skill.name)} skill.` }, draft));
  }, [client, draftKey]);

  const quote = useCallback((text: string) => {
    const now = readDraft(draftKey);
    writeDraft(draftKey, { ...now, text: (now.text.trim() ? now.text.trimEnd() + "\n\n" : "") + text + "\n\n" });
    composer.current?.focusEnd();
  }, [draftKey]);

  const openChild = useCallback(({ id, place }: ChatChild) => {
    if (place) getAgentBoardSources().navigate?.({ type: "terminal", ...place });
    else if (parent) openSubagent(parent, id);
  }, [parent]);

  const actions = useMemo<ChatActions>(() => ({
    draft: text => {
      const now = readDraft(draftKey);
      writeDraft(draftKey, { ...now, text: now.text.trim() ? now.text.replace(/\s+$/, "") + "\n\n" + text : text });
      composer.current?.focus();
    },
    // A card locks after one answer, so it must learn when the answer went nowhere.
    reply: text => new Promise(resolve => send({ text }, false, resolve)),
    resend: item => {
      const known = client.inputOf(item.clientId);
      Promise.resolve().then(() => known ?? sentInput(item)).then(async input => {
        // Sent again it is settled, and must not come back with the next reopen.
        const chat = client.getView().snapshot?.id;
        if (item.delivery === "uncertain" && chat) await engine.dismiss(chat, item.id).catch(() => null);
        send(input);
      }, reason => setError((reason as Error).message));
    },
    dismiss: item => { void client.run((api, id) => api.dismiss(id, item.id)); },
    retry: item => {
      const items = client.getView().snapshot?.items ?? [];
      for (let index = items.findIndex(entry => entry.id === item.id); index >= 0; index--) {
        const entry = items[index];
        if (entry.type === "user" && !entry.parentId) return actions.resend(entry);
      }
      setError("There is no message to send again.");
    },
    continueAtReset: async item => { await client.run((api, id) => api.continueAtReset(id, item.id)); },
    edit: (item, text) => client.before(async () => {
      const known = client.inputOf(item.clientId);
      const unread = item.delivery === "failed";
      const takesFiles = client.getView().snapshot?.capabilities.files ?? false;
      const result = unread ? await client.run((api, id) => api.dismiss(id, item.id)) : await client.run((api, id) => api.rewind(id, item.id));
      if (!result) return false;
      try {
        send(await editedInput(item, text, known ?? result.value, latest.current.opening.cwd, takesFiles), false, undefined, true);
      } catch (reason) {
        // Its pictures are gone, and the message with them: the words must not be lost too.
        intoComposer(inputDraft({ text: withoutImageMarks(text, item.images?.length ?? 0) }));
        setError((reason as Error).message);
      }
      return true;
    }),
    keep: text => intoComposer(inputDraft({ text })),
    fork: itemId => {
      void client.run((api, id) => api.fork(id, itemId)).then(result => { if (result) latest.current.onForked?.(result.value.nativeSessionId); });
    },
    stopAgents: async agents => {
      const own = agents.filter(item => !item.session);
      const refusals = await Promise.all(agents.flatMap(({ session }) =>
        session && parent ? [window.spark.chatStudio.stopChild(parent, session.id).catch(() => "Studio could not stop this agent. Check its tab.")] : []));
      if (own.length) await client.run((api, id) => api.stopBackground(id, own.map(item => item.id)));
      const refusal = refusals.find(Boolean);
      if (refusal) setError(refusal);
      refresh();
    },
    continueAgents: async agents => {
      const own = agents.filter(item => !item.session);
      if (own.length) send({ text: continueText(own.map(item => item.title)) });
      const refusals = await Promise.all(agents.flatMap(({ session }) =>
        session && parent ? [window.spark.chatStudio.continueChild(parent, session.id).catch(() => "Studio could not continue this agent. Open it and send it a message.")] : []));
      const refusal = refusals.find(Boolean);
      if (refusal) setError(refusal);
      refresh();
    },
    openSession: item => {
      if (item.session) openChild(item.session);
      else if (parent) openSubagent(parent, item.id, { native: true });
    },
  }), [client, draftKey, intoComposer, openChild, parent, refresh, send]);

  const id = snapshot?.id ?? "";
  const canRewind = !!snapshot?.capabilities.rewind;
  const canFork = !!snapshot?.capabilities.fork && !!onForked;
  const canStopBackground = !!snapshot?.capabilities.stopBackground;
  const settled = state === "idle";
  const continuesAt = snapshot?.continuesAt ?? null;
  const continuable = snapshot && settled && !continuesAt && paneId ? limitStop(snapshot.items)?.id ?? null : null;
  const asking = useMemo(() => askingAgents(snapshot?.items ?? [], snapshot?.requests ?? []), [snapshot?.items, snapshot?.requests]);
  const askedIds = useMemo(() => askedToContinue(snapshot?.items ?? [], [
    ...(snapshot?.queue ?? []).map(item => item.text), ...pending.map(item => item.input.text),
  ]).join("\n"), [snapshot?.items, snapshot?.queue, pending]);
  const asked = useMemo(() => new Set(askedIds.split("\n")), [askedIds]);
  const rows = useMemo(() => ({
    chatId: id, runtime: opening.runtime, label, cwd: opening.cwd, canRewind, canFork, settled, continuable, canStopBackground, asking, asked, actions,
  }), [id, opening.runtime, label, opening.cwd, canRewind, canFork, settled, continuable, canStopBackground, asking, asked, actions]);

  const earlier = !!snapshot?.earlier;
  const ready = !!snapshot && state !== "starting";
  useEffect(() => { if (paneId) publishChat(paneId, { items, earlier, ready, rows }); }, [paneId, items, earlier, ready, rows]);
  useEffect(() => () => { if (paneId) publishChat(paneId, null); }, [paneId]);

  const listed = useMemo(() => chatAgentRows(snapshot?.items ?? [], children, { runtime: opening.runtime, asking, canStopBackground }),
    [snapshot?.items, children, opening.runtime, asking, canStopBackground]);
  const kept = useRef(listed);
  // Most changes of a chat are text: the list and Catch-up then keep their rows.
  const agentRows = kept.current = sameChildren(kept.current, listed) ? kept.current : listed;
  useEffect(() => { if (parent) publishPaneAgents(parent, agentRows); }, [parent, agentRows]);
  useEffect(() => () => { if (parent) publishPaneAgents(parent, []); }, [parent]);
  const stopRow = async ({ id: row }: PaneAgentChild) => {
    const own = snapshot?.items.find(entry => "native-" + entry.id === row);
    if (own?.type === "tool") await actions.stopAgents([own]);
    else if (parent) return window.spark.chatStudio.stopChild(parent, row).finally(refresh);
  };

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

  const canChange = !!props.onContinueWith;
  const blocked = next ? `${AGENT_CLI_LABELS[next.runtime]} is starting.`
    : view.opening || state === "starting" ? `${label} is still starting.`
    : state === "waiting" ? `${label} is waiting for your answer.`
    : working ? `${label} is working. Wait until it is done, or stop it.`
    : state === "closed" || state === "closing" ? "Reopen this chat first."
    : queue.length ? "Messages are still queued. Send or remove them first."
    : pending.length ? "Your last message is not confirmed yet." : null;
  const agentChange = useMemo(() => canChange ? {
    load: async () => (await chatEngineApi().continueTargets()).filter(agent => agent !== opening.runtime),
    blocked, run: (agent: ChatEngineRuntime) => void continueWith(agent),
  } : undefined, [canChange, blocked, continueWith, opening.runtime]);

  const request = requests[0];
  const denial = request?.type === "approval" ? request.options.find(option => option.role === "deny") : undefined;
  // Text already half written when the approval arrives stays a message.
  const [answersHere, setAnswersHere] = useState<string | null>(null);
  const requestId = request?.id;
  useEffect(() => { setAnswersHere(requestId && isEmptyDraft(readDraft(draftKey)) ? requestId : null); }, [requestId, draftKey]);
  const decline = denial && answersHere === requestId ? (text: string) => {
    void respond(request.id, { type: "approval", optionId: denial.id, message: text }).then(ok => {
      if (!ok) writeDraft(draftKey, mergeDraft({ ...EMPTY_DRAFT, text }, readDraft(draftKey)));
    });
  } : undefined;
  const recalled = (item: UserItem) => {
    let images = client.inputOf(item.clientId)?.images;
    try {
      images ??= sentInput(item).images;
    } catch {
      // The words come back without it.
    }
    return recalledDraft(item.text, item.images?.length ?? 0, images);
  };
  const history = () => (client.getView().snapshot?.items ?? []).flatMap(item =>
    item.type === "user" && !item.parentId && item.text.trim() && !isAgentInboxNotice(item.text) && !studioTypedMessage(item.text)
      ? [{ id: item.id, text: collapseMentions(item.text).text, recall: () => recalled(item) }] : []);
  const waitsBelow = requests.some(inTimeline) ? "Needs your approval" : unseen ? "New messages" : null;
  const panel = <RequestPanel requests={requests} respond={respond} stop={stop} declineOnly={props.declineOnly} />;

  const wasWorking = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  const needing = children?.find(child => child.status === "needs_you")?.title;
  useEffect(() => { if (needing) setAnnouncement(`${needing} needs you`); }, [needing]);
  useEffect(() => {
    if (request) setAnnouncement(`${label} is waiting for you: ${requestTitle(request)}`);
    else if (working) setAnnouncement(`${label} is working`);
    else if (wasWorking.current) setAnnouncement(`${label} finished`);
    wasWorking.current = working;
  }, [label, request, working]);

  return <MarkdownWorkspaceContext.Provider value={props.remote ? null : opening.cwd}><ChatRows.Provider value={rows}>
    <div ref={root} className="ce-root cora-conversation" data-chat-state={state} data-dragging={dragging || undefined}
      onKeyDown={event => findKeys.current?.(event)}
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
              {view.needsTrust ? <><h2>Do you trust this folder?</h2><p title={opening.cwd}><strong>{opening.cwd}</strong></p><p>{view.openError}</p></>
                : view.openError ? <><h2>{label} could not start</h2><p>{view.openError}</p></>
                : view.opening || state === "starting" ? <><h2>Starting {label}</h2><p>You can already write. Your message goes out as soon as {label} is ready.</p></>
                : <h2 title={opening.cwd}>What should we work on in {opening.cwd.split(/[\\/]/).filter(Boolean).pop() ?? opening.cwd}?</h2>}
            </div>}
            <Timeline handle={timeline} turns={turns} earlier={!!snapshot?.earlier} loadEarlier={() => client.loadEarlier()} scroller={scroller}
              state={state} stopping={stopping} stop={stop} tail={<>{pending.map(item => <PendingMessage key={item.clientId} item={item} label={label}
                dismiss={() => client.dismiss(item.clientId)} again={() => {
                  client.dismiss(item.clientId);
                  send(item.input);
                }} />)}
                {request && inTimeline(request) && panel}
                {queue.length > 0 && <QueueList queue={queue} held={!!snapshot?.queueHeld} canSteer={!!snapshot?.capabilities.steer}
                  edit={queued => void takeQueued(queued, input => intoComposer(inputDraft(input)))}
                  sendNow={queued => void takeQueued(queued, input => send(input, true))}
                  remove={queued => void takeQueued(queued, () => {})}
                  reorder={async ids => !!await client.run((api, chat) => api.reorderQueue(chat, ids))} />}
              </>} />
            {visible && <QuoteButton content={content} scroller={scroller} onQuote={quote} />}
          </div>
        </div>
        <DocumentFindContext.Provider value={findScope}>
          <ChatFind client={client} root={root} scroller={scroller} content={content} timeline={timeline} unpin={unpin} keys={findKeys} onOpenChange={setFinding} />
        </DocumentFindContext.Provider>
        {away && <button type="button" className="ce-jump" onClick={jump}><Icon name="down" size={14} />Scroll to end{waitsBelow && <span> · {waitsBelow}</span>}</button>}
      </div>
      <div className="ce-dock">
        {tasks && !requests.length && <TaskDock key={turns[turns.length - 1].key} item={tasks} />}
        {error && <div className="ce-alert ce-banner" role="alert"><Icon name="alert" /><p>{error}</p>
          <button type="button" className="ce-ghost" aria-label="Dismiss" onClick={() => setError(null)}><Icon name="close" size={14} /></button></div>}
        {continuesAt && (paneId || props.remote) && <div className="ce-alert ce-banner" data-level="info" role="status"><Icon name="waiting" />
          <p>{`${label} continues ${continuesAt > Date.now() ? atTime(continuesAt) : "soon"}.`.replace(/\.\.$/, ".")}</p>
          {paneId && <button type="button" className="ce-btn" onClick={() => void client.run(api => api.cancelContinue(paneId))}>Cancel</button>}
        </div>}
        {next && !next.untrusted && <p className="ce-reconnect ce-banner" role="status"><Spinner />Starting {AGENT_CLI_LABELS[next.runtime]}…</p>}
        {next?.untrusted && <div className="ce-alert ce-banner" data-level="info" role="alert"><Icon name="info" />
          <p>{next.untrusted}</p>
          <button type="button" className="ce-btn" onClick={() => setNext(null)}>Cancel</button>
          <button type="button" className="ce-btn is-primary" onClick={() => void continueWith(next.runtime, true)}>Trust and start</button>
        </div>}
        {ended && view.needsTrust && <div className="ce-alert ce-banner" data-level="info" role="alert"><Icon name="info" />
          <p>{nothing ? `${label} starts once you trust this folder. Chat remembers your answer.` : view.openError}</p>
          {props.onOpenInTerminal && <button type="button" className="ce-btn" onClick={props.onOpenInTerminal}>Open in Terminal</button>}
          <button type="button" className="ce-btn is-primary" onClick={() => void trust()}>Trust and start</button>
        </div>}
        {ended && !view.needsTrust && <div className="ce-alert ce-banner" data-level={state === "closed" ? "info" : undefined} role="alert"><Icon name={state === "closed" ? "info" : "alert"} />
          <p>{state === "closed" ? props.saved ? "Not running. Send a message to continue." : `${label} is closed. Send a message or reopen it to continue.` : view.openError ?? snapshot?.error ?? `${label} stopped unexpectedly.`}</p>
          {state === "failed" && props.onOpenInTerminal && <button type="button" className="ce-btn" onClick={props.onOpenInTerminal}>Open in Terminal</button>}
          {!(props.saved && state === "closed") && <button type="button" className="ce-btn" onClick={() => void open(null, true)}>{state === "closed" ? "Reopen" : nothing ? "Try again" : "Restart"}</button>}
        </div>}
        {(view.opening || state === "starting") && !nothing && <p className="ce-reconnect ce-banner" role="status"><Spinner />Reconnecting to {label}…</p>}
        {request && !inTimeline(request) && panel}
        <Composer ref={composer} draftKey={draftKey} cwd={opening.cwd} label={label} runtime={opening.runtime} history={history} decline={decline} snapshot={snapshot} settings={settings}
          working={working} stopping={stopping} compacting={compacting} visible={visible} paneControls={props.paneControls}
          secretSlot={secretSlot} submit={submit} stop={stop} configure={configure} compact={compact} openInTerminal={props.onOpenInTerminal} report={setError} remote={!!props.remote}
          agentChange={agentChange} hold={next && !next.untrusted ? `Wait until ${AGENT_CLI_LABELS[next.runtime]} has started, then send.` : null}
          subagents={parent && <SubagentMenu rows={agentRows} className="ce-strip-btn" icon={<Icon name="subagent" size={14} />}
            open={row => openAgentRow(parent, row)} stop={stopRow} />} />
      </div>
      {dragging && <div className="ce-drop" aria-hidden="true"><Icon name="attach" />Drop files to attach</div>}
      <p className="spark-sr-only" role="status" aria-live="polite">{announcement}</p>
    </div>
  </ChatRows.Provider></MarkdownWorkspaceContext.Provider>;
}
