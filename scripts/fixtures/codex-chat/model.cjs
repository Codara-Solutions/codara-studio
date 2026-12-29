// A local stand-in for the Responses API. Replies are queued by the scenario.
const http = require("node:http");

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

exports.message = text => ({ items: [{ type: "message", text }] });
exports.call = (name, args, namespace) => ({ type: "function_call", name, arguments: JSON.stringify(args), ...(namespace ? { namespace } : {}) });
exports.patch = input => ({ type: "custom_tool_call", name: "apply_patch", input: `*** Begin Patch\n${input}\n*** End Patch` });

exports.startModel = async () => {
  const model = { requests: [], queue: [], route: null };
  let count = 0;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (!request.url.endsWith("/responses")) {
      response.writeHead(404, { "content-type": "application/json" });
      return response.end("{}");
    }
    const body = JSON.parse(Buffer.concat(chunks));
    model.requests.push(body);
    const turn = ++count;
    const queued = model.route?.(body) ?? model.queue.shift() ?? exports.message(`answer ${turn}`);
    const reply = typeof queued === "function" ? await queued() : queued;
    if (reply.status) {
      response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      return response.end(JSON.stringify(reply.json));
    }
    response.writeHead(200, { "content-type": "text/event-stream", ...reply.headers });
    const write = event => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const id = `resp_${turn}`;
    write({ type: "response.created", response: { id } });
    for (const [index, { text, ...source }] of reply.items.entries()) {
      const item = { id: `item_${turn}_${index}`, ...(/_call$/.test(source.type) && source.type !== "web_search_call" ? { call_id: `call_${turn}_${index}` } : {}), ...source };
      const at = { item_id: item.id, output_index: index };
      if (item.type === "message") Object.assign(item, { role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
      if (item.type === "reasoning") item.summary = [{ type: "summary_text", text }];
      write({ type: "response.output_item.added", output_index: index, item: { ...item, ...(item.type === "message" ? { content: [] } : item.type === "reasoning" ? { summary: [] } : {}) } });
      if (item.type === "reasoning") write({ type: "response.reasoning_summary_part.added", item_id: item.id, summary_index: 0, part: { type: "summary_text", text: "" } });
      for (const delta of text?.match(/[\s\S]{1,12}/g) ?? []) {
        if (item.type === "message") write({ type: "response.output_text.delta", ...at, content_index: 0, delta });
        else write({ type: "response.reasoning_summary_text.delta", ...at, summary_index: 0, delta });
        await wait(3);
      }
      write({ type: "response.output_item.done", output_index: index, item });
    }
    write({ type: "response.completed", response: { id, usage: {
      input_tokens: 100 * turn, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 100 * turn + 10,
    } } });
    response.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  model.port = server.address().port;
  model.close = () => { server.closeAllConnections(); server.close(); };
  return model;
};
