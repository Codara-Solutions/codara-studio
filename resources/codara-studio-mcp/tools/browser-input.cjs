"use strict";

// Browser trusted input: mouse, wheel, drag, keyboard and file inputs, sent
// through the DevTools protocol so they reach a background tab.
// Entries follow the contract in ./index.cjs.

module.exports = {
  order: 30,
  budget: 2532,
  tools: [
    {
      name: "codara_preview_mouse",
      rpc: "preview.mouse",
      hidden: true,
    },
    {
      name: "codara_preview_scroll",
      rpc: "preview.scroll",
      step: { order: 90 },
      description:
        "Trusted wheel scroll at a selector's center or CSS-pixel x, y. Positive deltaY scrolls down.",
      inputSchema: {
        type: "object",
        properties: {
          tabId: { type: "string" },
          selector: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          deltaX: { type: "number" },
          deltaY: { type: "number" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "codara_preview_hover",
      rpc: "preview.hover",
      step: { order: 100 },
      description:
        "Trusted mouse move over a selector's center or CSS-pixel x, y: real :hover styles, tooltips, mouseenter.",
      inputSchema: {
        type: "object",
        properties: {
          tabId: { type: "string" },
          selector: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "codara_preview_drag",
      rpc: "preview.drag",
      description:
        "Trusted drag between two points, each { selector } or { x, y } in CSS pixels.",
      inputSchema: {
        type: "object",
        required: ["from", "to"],
        properties: {
          tabId: { type: "string" },
          from: {
            type: "object",
            properties: { selector: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
            additionalProperties: false,
          },
          to: {
            type: "object",
            properties: { selector: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
            additionalProperties: false,
          },
          steps: { type: "number", description: "Default 12, max 100." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "codara_preview_key",
      rpc: "preview.key",
      step: { order: 110 },
      hidden: true,
    },
    {
      name: "codara_preview_dialog",
      rpc: "preview.dialog",
      description:
        "Answer the page's alert, confirm, prompt or beforeunload (accept, promptText), or list open ones. policy: ask (dismissed after autoMs, default 30000), accept or dismiss.",
      inputSchema: {
        type: "object",
        properties: {
          tabId: { type: "string" },
          accept: { type: "boolean" },
          promptText: { type: "string" },
          id: { type: "string" },
          policy: { type: "string", enum: ["ask", "accept", "dismiss"] },
          autoMs: { type: "number" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "codara_preview_upload",
      rpc: "preview.upload",
      annotations: { openWorld: true },
      description:
        "Set the files of an <input type=file> to absolute local paths. The page gets their contents: upload only what the task needs.",
      inputSchema: {
        type: "object",
        required: ["selector", "paths"],
        properties: {
          tabId: { type: "string" },
          selector: { type: "string" },
          paths: { type: "array", minItems: 1, items: { type: "string" } },
        },
        additionalProperties: false,
      },
    },
  ],
};
