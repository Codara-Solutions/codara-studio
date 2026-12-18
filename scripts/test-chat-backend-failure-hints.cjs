"use strict";

// Project legacy provider errors safely for remote clients.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const REMOTE_ACCESS_PATH = path.join(
  ROOT,
  "src",
  "main",
  "remote-access",
  "production.ts",
);

async function loadRemoteProjectionHelpers() {
  const source = fs.readFileSync(REMOTE_ACCESS_PATH, "utf8");
  const start = source.indexOf("const LEGACY_CORA_BACKEND_FAILURE");
  const end = source.indexOf("\nfunction toRemoteRun(", start);
  assert.notEqual(start, -1, "legacy remote failure sanitizer must exist");
  assert.notEqual(end, -1, "remote helper boundary must exist");
  const result = await esbuild.transform(
    `${source.slice(start, end)}\nexport { publicRemoteCoraMessage, remoteCoraSourceMessages };`,
    { loader: "ts", format: "cjs", target: "node20" },
  );
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", result.code)(mod, mod.exports);
  return mod.exports;
}

async function main() {
  const remote = await loadRemoteProjectionHelpers();

  const legacyCapacityMessage = {
    id: "message-capacity",
    author: "spark",
    kind: "status",
    message:
      'Claude Code backend error: API Error 529 {"request_id":"req_secret","token":"secret_token"}',
    createdAt: "2026-07-31T10:00:00.000Z",
  };
  const publicCapacity = remote.publicRemoteCoraMessage(legacyCapacityMessage);
  assert.match(publicCapacity, /temporarily unavailable or at capacity/i);
  assert.match(publicCapacity, /retry.*switch accounts/i);
  assert.doesNotMatch(publicCapacity, /req_secret|secret_token|request_id/);

  const ordinaryMessage = {
    ...legacyCapacityMessage,
    id: "message-user",
    author: "user",
    kind: "instruction",
    message: "Please continue",
  };
  const projectedWithoutRecovery = remote.remoteCoraSourceMessages({
    humanMessages: [ordinaryMessage, legacyCapacityMessage],
  });
  assert.equal(projectedWithoutRecovery.length, 2);
  assert.equal(projectedWithoutRecovery[0].message, "Please continue");
  assert.doesNotMatch(projectedWithoutRecovery[1].message, /req_secret|secret_token/);

  const projectedWithRecovery = remote.remoteCoraSourceMessages({
    humanMessages: [ordinaryMessage, legacyCapacityMessage],
    managerTurnRecovery: {
      id: "recovery-current",
      state: "parked",
      failureKind: "provider",
    },
  });
  assert.deepEqual(
    projectedWithRecovery.map((message) => message.id),
    ["message-user"],
    "the recovery projection is authoritative and legacy error dialogue is not duplicated",
  );

  const remoteSource = fs.readFileSync(REMOTE_ACCESS_PATH, "utf8");
  assert.match(remoteSource, /const lastMessage = projectedMessages\.at\(-1\)\?\.message/);
  assert.match(remoteSource, /sourceMessages = remoteCoraSourceMessages\(run\)/);

  console.log("All chat backend failure hint checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
