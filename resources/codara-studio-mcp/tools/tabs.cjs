"use strict";

// Tabs and tab groups by their link (codara://tab/... or codara://group/...),
// which the user copies from a tab's menu and codara_terminal_list and
// codara_preview_list return. Not in a Cora family and not worker-safe
// (resources/pi-cora/worker-policy.ts): it can close the user's tabs. Entries
// follow the contract in ./index.cjs.

module.exports = {
  order: 910,
  family: "studio",
  budget: 508,
  tools: [
    {
      name: "codara_tab",
      rpc: "tab.action",
      description:
        "Tab or group by link or tabId. info, focus, close, split, unsplit. Other tabs and group closes with terminals need approval. For one child use codara_terminal_close with its paneId.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["info", "focus", "close", "split", "unsplit"] },
          link: { type: "string" },
          direction: { type: "string", enum: ["right", "down"] },
        },
        required: ["action", "link"],
        additionalProperties: false,
      },
      annotations: { destructive: true },
    },
  ],
};
