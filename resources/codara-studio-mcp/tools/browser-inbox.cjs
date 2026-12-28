"use strict";

// What the user sent this agent from Codara: a review, a git problem to fix.
// A send to a pane is pasted into the agent's
// prompt; one sent to the inbox waits here until the agent pulls it.
// Entries follow the contract in ./index.cjs.

module.exports = {
  order: 50,
  budget: 380,
  tools: [
    {
      name: "codara_preview_inbox",
      rpc: "preview.inbox",
      description:
        "What the user queued for you in Codara (reviews, git problems to fix), oldest first: text, source tab, URL, file paths. Read items are removed unless peek=true.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Default 20." },
          peek: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  ],
};
