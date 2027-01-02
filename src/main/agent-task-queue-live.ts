import { AGENT_SESSION_BRIEF_MAX_CHARS } from "@shared/agent-sessions";
import { subscribeAgentBoardChanged } from "./agent-board-signal";
import { createAgentTaskQueue, type GivenTask } from "./agent-task-queue";
import { chatInPane, chatIsFree, sendToChat } from "./chat-engine/studio-panes";
import { replyToPaneAgent } from "./pane-agent";
import { inboxPanes } from "./session-inbox-live";
import { onTerminalPaneRemoved, terminalAgentActivitySnapshot } from "./terminal-agent-notify";

const queue = createAgentTaskQueue({
  activity: terminalAgentActivitySnapshot,
  pane: async (paneId) => (await inboxPanes([paneId]))[0],
  send: ({ paneId, runtime, conversationId }, text) =>
    replyToPaneAgent({ paneId, runtime, sessionId: conversationId ?? null }, text, AGENT_SESSION_BRIEF_MAX_CHARS),
});
subscribeAgentBoardChanged(queue.changed);
onTerminalPaneRemoved(queue.remove);

/** Gives an open agent a task the user picked it for. */
export async function giveToAgent(paneId: unknown, text: unknown): Promise<GivenTask> {
  if (typeof paneId !== "string" || !paneId) throw new Error("Choose an agent.");
  if (typeof text !== "string" || !text.trim() || text.length > AGENT_SESSION_BRIEF_MAX_CHARS) {
    throw new Error("This is too long to send to an agent.");
  }
  const chat = chatInPane(paneId);
  if (!chat) return queue.give(paneId, text);
  // A chat keeps its own line of messages, apart from what the user types.
  const free = chatIsFree(chat);
  const refused = await sendToChat(chat, text, "user");
  if (refused) throw new Error(refused);
  return free ? "sent" : "queued";
}
