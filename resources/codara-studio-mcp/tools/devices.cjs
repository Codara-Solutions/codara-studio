"use strict";

// iPhone simulators and Android emulators (src/main/preview-tools/devices.ts).
// One tool, so it costs little in every list. It drives apps on a device, so
// it belongs in FENCE_BRIDGE_SHELL (resources/pi-cora/worker-policy.ts).
// Entries follow the contract in ./index.cjs.

module.exports = {
  order: 905,
  family: "studio",
  budget: 638,
  tools: [
    {
      name: "codara_device",
      rpc: "device.action",
      description:
        "iPhone simulators and Android emulators. open starts one; look returns its picture and elements. x, y are 0 to 1 of the picture. type goes to the focused field; end with \\n for Enter.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "open", "look", "tap", "swipe", "type", "home", "rotate", "close"] },
          id: { type: "string" },
          machine: { type: "string", description: "list: SSH machine to connect" },
          x: { type: "number" },
          y: { type: "number" },
          toX: { type: "number" },
          toY: { type: "number" },
          text: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      annotations: { destructive: true },
    },
  ],
};
