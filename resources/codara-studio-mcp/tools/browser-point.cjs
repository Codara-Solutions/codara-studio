"use strict";

// codara_preview_inspect describes an element for editing it in the source.
// Entries follow the contract in ./index.cjs.

module.exports = {
  order: 70,
  budget: 300,
  tools: [
    {
      name: "codara_preview_inspect",
      rpc: "preview.inspect",
      annotations: { readOnly: true },
      description: "Describe an element (ref, selector or x,y) to edit it: box model, styles, CSS rules, source file:line, image.",
      inputSchema: {
        type: "object",
        properties: { tabId: { type: "string" }, ref: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
      },
    },
  ],
};
