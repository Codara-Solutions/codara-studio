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
        "Act on a tab or group by link or tabId. Closing or splitting a tab you did not open, or closing a group with terminals, needs the user's approval. To close one terminal use codara_terminal_close.",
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
