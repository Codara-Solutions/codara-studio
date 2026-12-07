#!/usr/bin/env node
"use strict";

// Guards against re-introducing the two removed unused preload/IPC channel pairs
// (agent:inboxPending and chromeLink:prepareFirefoxExtension) and verifies
// every remaining chromeLink preload channel has a matching main handler.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

const preloadIndex = fs.readFileSync(path.join(ROOT, "src/preload/index.ts"), "utf8");
const preloadChrome = fs.readFileSync(path.join(ROOT, "src/preload/areas/chrome-link.ts"), "utf8");
const mainIpc = fs.readFileSync(path.join(ROOT, "src/main/ipc.ts"), "utf8");
const mainChrome = fs.readFileSync(path.join(ROOT, "src/main/browser/chrome/index.ts"), "utf8");

assert.doesNotMatch(preloadIndex, /agent:inboxPending|inboxPending/, "agent:inboxPending must stay removed from preload");
assert.doesNotMatch(mainIpc, /agent:inboxPending/, "agent:inboxPending must stay removed from main IPC");
assert.doesNotMatch(preloadChrome, /prepareFirefoxExtension/, "chromeLink:prepareFirefoxExtension must stay removed from preload");
assert.doesNotMatch(mainChrome, /chromeLink:prepareFirefoxExtension/, "chromeLink:prepareFirefoxExtension must stay removed from main IPC");

// Every remaining chromeLink:* invoke channel in preload must be handled in main.
const invoked = [...preloadChrome.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]);
assert.ok(invoked.length > 0, "expected active chromeLink preload channels");
for (const channel of invoked) {
  assert.ok(mainChrome.includes(`"${channel}"`), `missing main handler for ${channel}`);
}

// Active agent:deliver channel stays wired on both sides.
assert.match(preloadIndex, /ipcRenderer\.invoke\("agent:deliver"/);
assert.match(mainIpc, /handle\("agent:deliver"/);

console.log(`test-unused-ipc-removed: ok (${invoked.length} chromeLink channels + agent:deliver verified)`);
