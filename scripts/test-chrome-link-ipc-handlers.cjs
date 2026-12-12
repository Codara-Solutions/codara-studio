#!/usr/bin/env node
"use strict";

// Every chromeLink channel the preload invokes has a handler in main, so a
// button wired to the preload never calls a channel nobody answers.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

const preloadChrome = fs.readFileSync(path.join(ROOT, "src/preload/areas/chrome-link.ts"), "utf8");
const mainChrome = fs.readFileSync(path.join(ROOT, "src/main/browser/chrome/index.ts"), "utf8");

const invoked = [...preloadChrome.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]);
assert.ok(invoked.length > 0, "expected chromeLink preload channels");
const handled = new Set([...mainChrome.matchAll(/handle\(\s*"([^"]+)"/g)].map((m) => m[1]));
for (const channel of invoked) {
  assert.ok(handled.has(channel), `missing main handler for ${channel}`);
}

console.log(`test-chrome-link-ipc-handlers: ok (${invoked.length} chromeLink channels handled in main)`);
