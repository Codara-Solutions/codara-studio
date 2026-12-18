#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");
const SOURCE = path.join(ROOT, "src", "main", "agent-socket-capabilities.ts");

function loadTypeScriptModule(sourcePath) {
  const source = fs.readFileSync(sourcePath, "utf8");
  const output = ts.transpileModule(source, {
    fileName: sourcePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const loaded = new Module(sourcePath, module);
  loaded.filename = sourcePath;
  loaded.paths = Module._nodeModulePaths(path.dirname(sourcePath));
  loaded._compile(output, sourcePath);
  return loaded.exports;
}

const capabilities = loadTypeScriptModule(SOURCE);

capabilities.resetAgentSocketCapabilitiesForTests();
assert.throws(
  () =>
    capabilities.mintAgentSocketCapability({
      audience: "untrusted-pi-manager",
      runId: "run-no-socket",
    }),
  /not ready/,
);

capabilities.setAgentSocketCapabilityEndpoint("http://127.0.0.1:43123");
const manager = capabilities.mintAgentSocketCapability({
  audience: "untrusted-pi-manager",
  runId: "run-imported-pr",
  now: 1_000,
});
assert.match(manager.environment.SPARK_AGENT_TOKEN, /^[a-f0-9]{64}$/);
assert.equal(manager.environment.SPARK_AGENT_CAPABILITY, "scoped");
assert.equal(manager.environment.SPARK_AGENT_SOCKET, "http://127.0.0.1:43123");
assert.equal(manager.expiresAt, 1_000 + 48 * 60 * 60 * 1_000);
assert.equal(
  capabilities.isAgentSocketCapabilityActive(manager.id, 1_001),
  true,
);

const managerClaim = capabilities.authorizeAgentSocketCapability(
  manager.environment.SPARK_AGENT_TOKEN,
  1_001,
);
assert.equal(managerClaim.runId, "run-imported-pr");
assert.deepEqual(
  [...managerClaim.allowedMethods].sort(),
  [...capabilities.UNTRUSTED_PI_MANAGER_METHODS].sort(),
);
assert.equal(managerClaim.allowedMethods.includes("terminal.create"), false);
assert.equal(
  managerClaim.allowedMethods.includes("chat.resume"),
  false,
  "scoped manager credentials must never receive user-owned recovery authority",
);
assert.equal(managerClaim.allowedMethods.some((method) => method.startsWith("automation.")), false);
assert.equal(
  managerClaim.allowedMethods.some((method) => method.startsWith("worktree.")),
  false,
  "an imported pull request's manager never creates or removes worktrees",
);

const worker = capabilities.mintAgentSocketCapability({
  audience: "untrusted-pi-worker",
  runId: "run-imported-pr",
  attemptId: "attempt-1",
  now: 2_000,
});
const workerClaim = capabilities.authorizeAgentSocketCapability(
  worker.environment.SPARK_AGENT_TOKEN,
  2_001,
);
assert.equal(workerClaim.attemptId, "attempt-1");
assert.deepEqual(
  workerClaim.allowedMethods,
  [capabilities.PI_CREDENTIAL_RENEWAL_METHOD],
  "a worker may only renew the Claude login it already holds",
);
assert.ok(
  managerClaim.allowedMethods.includes(capabilities.PI_CREDENTIAL_RENEWAL_METHOD),
  "so may a manager, alongside its orchestration verbs",
);

assert.equal(
  capabilities.authorizeAgentSocketCapability("0".repeat(64), 2_001),
  null,
  "a forged token must not authorize",
);
capabilities.revokeAgentSocketCapability(worker.id);
assert.equal(
  capabilities.isAgentSocketCapabilityActive(worker.id, 2_002),
  false,
);
assert.equal(
  capabilities.authorizeAgentSocketCapability(
    worker.environment.SPARK_AGENT_TOKEN,
    2_002,
  ),
  null,
  "worker teardown must revoke its claim",
);

assert.equal(
  capabilities.authorizeAgentSocketCapability(
    manager.environment.SPARK_AGENT_TOKEN,
    1_000 + 48 * 60 * 60 * 1_000,
  ),
  null,
  "manager claims have a hard expiry",
);
assert.equal(
  capabilities.isAgentSocketCapabilityActive(
    manager.id,
    1_000 + 48 * 60 * 60 * 1_000,
  ),
  false,
);

assert.throws(
  () =>
    capabilities.mintAgentSocketCapability({
      audience: "untrusted-pi-worker",
      runId: "run-imported-pr",
    }),
  /attempt identity/,
);
assert.throws(
  () =>
    capabilities.mintAgentSocketCapability({
      audience: "untrusted-pi-manager",
      runId: "../../trusted",
    }),
  /run identity/,
);

const socketSource = fs.readFileSync(
  path.join(ROOT, "src", "main", "agent-socket.ts"),
  "utf8",
);
assert.match(
  socketSource,
  /if \(!auth\.claim\.allowedMethods\.includes\(method\)\)[\s\S]*params\.runId = auth\.claim\.runId/,
  "dispatch must deny outside the claim before stamping its authoritative run",
);
assert.match(
  socketSource,
  /case "chat\.resume":[\s\S]*auth\.kind !== "root"[\s\S]*handleChatResume/,
  "chat.resume must keep an explicit root-only dispatch gate even if a future scoped roster changes",
);

for (const method of ["worktree.create", "worktree.list", "worktree.remove", "worktree.setup", "worktree.cleanup", "session.inbox"]) {
  assert.match(
    socketSource,
    new RegExp(`UNTRUSTED_PULL_REQUEST_BLOCKED_METHODS = new Set<string>\\(\\[[^\\]]*"${method.replace(".", "\\.")}"`),
    `${method} is refused for an imported pull-request run even with root credentials`,
  );
}
for (const method of ["worktree.create", "worktree.remove", "session.inbox"]) {
  assert.match(
    socketSource,
    new RegExp(`MID_COMPACTION_BLOCKED_METHODS = new Set<string>\\(\\[[^\\]]*"${method.replace(".", "\\.")}"`),
    `${method} waits out a compaction`,
  );
}

assert.match(
  socketSource,
  /function midCompactionBlocked\(method: string, params: Record<string, unknown>\): boolean \{[\s\S]*?MID_COMPACTION_BLOCKED_METHODS\.has\(method\)[\s\S]*?method === "worktree\.cleanup" && \(params\.action === "remove" \|\| params\.action === "mine"\)[\s\S]*?method === "terminal\.create" && params\.worktree !== undefined && params\.worktree !== null[\s\S]*?\n\}/,
  "a worktree cleanup removal, and a terminal that makes a worktree, wait out a compaction",
);
assert.match(socketSource, /if \(midCompactionBlocked\(method, params\)\) \{/, "dispatch applies the compaction gate");
assert.match(
  socketSource,
  /\.\.\.\(worktree\?\.created\s*\?\s*\{\s*onLate: \(late: \{ tabId\?: string \}\) => \{\s*if \(late\?\.tabId\) void requestTerminalOp\("destroy", \{ tabId: late\.tabId \}\)/,
  "a tab that lands after terminal.create gave up on its new worktree is closed",
);

const bridgeSource = fs.readFileSync(
  path.join(ROOT, "resources", "codara-studio-mcp", "server.js"),
  "utf8",
);
assert.match(
  bridgeSource,
  /function readScopedConnection\(\) \{\s*const capability = [\s\S]*?if \(!capability\) return null;[\s\S]*?capability !== "scoped"[\s\S]*?validatedAgentSocketConnection\(\s*process\.env\.SPARK_AGENT_SOCKET,\s*process\.env\.SPARK_AGENT_TOKEN,\s*"scoped",?\s*\)/,
  "the Pi bridge must use the scoped marker as its fail-closed credential boundary",
);
assert.match(
  bridgeSource,
  /async function readHandshake\(\) \{\s*const scoped = readScopedConnection\(\);\s*if \(scoped\) return scoped;/,
  "a scoped process must resolve its credentials before the root handshake is ever read",
);

capabilities.setAgentSocketCapabilityEndpoint(null);
console.log(
  "PASS scoped agent-socket claims, exact manager roster, renewal-only workers, expiry, revocation, and bridge precedence",
);
