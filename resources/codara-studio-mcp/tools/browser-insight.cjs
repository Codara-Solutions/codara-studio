"use strict";

// Audits and performance: accessibility and page-quality audits, traces with
// Core Web Vitals, memory snapshots. All of them run against a background
// tab. Entries follow the contract in ./index.cjs.

module.exports = {
  order: 60,
  budget: 910,
  tools: [
    {
      name: "codara_preview_audit",
      rpc: "preview.audit",
      annotations: { readOnly: true },
      description:
        "Audit the tab. accessibility: axe-core failures with element refs and contrast. quality: performance, best-practice and SEO checks (not Lighthouse). Full report in path.",
      inputSchema: {
        type: "object",
        properties: {
          tabId: { type: "string" },
          kind: { type: "string", enum: ["accessibility", "quality"] },
        },
        additionalProperties: false,
      },
    },
    {
      name: "codara_preview_performance",
      rpc: "preview.performance",
      description:
        "Measure the tab. vitals: Core Web Vitals. load: trace a reload. start, then stop: trace an interaction. memory: heap over ms; snapshot adds a heap snapshot.",
      inputSchema: {
        type: "object",
        required: ["action"],
        properties: {
          tabId: { type: "string" },
          action: { type: "string", enum: ["vitals", "load", "start", "stop", "memory"] },
          ms: { type: "number", description: "load: wait limit. memory: sample time." },
          snapshot: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  ],
};
