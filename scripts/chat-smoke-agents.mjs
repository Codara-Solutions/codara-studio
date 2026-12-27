// The agents of the chat smoke scripts: a model server on this machine that
// answers OpenAI and Gemini alike, and how to point each installed CLI at it
// from a throwaway HOME. Not a suite itself.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { drivers, folder, pause } from "./chat-driver-lab.mjs";

// 32 by 32: Grok drops a picture of fewer than 512 pixels.
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKUlEQVR4nO3NsQkAAAgDsB7W//Esr3AQAtmTaU9FIBAIBAKBQCAQfAkWAwwATMGYEdYAAAAASUVORK5CYII=", "base64");

/** Answers OpenAI chat completions and Gemini alike. `script` sees the last message and the newest user text. */
export async function modelServer(script) {
  const seen = [];
  let calls = 0;
  const server = http.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      const gemini = /generateContent/i.test(request.url);
      if (!gemini && !request.url.includes("chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ models: [], data: [] }));
      }
      const body = JSON.parse(raw || "{}");
      const messages = body.messages ?? body.contents ?? [];
      const isResult = (message) => message?.role === "tool" || JSON.stringify(message ?? "").includes("functionResponse");
      const last = messages.at(-1);
      const user = JSON.stringify(messages.filter((message) => message.role === "user" && !isResult(message)).at(-1) ?? "");
      seen.push({ messages, user, result: isResult(last) ? JSON.stringify(last) : null });
      const answer = script({ user, result: isResult(last) ? JSON.stringify(last) : null, all: JSON.stringify(messages) }) ?? { text: "plain" };
      if (answer.status) {
        response.writeHead(answer.status, { "content-type": "application/json" });
        return response.end(JSON.stringify({ error: { code: answer.status, message: answer.text, status: "INVALID_ARGUMENT" } }));
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      const openai = (delta, finish = null) => send({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
      const google = (parts, finish) => send({ candidates: [{ index: 0, content: { role: "model", parts }, ...(finish ? { finishReason: "STOP" } : {}) }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } });
      if (answer.think) gemini ? google([{ text: answer.think, thought: true }]) : openai({ role: "assistant", reasoning_content: answer.think });
      for (const part of answer.text?.match(/.{1,12}/gs) ?? []) {
        if (response.destroyed) return;
        gemini ? google([{ text: part }]) : openai({ role: "assistant", content: part });
        if (answer.delay) await pause(answer.delay);
      }
      if (answer.tool) {
        const [name, args] = answer.tool;
        gemini ? google([{ functionCall: { name, args } }])
          : openai({ role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      }
      if (gemini) google([{ text: "" }], true);
      else {
        openai({}, answer.tool ? "tool_calls" : "stop");
        send({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 } });
      }
      response.end(gemini ? undefined : "data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

export const base = (home) => ({ PATH: process.env.PATH, HOME: home, TERM: "dumb", TMPDIR: folder("tmp") });
export const which = (name) => { try { return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim(); } catch { return null; } };
const openaiModel = (url) => ({ baseUrl: `${url}/v1`, apiKey: "FAKE_key", api: "openai-completions" });
const details = { id: "fake", name: "Fake", reasoning: true, input: ["text", "image"], contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

export const AGENTS = {
  grok: {
    driver: drivers.grokDriver, binary: which("grok"), signIn: /grok login/,
    configure(home, url) {
      mkdirSync(path.join(home, ".grok"), { recursive: true });
      writeFileSync(path.join(home, ".grok/config.toml"), `[models]\ndefault = "fake"\n[model.fake]\nmodel = "fake"\nname = "Fake"\nbase_url = "${url}/v1"\napi_key = "FAKE_key"\ncontext_window = 100000\n`);
      return {};
    },
    run: (command) => ["run_terminal_command", { command, description: "a command" }],
    background: (command) => ["run_terminal_command", { command, description: "a server", block_until_ms: 0 }],
    edit: () => ["search_replace", { file_path: "a.txt", old_string: "two", new_string: "2" }],
    question: ["ask_user_question", { questions: [{ question: "Which?", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] }],
    todo: ["todo_write", { todos: [{ id: "1", content: "do x", status: "in_progress" }, { id: "2", content: "do y", status: "pending" }], merge: false }],
    resume: (id) => ["-p", "Qterminal", "-r", id],
    ask: "default",
  },
  antigravity: {
    driver: drivers.antigravityDriver, binary: which("agy"), signIn: /`agy`/,
    configure(home, url) {
      mkdirSync(path.join(home, ".gemini/antigravity-cli"), { recursive: true });
      writeFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini" }));
      return { GEMINI_API_KEY: "FAKE_key", GOOGLE_GEMINI_BASE_URL: url };
    },
    run: (command) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 3000, toolSummary: "run" }],
    background: (command) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: "serve" }],
    question: ["ask_question", { questions: [{ question: "Which?", options: ["A", "B"], is_multi_select: false }] }],
    todo: ["update_steps", { steps: [{ title: "do x", status: "in_progress" }, { title: "do y", status: "pending" }] }],
    resume: (id) => ["--no-server", "--conversation", id, "-p", "Qterminal"],
    ask: "default",
  },
  pi: {
    driver: drivers.piDriver, signIn: /\/login/,
    configure(home, url) {
      mkdirSync(path.join(home, ".pi/agent"), { recursive: true });
      writeFileSync(path.join(home, ".pi/agent/models.json"), JSON.stringify({ providers: { fake: { ...openaiModel(url), models: [details] } } }));
      writeFileSync(path.join(home, ".pi/agent/settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
      return {};
    },
    run: (command) => ["bash", { command }],
    edit: () => ["edit", { path: "a.txt", edits: [{ oldText: "two", newText: "2" }] }],
    resume: (id) => ["-p", "--session", id, "Qterminal"],
    ask: "ask",
  },
  omp: {
    driver: drivers.ompDriver, signIn: /`omp`/,
    configure(home, url) {
      mkdirSync(path.join(home, ".omp/agent"), { recursive: true });
      const model = Object.entries(openaiModel(url)).map(([key, value]) => `    ${key}: ${value}\n`).join("");
      writeFileSync(path.join(home, ".omp/agent/models.yml"), `providers:\n  fake:\n${model}    models:\n      - ${JSON.stringify(details)}\n`);
      writeFileSync(path.join(home, ".omp/agent/config.yml"), "modelRoles:\n  default: fake/fake\n");
      return {};
    },
    run: (command) => ["bash", { command }],
    question: ["ask", { questions: [{ id: "q", question: "Which?", options: [{ label: "A" }, { label: "B" }] }] }],
    todo: ["todo", { op: "init", list: [{ phase: "P", items: ["do x", "do y"] }] }],
    resume: (id) => ["-p", "--resume", id, "Qterminal"],
    ask: "default",
  },
};
