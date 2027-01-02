import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ChatEngineRuntime, ChatOpenRequest, ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { TerminalAgentMidTurn } from "../terminal-agent-notify";
import { codaraHome } from "../codara-home";
import type { IpcHandle } from "../ipc";
import { logMain } from "../file-log";
import { notePointedAgents } from "../pointed-agents";
import { absolutePath, ChatInputError, parseId, parseIds, parseInput, parseOpenRequest, parseResponse, parseRuntime, parseSendOptions, parseSettings } from "./ipc-input";
import { trustFolder } from "./launch-trust";
import type { OpenChat } from "./engine";
import type { LimitWaits } from "./limit-waits";
import type { ChatRegistry } from "./registry";
import { announceChatStopped } from "./studio-panes";
import type { ChatFileStore } from "./store";

// window.spark.chatEngine in main. The engine loads with the first chat, so a
// Studio without one pays only for this file.

interface Engine { registry: ChatRegistry; store: ChatFileStore; waits: LimitWaits; cutOff(): OpenChat[]; makeRoom(chat: OpenChat): Promise<void> }

let service: Promise<Engine> | null = null;
let open: ChatRegistry | null = null;

const waitsFile = () => join(codaraHome(), "chat-engine", "continue.json");

function engine(): Promise<Engine> {
  return service ??= import("./registry-service").then(({ createChatRegistry }) => {
    const created = createChatRegistry(waitsFile());
    open = created.registry;
    return created;
  });
}

/** For another computer that uses this one's chats (src/main/computers). */
export async function chatRegistry(): Promise<ChatRegistry> {
  return (await engine()).registry;
}

/** For a session an agent starts: opens its chat, or joins the one it has. */
export async function openSessionChat(request: ChatOpenRequest): Promise<ChatResult<ChatSnapshot>> {
  return (await engine()).registry.open(request);
}

/** Compacts a long chat before an agent sends it more. */
export async function makeRoomInChat(chat: OpenChat): Promise<void> {
  await (await engine()).makeRoom(chat);
}

/** Adds a visual to the pane's open chat. False: the pane has none. */
export function showVisual(paneId: string, visual: ChatVisual): boolean {
  return open?.showVisual(paneId, visual) ?? false;
}

export function chatOwnsSession(runtime: string, sessionId: string): boolean {
  return open?.owns(runtime, sessionId) ?? false;
}

/** The session was deleted: so is what Studio kept about it. */
export async function forgetChatSession(runtime: string, sessionId: string): Promise<void> {
  await (await engine()).store.forget(runtime as ChatEngineRuntime, sessionId);
}

/** Chats in a turn, for the prompt before a quit or an update restart. */
export function chatsMidTurn(): TerminalAgentMidTurn[] {
  return open?.working().map(({ paneId, runtime, state }) => ({
    paneId: paneId ?? "", workspaceId: "", workspaceName: "", tabTitle: "", runtime, state,
  })) ?? [];
}

export async function closeAllChats(withinMs: number): Promise<void> {
  if (service) {
    const { waits, cutOff } = await service;
    await waits.close(cutOff()).catch(() => logMain("chat-engine", "the chats that were working could not be saved"));
  }
  const left = await open?.closeAll(withinMs);
  if (left) logMain("chat-engine", `${left} chat(s) had not confirmed their exit when Studio quit`);
}

export function registerChatEngineIpc(handle: IpcHandle): void {
  // Every call resolves: a refusal is text for the user, anything else is not.
  const call = <T>(channel: string, run: (registry: ChatRegistry, args: unknown[]) => Promise<ChatResult<T>>): void => {
    handle(`chatEngine:${channel}`, async (_event, ...args: unknown[]): Promise<ChatResult<T>> => {
      try {
        return await run((await engine()).registry, args);
      } catch (error) {
        if (error instanceof ChatInputError) return { ok: false, error: error.message };
        logMain("chat-engine", `${channel} failed (${error instanceof Error ? error.name : "unknown"})`);
        return { ok: false, error: "Chat could not do that. Try again." };
      }
    });
  };

  call("open", async (registry, [request]) => registry.open(parseOpenRequest(request)));
  call("trustFolder", async (_registry, [cwd]) => {
    await trustFolder(absolutePath(cwd, "folder"));
    return { ok: true, value: undefined };
  });
  handle("chatEngine:snapshot", async (_event, id: unknown) => open?.snapshot(parseId(id)) ?? null);
  handle("chatEngine:forPane", async (_event, paneId: unknown) => open?.forPane(parseId(paneId, "pane")) ?? null);
  call("earlier", async (registry, [id, itemId]) => registry.earlier(parseId(id), parseId(itemId, "message")));
  call("send", async (registry, [id, input, options]) => {
    const [chatId, message] = [parseId(id), parseInput(input)];
    notePointedAgents(registry.peek(chatId)?.paneId, message.text);
    return registry.send(chatId, message, parseSendOptions(options));
  });
  call("dismiss", async (registry, [id, itemId]) => registry.dismiss(parseId(id), parseId(itemId, "message")));
  call("unqueue", async (registry, [id, queuedId]) => registry.unqueue(parseId(id), parseId(queuedId, "message")));
  call("editQueued", async (registry, [id, queuedId, input]) =>
    registry.editQueued(parseId(id), parseId(queuedId, "message"), parseInput(input, true)));
  call("reorderQueue", async (registry, [id, queuedIds]) => registry.reorderQueue(parseId(id), parseIds(queuedIds)));
  call("stopBackground", async (registry, [id, itemIds]) =>
    registry.stopBackground(parseId(id), itemIds === undefined || itemIds === null ? undefined : parseIds(itemIds)));
  call("stop", async (registry, [id]) => {
    const chatId = parseId(id);
    announceChatStopped(registry.peek(chatId));
    return registry.stop(chatId);
  });
  call("continueAtReset", async (registry, [id, itemId]) => {
    const [chat, item] = [registry.peek(parseId(id)), parseId(itemId, "message")];
    if (!chat) return { ok: false, error: "This chat cannot continue by itself." };
    return (await engine()).waits.ask(chat, item);
  });
  handle("chatEngine:cancelContinue", async (_event, paneId: unknown) => {
    const pane = parseId(paneId, "pane");
    // A Studio without chats has nothing to cancel, and loads nothing for it.
    if (service) (await service).waits.cancel(pane);
    return { ok: true, value: undefined };
  });
  call("respond", async (registry, [id, requestId, response]) =>
    registry.respond(parseId(id), parseId(requestId, "question"), parseResponse(response)));
  call("configure", async (registry, [id, settings]) => registry.configure(parseId(id), parseSettings(settings)));
  call("compact", async (registry, [id]) => registry.compact(parseId(id)));
  call("rewind", async (registry, [id, itemId]) => registry.rewind(parseId(id), parseId(itemId, "message")));
  call("fork", async (registry, [id, itemId]) =>
    registry.fork(parseId(id), itemId === undefined || itemId === null ? undefined : parseId(itemId, "message")));
  handle("chatEngine:continueTargets", async () => (await import("./agent-choice")).agentsToContinueWith());
  call("continueWith", async (registry, [id, runtime, settings]) => {
    const result = await registry.continueWith(parseId(id), parseRuntime(runtime), settings === undefined || settings === null ? undefined : parseSettings(settings));
    // The limit was the other agent's: nothing is left to wait for.
    const { waits } = await engine();
    if (result.ok) waits.cancel(result.value.paneId);
    // Its time may have come while the other agent was starting.
    else waits.check();
    return result;
  });
  call("close", async (registry, [id, options]) =>
    registry.close(parseId(id), { force: (options as { force?: unknown } | null | undefined)?.force === true }));

  // A chat that waits for its limit goes on without anybody opening it first.
  if (existsSync(waitsFile())) void engine().catch(() => logMain("chat-engine", "waiting chats could not be read"));

  // The store announces every visual it saves, also from agents in terminals.
  void import("./engine-modules").then(({ loadVisualModules }) => loadVisualModules())
    .then(({ store }) => store.provideShowVisual(showVisual))
    .catch(() => logMain("chat-engine", "visuals cannot reach Chat"));
}
