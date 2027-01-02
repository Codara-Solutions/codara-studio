"use strict";

// The chat engine as the renderer sees it, for the benchmark. The real one
// (src/main/chat-engine/) starts a signed-in agent, which the benchmark must
// not run, so this answers the same calls and sends the same events. The
// agent's and the engine's own cost are therefore not measured.

// The engine joins the deltas of one item for this long too.
const DELTA_MS = 50;

const CAPABILITIES = {
  images: false, files: false, steer: false, fork: false, rewind: false, compact: false,
  fastMode: false, modelChange: false, effortChange: false, permissionModes: [], mcpApps: false,
};

function createChatFeed(emit) {
  let chat = null;
  let items = [];
  let state = "idle";
  let seq = 0;
  let nextId = 0;
  let stopped = false;

  const item = ({ role, text, at }) => role === "user"
    ? { id: `item-${++nextId}`, turnId: null, at, type: "user", text, delivery: "accepted" }
    : { id: `item-${++nextId}`, turnId: null, at, type: "assistant", text, streaming: false };
  const snapshot = () => chat && {
    ...chat, state, seq, items, title: null, turnId: null, capabilities: CAPABILITIES, settings: {}, models: [], usage: {},
    requests: [], queue: [], earlier: false,
  };
  function send(event) {
    seq += 1;
    if (chat) emit({ id: chat.id, seq, event });
  }
  function add(message) {
    const added = item(message);
    items = [...items, added];
    send({ type: "item", item: added });
    return added;
  }
  function setState(next) {
    state = next;
    send({ type: "patch", patch: { state } });
  }

  return {
    calls: {
      open({ runtime, cwd, paneId, nativeSessionId }) {
        chat = { id: "bench-chat", runtime, cwd, paneId, nativeSessionId: nativeSessionId ?? "bench-session" };
        return { ok: true, value: snapshot() };
      },
      snapshot: () => snapshot(),
      forPane: (paneId) => (chat?.paneId === paneId ? snapshot() : null),
    },
    replace(messages) {
      items = messages.map(item);
      // A missing number makes the view read the whole chat again.
      seq += 1;
      send({ type: "patch", patch: {} });
    },
    // One turn, delta by delta. Resolves to when the last one was sent.
    async stream(question, chunks, perSecond) {
      stopped = false;
      const startedAt = Date.now();
      add({ role: "user", text: question, at: startedAt });
      setState("working");
      const reply = { ...item({ role: "assistant", text: "", at: startedAt }), streaming: true };
      items = [...items, reply];
      send({ type: "item", item: reply });
      let sent = 0;
      while (sent < chunks.length && !stopped) {
        await new Promise((resolve) => setTimeout(resolve, DELTA_MS));
        const due = Math.min(chunks.length, Math.floor(((Date.now() - startedAt) / 1000) * perSecond));
        if (stopped || due === sent) continue;
        const text = chunks.slice(sent, due).join("");
        sent = due;
        reply.text += text;
        send({ type: "delta", itemId: reply.id, text });
      }
      const sentAt = Date.now();
      items = items.map((entry) => (entry === reply ? { ...reply, streaming: false } : entry));
      send({ type: "item", item: items.at(-1) });
      setState("idle");
      return sentAt;
    },
    stopStream() {
      stopped = true;
    },
  };
}

module.exports = { createChatFeed };
