"use strict";

// A small stdio MCP server for suites and scripts that drive a real agent CLI:
// one plain tool, one tool with an MCP App, one that asks the user something.

const readline = require("node:readline");

const APP = "ui://demo/board";
let nextId = 1000;
const waiting = new Map();
let canAsk = false;

const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (value) => ({ content: [{ type: "text", text: value }] });

function ask(params) {
  const id = nextId++;
  write({ id, method: "elicitation/create", params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

const TOOLS = [
  { name: "echo", description: "Repeat a text", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "show_board", description: "Show a board", inputSchema: { type: "object", properties: { title: { type: "string" } } }, _meta: { ui: { resourceUri: APP } } },
  { name: "ask_user", description: "Ask the user", inputSchema: { type: "object", properties: {} } },
];

async function answer(method, params) {
  switch (method) {
    case "initialize":
      canAsk = Boolean(params.capabilities?.elicitation);
      return {
        protocolVersion: params.protocolVersion, serverInfo: { name: "demo", version: "1.0.0" },
        capabilities: { tools: {}, resources: {} },
      };
    case "ping": return {};
    case "tools/list": return { tools: TOOLS };
    case "resources/list": return { resources: [{ uri: APP, name: "Board", mimeType: "text/html;profile=mcp-app" }] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read": return { contents: [{ uri: params.uri, mimeType: "text/html;profile=mcp-app", text: "<h1>Board</h1>" }] };
    case "tools/call": {
      if (params.name === "echo") return text(`echo: ${params.arguments?.text ?? ""}`);
      if (params.name === "show_board") return { ...text("Board shown"), structuredContent: { title: params.arguments?.title ?? "" }, _meta: { view: "board" } };
      if (!canAsk) return text("cannot ask");
      const reply = await ask({
        message: "Which colour?", requestedSchema: { type: "object", properties: { colour: { type: "string", title: "Colour" } }, required: ["colour"] },
      });
      return text(`asked: ${JSON.stringify(reply)}`);
    }
    default: throw Object.assign(new Error("Method not found"), { code: -32601 });
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && !message.method) {
    waiting.get(message.id)?.(message.result ?? { error: message.error });
    waiting.delete(message.id);
  } else if (message.id !== undefined) {
    void answer(message.method, message.params ?? {}).then(
      (result) => write({ id: message.id, result }),
      (error) => write({ id: message.id, error: { code: error.code ?? -32000, message: error.message } }),
    );
  }
}).on("close", () => process.exit(0));
