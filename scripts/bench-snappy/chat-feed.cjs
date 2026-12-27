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

  return {
    read,
    replace(next) {
      messages = next;
      revision += 1;
      sent.clear();
    },
    append(message) {
      messages = [...messages, message];
      revision += 1;
    },
    setState(next) {
      state = next;
      turnStartedAt = next === "working" ? Date.now() : undefined;
    },
  };
}

module.exports = { createChatFeed };
