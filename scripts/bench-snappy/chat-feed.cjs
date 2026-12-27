"use strict";

// The transcript Studio's Chat reads during the benchmark. Studio's real
// reader (src/main/pane-chat.ts) verifies a live, signed-in CLI, which the
// benchmark must not run, so this answers "paneChat:read" with the same paging
// and reuse rules. The transcript reader's own cost is therefore not measured.

const PAGE_MESSAGES = 24;

function createChatFeed() {
  let messages = [];
  let revision = 1;
  let state = "idle";
  let turnStartedAt;
  let stopped = false;
  const sent = new Map();

  function read(target) {
    const status = { identity: "bench", refusal: null, activity: null, state, turnStartedAt, revision, messages: [] };
    const paging = target.before !== undefined;
    if (paging ? target.revision !== revision : target.revision === revision) return status;
    const end = paging ? target.before : messages.length;
    let start = Math.max(0, end - PAGE_MESSAGES);
    while (start && messages[start].role !== "user") start -= 1;
    const page = messages.slice(start, end);
    const turns = page.flatMap((message, index) => (message.role === "user" ? [{ index, steps: [] }] : []));
    const reply = { ...status, messages: page, turns, earlier: start || undefined };
    if (paging) return reply;
    const prior = target.incremental ? sent.get(target.revision) : undefined;
    sent.set(revision, { start, end });
    if (!prior || start < prior.start || start >= prior.end) return reply;
    const count = prior.end - start;
    return { ...reply, reuse: { start: start - prior.start, count }, messages: page.slice(count) };
  }

  function append(message) {
    messages = [...messages, message];
    revision += 1;
  }

  function setState(next) {
    state = next;
    turnStartedAt = next === "working" ? Date.now() : undefined;
  }

  return {
    read,
    append,
    setState,
    replace(next) {
      messages = next;
      revision += 1;
      sent.clear();
    },
    // One turn: each reply lands once its last character has been generated.
    // Resolves to when the last one was added.
    async stream(question, replies, charsPerSecond) {
      stopped = false;
      const startedAt = Date.now();
      append({ role: "user", text: question, at: startedAt });
      setState("working");
      let chars = 0;
      for (const text of replies) {
        chars += text.length;
        await new Promise((resolve) => setTimeout(resolve, startedAt + (chars / charsPerSecond) * 1000 - Date.now()));
        if (stopped) break;
        append({ role: "assistant", text, at: Date.now() });
      }
      const sentAt = Date.now();
      setState("idle");
      return sentAt;
    },
    stopStream() {
      stopped = true;
    },
  };
}

module.exports = { createChatFeed };
