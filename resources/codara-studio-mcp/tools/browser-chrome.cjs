"use strict";

// The user's own browser, reached through Codara's browser extension. Every
// browser tool already takes a "chrome:<tabId>" or "firefox:<tabId>" tabId; the tool here covers
// what only the extension link has (its state, opening, closing and
// bringing forward a tab). Entries follow the contract in ./index.cjs.

module.exports = {
  order: 80,
  budget: 540,
  tools: [
    {
      name: "codara_preview_chrome",
      rpc: "preview.chrome",
      annotations: { openWorld: true },
      description:
        "The user's own browser, only for sites that need their sign-in. status lists shared tabs; close takes only a tab an agent opened or the user shared. The other browser tools accept its chrome:/firefox: tabIds.",
      inputSchema: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["status", "open", "close", "activate"] },
          url: { type: "string" },
          group: { type: "string", description: "Tab group." },
          tabId: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  ],
};
