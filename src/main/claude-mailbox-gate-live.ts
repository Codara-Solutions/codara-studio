// The app's one gate (claude-mailbox-gate.ts): the `claude` Studio resolves,
// read with the update service's own version check.

import { promises as fs } from "node:fs";

import { runVersionCheck } from "./agent-cli-updates/inspect";
import { setClaudeMailbox } from "./agent-launch-integration";
import { resolveBinary } from "./binary-resolver";
import { createClaudeMailboxGate } from "./claude-mailbox-gate";
import { runSetupCommand } from "./onboarding";

export const claudeMailboxGate = createClaudeMailboxGate({
  resolve: () => resolveBinary("claude"),
  realpath: (path) => fs.realpath(path),
  version: (binary) => runVersionCheck(binary, { platform: process.platform, run: runSetupCommand }),
  apply: setClaudeMailbox,
});
