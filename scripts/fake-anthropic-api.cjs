"use strict";

// A local stand-in for the Anthropic API plus a throwaway Claude Code home, for
// suites and scripts that run the real `claude` without a login or the network.
// A scenario is a function: it gets the request body and returns the reply.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const KEY = "sk-ant-FAKE_chat-engine-0000000000000000000000000000000000000000";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? [])
    .map((block) => (block.type === "text" ? block.text : block.type === "tool_result" ? textOf(block.content) : ""))
    .join("\n");
}

/**
 * What the user last asked, the texts of the tool results since (or undefined),
 * and what opened the conversation, which tells a subagent from its parent.
 */
function currentPrompt(body) {
  const turns = body.messages.filter(({ role }) => role !== "system");
  const isWritten = (block) => block.type === "text" && !/^(Tool loaded|<system-reminder>|\[Image: )/.test(block.text);
  // After an interrupted tool the next prompt shares a message with its result.
  const start = turns.findLastIndex(({ role, content }) => role === "user" && (typeof content === "string" || content.some(isWritten)));
  const { content } = turns[start];
  const results = turns.slice(start + 1).flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter(({ type }) => type === "tool_result").map((block) => textOf(block.content));
  return {
    // After an interrupted turn Claude sends the messages of both as one.
    prompt: typeof content === "string" ? content : textOf(content.filter(isWritten).slice(-1)),
    results: results.length ? results : undefined,
    opening: textOf(turns[0].content),
    message: turns[start],
  };
}

function sse(response, event) {
  response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

async function streamReply(response, body, reply, id) {
  const usage = { input_tokens: 1200, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 1, ...reply.usage };
  sse(response, {
    type: "message_start",
    message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  let index = 0;
  for (const block of reply.blocks) {
    const tool = block.type === "tool_use";
    const thinking = block.type === "thinking";
    sse(response, {
      type: "content_block_start",
      index,
      content_block: tool
        ? { type: "tool_use", id: block.id, name: block.name, input: {} }
        : thinking ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" },
    });
    const full = tool ? JSON.stringify(block.input) : thinking ? block.thinking : block.text;
    const size = Math.max(1, Math.ceil(full.length / 3));
    for (let at = 0; at < full.length; at += size) {
      const part = full.slice(at, at + size);
      sse(response, {
        type: "content_block_delta",
        index,
        delta: tool ? { type: "input_json_delta", partial_json: part }
          : thinking ? { type: "thinking_delta", thinking: part } : { type: "text_delta", text: part },
      });
      if (reply.delayMs) await sleep(reply.delayMs);
      if (response.destroyed) return;
    }
    if (thinking) sse(response, { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "FAKE_signature" } });
    sse(response, { type: "content_block_stop", index });
    index++;
  }
  const stop = reply.stop ?? (reply.blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn");
  sse(response, { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: reply.usage?.output_tokens ?? 40 } });
  sse(response, { type: "message_stop" });
  response.end();
}

/**
 * `reply(body, api)` returns { blocks, delayMs?, usage?, stop? } or
 * { status, error, headers? }. Requests without tools (titles, summaries it does not
 * handle) fall back to a short text when it returns nothing.
 */
async function startFakeAnthropic(reply) {
  const api = { requests: [], reply, count: 0 };
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("error", () => undefined);
    request.on("end", async () => {
      const route = request.url.split("?")[0];
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* not ours */ }
      if (route.endsWith("/count_tokens")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ input_tokens: 1500 }));
        return;
      }
      if (request.method !== "POST" || !route.endsWith("/v1/messages")) {
        response.statusCode = 404;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not found" } }));
        return;
      }
      api.requests.push(body);
      const id = `msg_fake_${++api.count}`;
      const answer = (await api.reply(body, api)) ?? { blocks: [{ type: "text", text: "Fake reply" }] };
      if (response.destroyed) return;
      if (answer.status) {
        response.statusCode = answer.status;
        for (const [name, value] of Object.entries(answer.headers ?? {})) response.setHeader(name, value);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ type: "error", error: answer.error }));
        return;
      }
      if (body.stream) {
        response.setHeader("content-type", "text/event-stream");
        await streamReply(response, body, answer, id);
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        id, type: "message", role: "assistant", model: body.model, content: answer.blocks,
        stop_reason: answer.stop ?? "end_turn", stop_sequence: null,
        usage: { input_tokens: 1200, output_tokens: 40, ...answer.usage },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  return api;
}

/**
 * A Claude Code home that knows only the fake API. The variables of the
 * Claude session this may itself run in are dropped, so nothing reaches a
 * real login.
 */
function throwawayClaude(root, apiUrl) {
  // Claude keys folder trust and transcripts by the real path.
  fs.mkdirSync(root, { recursive: true });
  const base = fs.realpathSync(root);
  const home = path.join(base, "home");
  const configDir = path.join(base, "config");
  const cwd = path.join(base, "work");
  for (const dir of [home, configDir, cwd]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(configDir, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true,
    numStartups: 5,
    theme: "dark",
    customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
    projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }));
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC|SPARK_|CODARA_|MCP_|OTEL_|AWS_|GOOGLE_)/i.test(name)) continue;
    env[name] = value;
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: apiUrl,
    ANTHROPIC_API_KEY: KEY,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    TERM: "xterm-256color",
  });
  return { env, cwd, home, configDir };
}

module.exports = { startFakeAnthropic, throwawayClaude, currentPrompt, sleep };
