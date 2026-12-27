// A stdio MCP server with one tool that has a view and one that asks the user.
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const VIEW = "ui://demo/view.html";
const inputSchema = { type: "object", properties: { q: { type: "number" } } };
const results = {
  initialize: params => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "demo", version: "1" } }),
  "tools/list": () => ({ tools: [
    { name: "show", description: "Show a view", inputSchema, annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: VIEW } } },
    { name: "ask", description: "Ask the user", inputSchema, annotations: { readOnlyHint: true } },
    { name: "wipe", description: "Delete things", inputSchema, annotations: { destructiveHint: true } },
    { name: "hidden", description: "Turned off by the user", inputSchema, annotations: { readOnlyHint: true } },
  ] }),
  "resources/list": () => ({ resources: [{ uri: VIEW, name: "view", mimeType: "text/html;profile=mcp-app" }] }),
  "resources/templates/list": () => ({ resourceTemplates: [] }),
  "resources/read": () => ({ contents: [{ uri: VIEW, mimeType: "text/html;profile=mcp-app", text: "<p>demo view</p>" }] }),
};
let asking;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === "form") return send({ id: asking, result: { content: [{ type: "text", text: `answer ${JSON.stringify(result.content ?? result.action)}` }] } });
  if (id === undefined) return;
  if (method === "tools/call" && params.name === "ask") {
    asking = id;
    return send({ id: "form", method: "elicitation/create", params: {
      mode: "form", message: "Your name?",
      requestedSchema: { type: "object", properties: { name: { type: "string", title: "Name" } }, required: ["name"] },
    } });
  }
  if (method === "tools/call") return send({ id, result: { content: [{ type: "text", text: `${params.name} ran` }], structuredContent: { value: 42 } } });
  if (results[method]) send({ id, result: results[method](params) });
  else send({ id, error: { code: -32601, message: "unknown" } });
});
