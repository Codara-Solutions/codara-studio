# scripts/

This folder holds three kinds of files:

- **Unit suites**, `test-*.cjs` and `test-*.mjs` (over 250). `npm test` runs
  all of them. CI runs them on every pull request.
- **Live smoke and probe scripts**, `smoke-*.cjs` and a few others. They need
  a running app, a real subscription, or the network, and nothing runs them
  automatically.
- **Tooling**: install hooks, the test runner, dev harnesses and the release
  pipeline.

The code map for the rest of the repository is
[docs/codebase-tour.md](../docs/codebase-tour.md).

## Running the unit suites

| Command | What it does |
|---|---|
| `npm test` | Runs every `scripts/test-*.cjs` and `test-*.mjs`, a few at a time (see below). About 2 minutes. |
| `npm test -- <regex>` | Runs only the files whose name matches the regex, for example `npm test -- step-lifecycle` or `npm test -- "^test-(claude\|codex)-"`. A filter matching no files exits with code 2. |
| `npm run test:changed` | Runs only the suites that can see a file changed since the merge base with `origin/main`, committed or not. `npm run test:changed -- <ref>` picks another base, and `-- --list` prints the selection without running it, and `-- --direct` keeps only suites that name a changed file themselves and need no build (CI uses it when only documentation changed). Use it in the inner loop; `npm test` stays the gate before landing. |
| `CODARA_TEST_JOBS=1 npm test` | The old behavior: one suite at a time, in name order, with the name printed before it runs. |
| `node scripts/test-notify-policy.cjs` | Runs one suite directly. Suites find the repository from their own file location, so you do not need to `cd` first. |
| `npm run test:<name>` | Shortcuts for some suites or groups of suites, defined in `package.json`. You never need one: the runner already picks up every file. |
| `npm run typecheck` | The three TypeScript projects (node, web, e2e). Not part of `npm test`; run it too. |

How `scripts/run-all-tests.cjs` works:

- **The filename glob is the registry.** A new `test-*.cjs` or `test-*.mjs`
  file runs as soon as it exists. You add no entry anywhere. A `.ts` file does
  not match: `test-cora-direct-mode.ts` runs through
  `npm run test:cora-direct-mode` and through `test-cora-direct-mode-runs.cjs`,
  which the registry picks up.
- Each file runs as `node <file>` in its own process (and process group)
  with a 180 second timeout. It passes when it exits with code 0. A timeout
  kills the whole group, Electron and Chromium children included.
- Suites run in a pool of `CODARA_TEST_JOBS` processes, by default
  `min(4, cores - 2)`. The machine is shared with other agents, so the pool
  is sized for memory, not speed:
  - A file with a `// test-runner: heavy (why)` line never runs next to
    another heavy one. Tag a suite heavy when it launches Chromium or
    Electron, or when its process peaks above about 200 MB.
  - A file with a `// test-runner: timeout=600` line gets that many seconds
    instead of 180.
  - A file with a `// test-runner: serial (why)` line runs after the pool,
    with nothing else running. Today that is `test-cora-harness.mjs` (its
    timing checks), `test-app-exit-electron.cjs` (Chromium's exit time on a
    loaded macOS runner), `test-renderer-chunks.mjs` (a
    production Vite build, about 3 GB) and
    `test-clipboard-files.cjs` (the real macOS pasteboard through
    osascript, with the app's 3 s limit per call) and
    `test-diagnostics-hang-watchdog.cjs` (a busy loop's CPU share, and an
    inspector pause within 400 ms).
  - No suite starts while `MemAvailable` is below `CODARA_TEST_MIN_FREE_MB`
    (default 2048) and another suite is still running.
  - Each suite gets its own empty `TMPDIR`, removed when it finishes, so
    suites that write fixed names under `os.tmpdir()` cannot collide. Do not
    write fixed paths anywhere else (the repository, `node_modules/.cache`)
    without a name unique to the suite.
  - Durations are kept in `node_modules/.cache/codara-tests/timings.json`,
    and the next run starts the longest suites first.
  - A file with a `// test-runner: built` line reads `out/`, so CI runs it on
    the machine that builds. A file with a `// test-runner: once` line is slow
    and gives the same answer on every system: CI runs it on Linux only.
  - `CODARA_TEST_PART` picks a part (`once`, `serial`, `pool` or `system`) and
    `CODARA_TEST_SHARD=k/n` one of n shares of it. The top of
    `run-all-tests.cjs` says what each holds. A suite over about 10 seconds on
    CI belongs in its `SLOW_SUITES`, which keeps the shares even.
  - `CODARA_TEST_BUDGET_SECONDS=900` stops the run once it has taken that
    long and fails it, naming the suites it stopped and the ones that never
    started. CI sets one so a slow suite fails with that message instead of
    hitting the job timeout.
- The whole run peaks at about 2.5 GB, almost all of it from the two serial
  suites. Keep a new suite well under that, or tag it.
- The runner prints `ok` or `FAIL` for each file as it finishes, then a pass
  count, the 15 slowest suites, then the last 6000 characters of each
  failure's output, in name order. It exits with code 1 if any file failed.
  On GitHub Actions it also writes the slowest suites to the job summary.
- Never wait on real time in a suite. Code that runs on timers (quiet
  windows, sweeps, retries) can run on `scripts/fake-clock.cjs`: install it
  before loading the bundle and call `await clock.advance(ms)` where the
  suite would sleep. `test-terminal-agent-notify.cjs` is the example; it
  went from 157 s to under a second.
- Never pick a port with `listen(0)`, close it, and hand the number on: the
  OS may give it to an outgoing connection before anything binds it. Start a
  server you own on port 0 and read its port; for a child process or a port
  list, use `unusedPort()` from `scripts/unused-port.cjs`.

### Pool-safe suites

CI runs on 3-core macOS runners, some suites two at a time, so every
suite gets less CPU than on your machine, and how much less changes from run
to run. A suite that passes alone can fail there. Rules:

- Wait for a state, not for a time. Poll for the file, the message or the
  run status the next step needs; a deadline on that poll only bounds a hang,
  so make it generous (20 s), never tight (`waitUntil` in `wait-until.cjs`
  does this). A fixed sleep is only right to show that nothing happens. Waiting until "something started"
  is not waiting until it settled: `test-run-message-scrub.cjs` sent its next
  message while the previous turn was still running, and it was queued.
- Time a wait between two events the code under test causes (two requests
  to a stub, a request and the exit), never across a whole child process:
  Node's startup alone takes seconds on a busy runner, which fails an upper
  bound and lets a lower bound pass with no wait at all.
  `test-cora-harness.mjs` times retries by the stub's request times
  (`stub.requests[i].at`).
- A fixed sleep does not order your code against a timer in the code under
  test: on a busy CPU both come due in the same turn of the loop.
  `test-diagnostics-records.cjs` waits for a window boundary before it stalls
  the loop.
- Listen on port 0 and write under `os.tmpdir()` (the runner gives each
  suite its own). `test-pool-safe-suites.cjs` reads every suite and the
  helper modules it loads from `scripts/`, and fails on `listen()` with a
  number or a constant set to one, and on a write call whose path starts
  with a literal `/tmp` (directly or through `path.join` or
  `path.resolve`). It cannot see a path built any other way.
- To reproduce CI, slow the suite, not the machine: on Linux
  `CODARA_TEST_JOBS=2 systemd-run --user --scope -p CPUQuota=100% npm test -- <regex>`
  runs the matching suites two at a time on one core.

The Playwright specs are separate. They live in `tests/e2e/`:

```sh
npm run test:e2e                                  # build, then every spec
npm run build && npx playwright test tests/e2e/tab-reorder.spec.ts
SPARK_E2E_BACKGROUND=0 npx playwright test ...    # show the app window
```

Take pictures of the app with `takeScreenshot` from `tests/e2e/screenshot.ts`.
Chromium refuses a capture until the window has painted its first frame; the
helper waits that out and passes every other error on (`test-e2e-screenshot`).

By default (`SPARK_E2E_BACKGROUND=1`) the test app stays off your desktop:
on Linux the Playwright runner and `npm test` start a private Xvfb display
and every test window opens there (`scripts/virtual-display.cjs`; install it
with `sudo apt install xvfb`, or point `CODARA_XVFB` at an Xvfb binary). On
macOS and Windows the window is transparent and inactive. The app plays no
sounds and raises no OS notifications: it builds each one without showing
it and lists it in main as `globalThis.__codaraNativeNotifications`, where a
spec can fire its click. Native dialogs answer as cancelled and links, files
and folders open nothing outside the app, unless a spec replaces the method.
A throwaway script that launches
Electron itself should call `keepTestAppOffDesktop()` from that module first.
When no private display can be started on a Linux desktop, Playwright and
anything else that opens app windows refuse to start instead of showing
them; `npm test` still runs the suites that open no window. CI,
`CODARA_TEST_ALLOW_VISIBLE=1` or `SPARK_E2E_BACKGROUND=0` lets the windows
show. A display number whose Xvfb is gone (its lock file names a dead PID,
nobody listens on its socket) is reused rather than counted as taken.

`playwright.config.ts` runs one spec at a time, and each spec boots a real
Electron app. The config also removes the Codara variables a Studio pane
exports, such as `SPARK_PANE_ID`, the agent socket and `CODARA_HOME_DIR`, so
a test run started inside Studio does not talk to the live app.

## Suites with extra needs

Most suites need only `npm install`. These are the exceptions:

| Need | Suites | Notes |
|---|---|---|
| A build in `out/` | `test-agent-socket.cjs`, `test-app-exit-electron.cjs` | Launches `out/main/index.js` under Electron with a temporary home. Run `npm run build` (which runs `electron-vite build` with a 4 GB heap) first. Without a build the app never writes its handshake file and the suite fails. |
| The Electron binary | `test-agent-socket.cjs`, `test-trusted-sender.cjs` | Both boot a headless Electron from `node_modules`. |
| `dbus-daemon`, `libnotify4`, `python3-gi`, Xvfb (Linux) | `test-notify-linux-click.cjs` | Runs a private bus with a fake notification server. Prints SKIP without them, and fails on CI. |
| Playwright's Chromium | `test-csv-preview-ui.cjs`, `test-browser-awkward-pages.cjs`, `test-editor-open-mode-ui.cjs`, `test-browser-cdp-session.cjs`, `test-browser-screenshot-locator.cjs`, `test-browser-devtools.cjs`, `test-browser-cdp-access.cjs`, `test-browser-insight.cjs`, `test-browser-capture-chromium.cjs`, `test-preview-waits.cjs`, `test-preview-dialogs.cjs`, `test-preview-find-outline.cjs`, `test-preview-console-filter.cjs`, `test-studio-csp.cjs`, `test-browser-code.cjs`, `test-git-read-pacing.cjs`, `test-git-panel-repo-switch.cjs`, `test-explorer-keyboard-ui.cjs`, `test-source-control-keyboard-ui.cjs` | Install it with `npx playwright install chromium`. Without it they print SKIP for the real-page checks. |
| Real `git` | `test-worktrees.cjs`, `test-agent-worktrees.cjs`, `test-agent-worktree-base.cjs`, `test-agent-worktree-differential.cjs`, `test-worktree-cleanup.cjs`, `test-worktree-cleanup-agent.cjs`, `test-worktree-setup.cjs`, `test-worktree-share.cjs`, `test-git-auto-fetch-git.cjs`, `test-dev-update-hint.cjs`, `test-git-optional-locks.cjs`, `test-git-stash.cjs`, `test-github-pull-request-git.cjs`, `test-result-manifest.cjs`, `test-worker-diff.cjs`, `test-browser-storage-boundary.cjs`, `test-git-checkout-remote.cjs`, `test-rail-discovery-reads.cjs` | Most create throwaway repositories in a temp dir. `test-browser-storage-boundary.cjs` runs `git ls-files` on this checkout, so it needs a git clone. |
| POSIX tools | `test-owned-process-tree-descendants.cjs` (needs `ps`), `test-pty-inherited-env.cjs` (skips its zsh probes without `/bin/zsh`), `test-ssh-keys.cjs` (skips key generation without `ssh-keygen`) | On Windows they run a reduced set of checks. |
| A `codara-mobile` checkout next to this repo | `test-cora-history-interop.cjs`, `test-cora-run-interop.cjs`, and some checks in `test-remote-access.cjs` | They print `SKIP` when the sibling repo is missing, as on CI. |

CI (`.github/workflows/ci.yml`, pull requests into `main` and pushes to it)
runs the suites on four macOS machines, `test (macOS 1/4)` to `4/4`
(`CODARA_TEST_PART=system`), one suite at a time except the ones that mostly
wait for git (`PAIRED_SUITES`). The last machine also has the serial suites and
those that read `out/`, so only that one builds. The typechecks and the `once`
suites run on Linux. The required `test` check passes only when all of them do.
A push to `main` skips them when `ci-tested-tree.cjs` finds that its pull
request passed `test` on the same git tree; a direct push, a stale branch or a
failed lookup runs them. A pull request that changes only documentation
(`ci-docs-only.cjs`) runs the typechecks and the suites that read it, and both
required checks still report. Release calls this same workflow before building
the signed packages and always runs everything.

`.github/workflows/ci-linux.yml` runs the suites under Xvfb in
three pool shards and a serial part, without the typechecks and the `once`
suites. Two more Linux runners run Playwright in parallel.
One runs smoke and hibernation specs, the other tests the Firefox extension
on the current and ESR releases. `test-linux` requires all six jobs.

## Isolation: suites leave your real data alone

- Suites create their own directories with
  `fs.mkdtempSync(path.join(os.tmpdir(), ...))`. They point `CODARA_HOME_DIR`
  (and, where it matters, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME` or
  `HOME`) at those directories, so your `~/.codarastudio`, `~/.claude`,
  `~/.codex`, `~/.grok` and `~/.pi` are left alone. `test-hook-installer.cjs`
  even fails if your real `~/.claude/settings.json` changed during its run,
  and `test-codex-notify.cjs` does the same for `~/.codex/config.toml`.
- Suites that go through Claude Code's credential store set
  `CODARA_DISABLE_KEYCHAIN=1`. This is a test seam in
  `src/main/orchestration/claude-cli-credentials.ts`: with it set, the real
  credential backend never runs `/usr/bin/security`, so no macOS Keychain
  item is read or written. These suites use it: `test-anthropic-accounts`,
  `test-anthropic-account-identity`, `test-anthropic-credential-mirror`,
  `test-account-tombstones`, `test-accounts-no-global-writes`,
  `test-accounts-v2-migration`, `test-cli-account-homes`,
  `test-claude-cli-account-profiles`, `test-claude-cli-credentials`,
  `test-claude-cli-live-login`, `test-claude-login-keeper`,
  `test-pi-subscription-refresh` and `test-unified-account-migration`. A new
  suite that reaches that module
  must set it too. The same variable keeps `storage.ts` from encrypting the
  OpenRouter key with Electron `safeStorage`, which uses the Keychain;
  `test-storage-openrouter-key` replaces `safeStorage` with a fake keyring
  instead, and Playwright specs that save a key set the variable.
- A shell inside a Studio pane exports Codara variables (`SPARK_PANE_ID`,
  `SPARK_HOME_DIR`, and so on). Suites that could pick them up set their own
  values or delete them. If a suite behaves differently inside Studio than in
  a plain terminal, suspect a variable it inherited.

## How a suite is put together

There is no test framework. Each suite is a plain Node script that prints a
line for each check and exits with a non-zero code on failure. A few use
`node:test`. The common patterns:

- **esbuild bundle of the real module** (about 200 suites). The suite
  bundles one TypeScript file from `src/` into a temporary CommonJS file. A
  small plugin maps `@shared/*` to `src/shared/`, and `electron` or heavy
  sibling modules are replaced with stubs. The suite then calls the module
  directly. `test-notify-policy.cjs` is a short example to copy.
- **Transpile a single file** with `typescript.transpileModule`, for example
  `test-pi-runtime.cjs`.
- **Structural checks**: read the source as text and check wiring that cannot
  run under Node. For example, `test-ipc-gate-default.cjs` checks that every
  `ipcMain.handle` goes through the trusted-sender gate.
- **Real processes**: `test-agent-socket.cjs`, `test-app-exit-electron.cjs`
  and `test-trusted-sender.cjs` start Electron. `remote-access-e2e.mjs` starts the real remote-access
  service.

To add a suite:

1. Name it `scripts/test-<area>-<subject>.cjs` and reuse an area prefix from
   the index below, so `npm test -- <area>` finds it.
2. Copy the harness of a neighbor in the same area.
3. Use temp directories only, and set `CODARA_DISABLE_KEYCHAIN=1` if the code
   under test can reach Claude's credential store.
4. Make it finish well under 180 seconds.
5. Say at the top of the file what it guards and why. Most suites start with
   such a comment, often naming the bug that led to the suite.

## Index of suites by area

The groups follow file-name prefixes, and rows name the source files the
suites cover where that helps. The same prefix works as a filter:
`npm test -- github-` runs the whole GitHub group.

### Cora runs (the run store and the manager)

Most of these load `src/main/orchestration/run-store.ts` or a module it
calls.

| Suites | Covers |
|---|---|
| `test-step-lifecycle`, `test-user-message-resume`, `test-queued-messages`, `test-conversation-rewind`, `test-keyed-task-queue` | Step and run lifecycle, messages sent while a turn is running, rewind. |
| `test-cora-stuck-turns` | Chats that used to end stuck or aborted, on the real run-store, Pi backend and RPC client with a fake Pi process and the fake clock: a message sent mid-turn, Send now in a direct chat, Pi refusing a prompt as already processing, and a worker wait whose result never comes back. |
| `test-followup-rehoming`, `test-force-pause-resume`, `test-run-resume-guard`, `test-run-recovery-contracts`, `test-wedged-run-recovery`, `test-late-failure-preservation`, `test-manager-turn-recovery` | Regression cases, most from real runs (the file header names the run id): pause, resume, stuck runs, late failures. |
| `test-manager-turn-policy`, `test-manager-call-settlement`, `test-manager-prompt-cache`, `test-manager-playbooks`, `test-run-manager-session-cleanup`, `test-run-runtime-shutdown` | The manager turn: failure policy, settling tool calls, prompt-cache layout, the playbooks in the system prompt, cleanup. |
| `test-completion-tail`, `test-codara-complete-application`, `test-result-manifest`, `test-run-questions`, `test-autonomous-question-policy`, `test-manual-review` | Completion and results: the `codara_complete` outbox, the result manifest, questions to the user. |
| `test-lifecycle-events`, `test-buffered-events`, `test-run-store-delete-misnamed-folder` | The event journal (`event-log.ts`), run deletion and retention. |
| `test-agent-liveness`, `test-orchestration-timeout-margin`, `test-failure-taxonomy` | Liveness timers, deadlines between the MCP client and the socket, classifying worker failures. |
| `test-direct-conversation`, `test-cora-evidence-rules`, `test-prompt-punctuation`, `test-autocompaction`, `test-cora-model-preference`, `test-gpt56-catalog` | Direct conversations, prompt rules, compaction, model order and fallback, the model catalog. |

### Workers

| Suites | Covers |
|---|---|
| `test-worker-*` (access, cleanup-safety, diff, independence, model-hint, pane-harness-gate, prompt-budget, session-memory-options, session-reuse, sessions) | Worker prompts, tool access, sessions, diffs, and the pane a worker runs in. |
| `test-worker-feed`, `test-worker-feed-session` | A worker's own conversation as records (`src/shared/worker-feed.ts`, `worker-feed.ts`): bounds, the cap, the file read back after a restart, and the real run-store writing it from a scripted Pi session, with a message sent to the running worker. |
| `test-spawn-batch-guard`, `test-parallel-wave`, `test-autopilot-wave`, `test-peer-comms-opt-in`, `test-verifier-scoping`, `test-direct-worker` | How workers are batched and scheduled (`src/shared/parallel-wave.ts`, `autopilot-wave.ts`), and verifiers. |
| `test-agent-session-chats` | Sessions that run in Chat without a tab (`agent-session-chats.ts`): the answer and its delivery, questions, follow-ups by agent and user, stop, close, idle, a restart mid-turn, limits and folder trust, with a fake agent. |
| `test-agent-sessions` | Sessions one agent starts for another (`agent-sessions.ts`, `src/shared/agent-sessions.ts`): statuses, the live cap, waits, the launch command, and a brief passed whole through real bash, sh and zsh. |
| `test-agent-terminal-cleanup`, `test-agent-terminal-lifecycle`, `test-agent-terminal-placement` | Terminals that agents open (`agent-terminal-registry.ts`, `agent-terminal-lifecycle.ts`). |

### Pi runtime, the Cora extension and subscriptions

| Suites | Covers |
|---|---|
| `test-pi-runtime`, `test-pi-direct-chat-launch`, `test-pi-backend-session-lifecycle`, `test-pi-rpc-client`, `test-pi-turn`, `test-pi-turn-cost`, `test-pi-mcp-config`, `test-pi-commit-message` | Starting Pi (`pi-runtime.ts`, `pi-runtime-electron.ts`), the RPC client, turns and their cost, the MCP bridge config, what a direct chat gets that a delegated worker does not. |
| `test-cora-harness` | The standalone `cora` CLI end to end: a real child process against the stub model in `cora-stub-model.mjs`, in a throwaway HOME, with non-loopback network blocked. Exit codes, retries, resume, token refresh rules, MCP, and the terminal interface. |
| `test-pi-cora-extension`, `test-pi-cora-abandonable-wait`, `test-repeat-guard`, `test-deep-search` | The Pi extension in `resources/pi-cora/`. |
| `test-pi-manager-compaction`, `test-pi-worker-compaction`, `test-pi-manager-compaction-integration.mjs`, `test-pi-worker-compaction-integration.mjs` | Context compaction for the manager and for workers, including the mid-turn pause and the summary recovery ladder. |
| `test-pi-fast-mode-fallback-integration.mjs` (with the fast-mode block in `test-pi-cora-extension`) | Fast mode for the manager and workers, Codex only: request shaping per provider (Claude never runs fast), and the standard-speed fallback through a real offline Pi session. |
| `test-compaction-ledger`, `test-conversation-compaction`, `test-autocompact-limits` | The durable ledger re-injected after each compaction, the run store's conversation cutover, and the owner's auto-compact limit per model and per launch (Pi, Codex, Claude). |
| `test-compaction-eval.mjs` | Offline evaluation: replays 240-tool-call runs through a real Pi session with a lossy, a recorded real-style and a failing summarizer, and checks that facts survive 1, 3 and 6+ compactions within the limit. Variants cover a long opening request, a run that resumes after a conversation cutover, and a huge tool output the model must read before it is compacted. `--verbose` prints every compaction. |
| `test-pi-worker-harness-gate`, `test-pi-worker-providers` | Which providers workers may run on. |
| `test-pi-account-*` (auth-store, execution, profiles, router, settings-surface), `test-pi-subscription-refresh`, `test-pi-subscription-usage-profiles`, `test-pi-usage-applicability`, `test-subscription-headroom`, `test-usage-windows`, `test-pi-oauth-branding`, `test-openrouter-cora` | Cora's side of each account: sign-in, token refresh, usage limits, routing across subscriptions. |

### Accounts (the CLI side, the mirror, the keeper)

| Suites | Covers |
|---|---|
| `test-session-accounts` | Antigravity sign-in and quota parsing, isolated Pi logins and restoring another provider's session with the pinned CLI in offline mode. |
| `test-pi-providers` | Native Pi's custom providers in a temporary home. A loopback server lists models, the offline Pi runtime reads additions, and file checks cover confirmation, backups, stale edits, and other CLIs' protected homes. |
| `test-accounts-no-global-writes`, `test-outside-write-guard`, `test-system-cli-login`, `test-cli-account-homes` | The user's CLI homes stay untouched: a whole account lifecycle leaves them byte-identical, every write helper refuses them, the System login is read for its identity only, and managed homes link only allowlisted shared state. |
| `test-claude-cli-live-login`, `test-claude-login-keeper`, `test-claude-cli-credentials`, `test-claude-cli-account-profiles`, `test-claude-cli-profile-execution`, `test-transcript-repair` | Claude Code accounts: Codara's live slot and the saved logins, the one refresher, the Keychain or file credential store. |
| `test-codex-cli-*` (account-profiles, profile-execution), `test-codex-accounts`, `test-codex-credential-codec`, `test-codex-home-routing`, `test-native-codex-profile-runtime` | Codex accounts: one `CODEX_HOME` per managed account, converting credentials, restored panes of a deleted account. |
| `test-grok-accounts`, `test-grok-credential-codec` | Grok accounts: one `GROK_HOME` per managed account, with shared state linked to the user's home. |
| `test-anthropic-*` (accounts, account-identity, credential-mirror), `test-account-tombstones`, `test-accounts-v2-migration`, `test-unified-account-migration`, `test-account-selection-lock` | `unified-accounts.ts`, `credential-mirror.ts`, deletes that stay deleted, the v1 to v2 migration, the startup pass, and the lock that makes switches take turns across processes. |
| `test-native-cli-*` (accounts, account-wiring, process-shutdown, shell-defaults, terminal-removal), `test-active-cli-env-pointer`, `test-shell-integration-active-env`, `test-cli-custom-homes`, `test-login-return-focus` | How terminals follow the Active account, custom CLI homes, and returning to the app after a browser sign-in. |

### Cora memory and profiles

`test-cora-memory`, `test-cora-profiles`, `test-cora-profile-subscriptions`,
`test-workspace-lessons`, `test-outcome-memory`: `cora-memory.ts`,
`cora-profiles.ts`, `workspace-lessons.ts`, `src/shared/outcome-memory.ts`.
`test-memory-items`, `test-memory-signals`, `test-memory-learning`: learned
memory (`memory-items.ts`, `memory-signals.ts`, `memory-learning.ts`,
`src/shared/memory-items.ts`). `test-cora-memory-eval` (also
`npm run eval:memory`) replays seeded multi-session chats through capture and
prints retrieval metrics for the prompts that follow; no model or network.
`test-unstarted-run-profile` covers the profile a board-minted chat takes on
its first send (`run-store.ts`).

### Chat drivers (structured chat with an agent's own CLI)

| Suites | Covers |
|---|---|
| `test-chat-driver-acp.mjs` | `chat-engine/acp/` and the Grok, Antigravity and Oh My Pi drivers on it, against the scripted agent in `chat-driver-fake-acp.mjs`: approvals, questions, plans, stop, steer, crash, resume, branch, rewind, unknown and malformed updates, and a close that waits for the whole process tree. |
| `test-chat-subagents-acp.mjs` | What a Chat shows of the subagents of Grok, Antigravity and Oh My Pi, from traffic recorded from the real agents (`chat-driver-fake-subagents.mjs`): parallel, nested and background ones, their questions, failure, stop, and a resume. |
| `test-chat-driver-pi.mjs` | The same for `chat-engine/pi/` against `chat-driver-fake-pi.mjs`, with its permission extension and the dialogs of the user's own extensions. |

`node scripts/smoke-chat-drivers.mjs` drives the real `grok` and `agy` through
the same drivers (`pi=/path` and `omp=/path` add those), in a throwaway HOME
with a model server on this machine. It needs no account. It also continues
each conversation with the CLI's own terminal command and reads it back.

### The board

| Suites | Covers |
|---|---|
| `test-board-store`, `test-board-agent-writes`, `test-user-intent` | The board of each chat (`board-store.ts`), and that its note never reads as the user's own words (`user-intent.ts`). |

### Chat engine

| Suites | Covers |
|---|---|
| `test-claude-chat-driver` | The Claude driver (`main/chat-engine/claude/`) against recorded exchanges with a real Claude Code in `fixtures/claude-chat/`: turns, approvals, questions, plans, stop and steer, background work, MCP Apps, errors, commands and a crash. Also saved conversations, copies, launch flags, and that no second copy of Claude Code is installed. `record-claude-chat-fixtures.cjs` records them again with the installed `claude`, a made-up key and a local fake API. |

### Terminals and agent detection

| Suites | Covers |
|---|---|
| `test-pty-inherited-env`, `test-npm-run-script-env`, `test-pty-agent-socket-env`, `test-pty-render-backpressure`, `test-pty-spawn-serialization`, `test-pty-account-reattach`, `test-posix-pty-tree-cleanup`, `test-owned-process-tree-descendants` | `pty-manager.ts`: the environment given to a pane (no agent-socket token, only its own `pane.open` token), backpressure, a keystroke's echo leaving ahead of the 16 ms batch, spawning, re-attaching a live pane whatever account its caller recorded, cleaning up child processes. |
| `test-terminal-agent-notify`, `test-terminal-agent-notify-pi`, `test-antigravity-cli`, `test-terminal-agent-readiness`, `test-terminal-agent-state-renderer`, `test-agent-patterns`, `test-codex-terminal-screen`, `test-codex-notify` | Telling that an agent in a pane is running, blocked or idle, and when its turn ends (`terminal-agent-notify.ts`, `src/shared/agent-patterns.ts`, the Codex notify installer and session-file tail). |
| `test-tmux` | tmux in a pane (`src/main/tmux.ts`, `src/shared/tmux.ts`) against a tmux server of its own: the sessions the menus list, the command that attaches (features told on the command line, exact session names), what a client shows, which clients show a pane, a session that is gone, and the target a saved layout keeps. The server parts are skipped without tmux. |
| `test-terminal-notify-traffic` | One live status listener for mounted terminals and their mirrors, recovery of silent panes, late replies after an exit or unmount, and workspace registration on changes, retries and activation. |
| `test-agent-session-names` | Session names in the rail's Agents list (`src/shared/agent-session-name.ts`): the order of a name's sources, a default tab name that loses to any real one, a name that never falls back to a worse source, the line under it (Asks, Working, the last report, the branch when nothing is known) and its clipping; main's title cache (`agent-session-titles.ts`) and `readTranscriptTitles`: no read on an activity read, a read when a turn ends, only appended bytes after the first, title records only. |
| `test-agent-board` | The rail's Agents view: which group every terminal agent and Cora chat lands in and in what order (`src/shared/agent-board.ts`), the layout panes it counts and the cards it keeps unchanged, the remembered switch, and the per-pane prompt, tool, question and last message main's notifier records for it, from hooks and OSC 7501. |
| `test-terminal-redraw`, `test-terminal-scrollback`, `test-terminal-viewport`, `test-terminal-wake-recovery`, `test-terminal-workspace-memory` | Terminal rendering in the renderer: redraw, scrollback, viewport, recovery after sleep, memory limits. |
| `test-terminal-alt-arrows` | The bytes Alt+arrow sends to a shell on macOS and elsewhere (`altArrows.ts`), which xterm 6 no longer maps to a word jump. |
| `test-terminal-dispose-leaks` | Closing a terminal: `forgetTerminalSessionMemory` drops the pane's buffer snapshot so it no longer holds one of the 16 snapshot slots a hidden workspace needs. |
| `test-terminal-replay-slices` | A hidden pane's backlog written to xterm in 128 KB slices (`writeSlices.ts`): main still delivers every byte in order through pause, resume, kill, hibernate, close and a window transfer, and holds at most a backlog for a window that stopped answering; on headless xterm the sliced pane draws the same screen as one write, and a remount while slices are still queued (an OSC string across a slice edge, more than the snapshot's 1 MB of pending bytes, a split line, random output) ends on the screen one write leaves, because the unmount drains xterm's queue first; the drain works on both xterm builds. Then thousands of tiny chunks under a cap of a few hundred bytes: the backlog (`chunk-fifo.ts`) holds what a plain array trimmed from the front would, through pause, resume, snapshot, `sleepOutput` and every reset, without shifting an array. `PTY_MANAGER_TS=<path>` runs the main schedules against another `pty-manager.ts`, `WRITE_SLICES_TS=<path>` the renderer part against another `writeSlices.ts`. |
| `test-terminal-scrollback-default` | The scrollback default (`terminalScrollbackLineLimitDefault` in `src/shared/types.ts`, read by `storage.ts` with a stand-in for `os.totalmem()`): 3,000 lines, 2,000 at 8 GB of memory or less, a stored number kept exactly, and the machine's default never written to the settings file. |
| `test-session-registry`, `test-session-restore`, `test-resume-matrix`, `test-resume-policy`, `test-boot-resume-queue`, `test-codex-session-tracker`, `test-pi-session-tracker`, `test-grok-sessions`, `test-manual-agent-startup`, `test-pane-format` | Finding agent sessions and resuming them after a restart. |
| `test-claude-pretrust` | Claude Code's folder trust for the panes Codara opens (`claude-pretrust.ts`): the folder Claude Code records trust under (physical repository or worktree root), only workspaces and Codara worktrees in scope and never pull-request code, a nested repository or submodule, the home folder or anything above it, the record added under Claude Code's lock with every other key kept and never a missing file created, Codara's list of what it trusted that claude-follow leaves out of the user's `.claude.json` (with no readable list, no folder trust goes there at all), and a failed or slow write that never holds a launch. |
| `test-session-search` | Agent session search (`src/main/session-search/`): the Claude, Codex, Grok and Pi transcript parsers and Antigravity summary reader on fixtures (prose kept, tool output and injected context left out), the SQLite index's first build, appends read from where the last pass stopped, rewrites, removed files, unreadable folders, copies counted once, agents left out, a pass cut short, scope filters, highlights, and the resume command and workspace a found session opens in. |
| `test-session-search-kept` | Keep sessions the agent removed: off, a deleted transcript leaves the index; on, it stays as a kept copy that search finds and the transcript view reads (sessions already gone when the setting is turned on included); an unreadable folder drops nothing, agents taken out still leave, a transcript that comes back replaces its copy, Rebuild and a schema change carry kept copies (schema 2 migrates in place), the file stays 0600, and Forget leaves the text nowhere in the file or its WAL. |
| `test-session-search-typos` | A search that finds nothing because of a typo (`correctQuery` in `session-index.ts`, `sessionTermNeighbours` in `src/shared/session-search.ts`), on a fixture index: a transposed, missing or wrong letter finds the right sessions and names the replaced word; only the unknown word of several is replaced; a replacement is a word the searched folders hold; a search with results is never changed; a word with no close match says so; Cyrillic and Greek words fold as the index folds them; the `codara_session_search` handler names the replacement. |
| `test-terminal-scrollback-store` | Each pane's output kept across restarts (`terminal-scrollback-store.ts`, `terminal-scrollback-render.ts`, with the real `@xterm/headless`): the replayed text holds only text, colors and line breaks; folding old bytes keeps screen, cursor and history; endless footer repaints cannot push history out; 0600 files, debounced saves, per-pane and total limits, deletion on close, age and setting off; a replay until the pane's process starts, never over a live PTY. |
| `test-terminal-scrollback-writes` | How often and how much that store writes, in virtual time: 10 s after a pane goes quiet and at most 60 s after its first unsaved byte, at once when the pane hides, its process exits or the app quits; saves append what was printed since the last one and restore the same text as a whole rewrite. `node scripts/measure-terminal-scrollback-writes.cjs [ref]` (not in the registry) compares the bytes written over 2 minutes with the store at an older commit. |
| `test-quit-guard` | What a quit or an update restart would cut off (`quit-guard.ts`, `terminalAgentsMidTurn`): terminal agents mid-turn or waiting inside a turn, the quit prompt's wording, and the update restart that waits, restarts on its own after the settle window, on Restart now, or not at all after Don't restart yet. |
| `test-chat-handoff-switch`, `test-chat-handoff-main`, `test-chat-handoff-tabs` | Moving a session between Chat (the chat engine) and Terminal in one pane: the switch against a fake engine and terminal that fail the suite if both ever own the session (a turn running, background work, queued messages, each side failing to close or open, double clicks, a pane closed mid-switch, a window reload, idle chats sleeping), the terminal's stop confirmed through the process list and what it asks about first, the flags a chat's settings become and that main accepts, and an engine chat across persist, hydration and a quit mid-switch. `chat-handoff.spec.ts` drives the same switch in the real app; `chat-handoff-real.spec.ts` does it with the installed Codex and Claude against local fake models, only with `CODARA_E2E_REAL_AGENTS=1`. |
| `test-chat-identity` | Who calls Studio's tools from an agent in Chat, for each of the six agents: the caller must descend from the chat's own process, its runtime and session are the engine's, and an outside process, a leftover of the pane's old terminal or last chat, and a nested agent are refused. Uses `chat-studio-harness.cjs`. |
| `test-chat-child-permission` | An agent a chat starts never does more without asking than the chat (`src/shared/agent-permission.ts`): each mode's limit, launch and resume lines, the pane after a relaunch, and the card for one that cannot ask. The real Claude and Codex are in `tests/e2e/chat-subagents-real.spec.ts`. |
| `test-inbox-waker` | An agent that could not be woken for a note is tried again a few times and when its state moves, never while it works or asks (`src/main/inbox-waker.ts`), and which tabs the user pointed an agent at (`src/main/pointed-agents.ts`). |
| `test-agent-task-queue` | What the user hands an open agent from Source Control goes in once, one at a time, when it waits at an empty prompt, and never to another agent in the same tab (`src/main/agent-task-queue.ts`). |
| `test-agent-resume` | A message starts an agent that sleeps once, however many arrive, and what its sender hears when it needs the user, stops or takes too long (`src/main/agent-resume.ts`). `tests/e2e/agent-wake.spec.ts` does it in the app, in Chat and in Terminal, and checks that no tab or focus moves. |
| `test-child-results` | A child's answer or question wakes its idle parent once, in Chat and in a terminal, and not a parent that waits for it or has read it (`src/main/child-results.ts`). |
| `test-chat-studio` | An agent in Chat as the rest of Studio sees it: rail state, one alert per event also when the CLI's own hooks, its notify program and a leftover terminal report the same turn, queued turns, stops, errors, crashes, a chat closed or replaced mid-turn, Catch-up's reports, session binding, titles, the quit prompt, inbox notices and what a phone reads and sends. `chat-studio-real.spec.ts` (opt-in, `CODARA_E2E_REAL_AGENTS=1`) checks alerts and the caller with the installed Claude, a throwaway home and a local model server. `chat-subagents-real.spec.ts` (same switch) has the installed Claude and Codex start each other from Chat. |
| `test-pty-quit-exits` | The last wait of a quit: every PTY's exit is reported before Electron tears Node down (panes closed just before the quit included), a process that ignores the hangup is killed halfway, and a PTY that never reports cannot hold the quit past the limit. |
| `test-agent-hibernation-policy`, `test-agent-hibernation-census`, `test-agent-hibernation-prompt-helpers`, `test-agent-hibernation-main`, `test-agent-sleep-summary`, `test-pty-hibernate` | Idle agents sleeping (agent hibernation): the setting, which panes are candidates (every pane but the one with the keyboard) and what a touch does to the idle clock, the notifier evidence and idle clock that must hold, the process census that keeps a pane with a dev server or a late child awake (POSIX and Windows listings, the Windows console-list answer, a prompt theme's own workers holding the terminal, proved on a real Linux terminal by `test-agent-hibernation-prompt-helpers`, Codara's own MCP server at any age, the one minute boot window, the Windows PowerShell tool shell, and real Windows trees in `scripts/fixtures/agent-hibernation`), a pane a phone has open, main's re-check and generation-fenced stop, the card's line read from the transcript (the session's name, its title, the agent's rail note, the last prompt), the output kept for the sleeping view, the sleeping record a reloaded window reads and that ends once the woken pane exits, a hibernated exit that raises no alert, and a sleeping pane across persist, hydration and the quit snapshot. `test-agent-delivery` covers the send refused for a sleeping pane, `test-studio-terminal-share` the phone check. |
| `test-chat-driver-codex` | The Codex chat driver (`src/main/chat-engine/codex/`) against `codex app-server` exchanges recorded from the real binary and played back by a child process (`scripts/fixtures/codex-chat/`): pictures, approvals, questions, plans, subagents, MCP tools and views, steering, stop, fast mode, limits, rewind, fork, a killed process and paged history. A request that differs from the recording fails. Also refused, unanswered and dropped messages, an open cancelled halfway, and the version check. |
| `test-chat-engine` | The chat engine (`src/main/chat-engine/`) against a scripted driver (`chat-engine-fake-driver.cjs`) on a fake clock: one chat per pane and one owner per session, double opens, every close race, crashes, the queue, uncertain delivery that is never repeated, steering, requests answered once, bounded history, visuals and MCP Apps. |
| `test-chat-auto-compact` | When Studio compacts a long chat (`chat-engine/auto-compact.ts`), on a fake clock: a quiet moment from 300k, the end of the turn from 350k, between two steps from 400k, and a started agent before its follow-up. |
| `test-chat-limit-waits` | A chat that continues when its usage limit resets (`chat-engine/limit-waits.ts`) on a fake clock: one timer, a restart and a sleep in between, never sent twice, what cancels it, a limit that is still reached, and that it keeps the computer awake like other waking agents. |
| `test-chat-continue-with` | A chat that goes on with another agent (`chat-engine/registry.ts` `continueWith`, `past.ts`) against scripted drivers and real files: the old agent stays until the new one runs, every refusal and failed start changes nothing, the hand-over note is sent once and as data, and what was said before stays in view after a restart, a rewind, a fork and the way back. |
| `test-chat-engine-children` | With real processes: a crashed agent's running command is ended, a daemon that had left its tree is not. |
| `test-chat-folder-trust` | Where Chat may start an agent: an unknown folder asks, the user's answer is kept in Studio's own record, and it covers no more than was asked. |
| `test-chat-engine-input` | The chat engine's edges: renderer input checks, the IPC channels, the private store for queues and visual positions, and the binary, account and environment an agent starts with. |
| `test-chat-visuals` | The cards `codara_present` shows: strict parsing with an error that names the field (`src/shared/chat-cards.ts`), copying as CSV, axis ticks, which picture files a card may name and the re-check when one is opened (`chat-visuals/images.ts`), and the store that keeps visuals with their session (`chat-visuals/visual-files.ts`): owner-only files, a session learned after the first card, a restart, strict ids, limits that empty closed sessions first and leave a title, damaged files. |
| `test-secret-request` | `codara_request_secret` from the socket handler to the env file (`src/main/secret-request/`): the value is in that one file and in no result, saved card, log, window message, notification or phone item; quoting a shell reads back, replace and add, skip, an agent that stops waiting, a failed write, files git tracks or would upload, links followed and links swapped after the card. |
| `test-chat-visuals-ui` | Every card in headless Chromium at 320 and 760 px in a dark and a light theme: nothing spills, chart values by arrow keys, table view, copying, full size and the focus it gives back, a gallery that asks for pictures by place, the comparison slider, one answer per choice, a diagram with an error, a visual no longer saved. `CARD_SHOTS=<folder>` saves a picture of each. |
| `test-chat-visual-html` | HTML visuals in Chat (`chat-visuals/html*.ts`, `src/shared/chat-html.ts`): refused viewport heights, local images inlined by their bytes, which files a page may come from, the theme and scripts put into it, its messages, pages that grow with their frame, the policies (also for a page still being written), and which addresses count as public. |
| `test-chat-visual-mcp-app` | MCP Apps in Chat (`src/shared/mcp-app.ts`, `chat-visuals/mcp-app.ts`): the host's side of the protocol with its limits, which domains and tools an app gets, which calls ask first, keeping an app, and what it tells the agent. `tests/e2e/chat-visual-frames.spec.ts` attacks both kinds of frame in Electron; `CODARA_VISUAL_SHOTS=<folder>` keeps its pictures. `chat-visual-studio.spec.ts` shows a page from an agent's pane in the built app. |
| `test-chat-engine-ui` | Chat's rules without React (`components/chat-engine/`): events before the open reply, one update for a burst of deltas, a reload after a gap, messages held while the agent starts, refused and uncertain sends, settings that go back, turns, folds and summaries, nested subagents, diffs, drafts, mentions, the command menu and MCP forms. |
| `test-chat-engine-browser` | The real Chat pane in headless Chromium against a scripted engine (`chat-engine-harness.cjs`): sending, queueing, steering and stopping, pictures, pickers, commands, approvals, questions, plans and forms by keyboard, following a stream, earlier history, message history, subagents, command output, the drawn cards with a choice that fails, reopening, and a measurement that a delta in a 500 item chat renders one turn and one block. `CODARA_CHAT_SHOTS=/some/dir node scripts/chat-engine-shots.cjs [filter]` (not in the registry) draws every state in light and dark, narrow and wide. |
| `test-pane-agent`, `test-pane-transcript-commands`, `test-pane-transcript-files` | What Studio reads from an agent in a terminal (`pane-agent.ts`, `pane-transcript*.ts`): its subagents and their replies, the inbox notice and a delegated task that never land in an unsent draft, a rewind done in the CLI, and the commands and changed files of each turn for Results and Catch-up. |
| `test-remote-agent-brief` | The Catch-up brief of an agent on an SSH host (`remote/agent-brief.ts`), read from its transcript there. |
| `test-results-drawer`, `test-recorded-diff` | The Results drawer in a real browser, and the diffs a transcript recorded. |
| `test-app-exit`, `test-app-exit-electron` | Quits nobody confirms (`app-exit.ts`): the dev launcher watch that quits once electron-vite is gone, SIGTERM, SIGINT and SIGHUP quitting without the live-work prompt (installed after Chromium's own handlers), and a new launch replacing an instance whose window cannot load while still only focusing a healthy one. Also the reason lines in main.log for every exit Studio makes itself and for a quit it did not start (Electron's own exit when the display server or session bus is lost), a window closed while not quitting, and a lock request Chromium held for seconds. The Electron suite drives all of it in the built app, including a private session bus that goes away and a lock holder that does not answer (Chromium kills it after 20 s). |
| `test-saved-notes` | The one-time copy of old Notebook notes to Markdown files (`src/main/saved-notes.ts`): nothing overwritten, nothing done without notes. |
| `test-gpu-drawing`, `test-gpu-drawing-main`, `test-preferences-load` | Drawing with the graphics card (`src/shared/gpu-drawing.ts`, and `src/main/gpu-drawing.ts` with a fake Electron app and a real state file): on only where Codara never turns it off, off by default on native Wayland, the Settings switch and the `CODARA_WAYLAND_HARDWARE_ACCELERATION` override in both directions, the marker a GPU crash or an unclean exit leaves (CPU drawing at the next start, the switch turned off, one notice, cleared by turning it on by hand), and the startup wiring in `index.ts` with the Vulkan blocks and ANGLE pin kept; early preference loads sharing one read, so turning the switch off at startup is never undone by a late read. |
| `test-dev-home` | Which data folder `npm run dev` uses (`dev-home.cjs`): its own by default, also from a Studio terminal; the real one with `--real-data`, `CODARA_DEV_REAL_DATA=1` or `.env.local`; a home named in the environment is kept. |
| `test-dev-log-filter` | The `npm run dev` launcher (`dev.cjs`) hides only Chromium's harmless "Frame latency is negative" stderr lines: the match, other ERROR lines kept, lines split across chunks. |
| `test-dev-switch` | `npm run dev -- --switch` (`dev-switch.cjs`): the ways to ask for it, a test Studio that inherits nothing from the open one, and finding or updating a branch or pull request without touching the checkout it is called from. |
| `test-clipboard-files` | Pasting files into a terminal on macOS. |
| `test-terminal-unicode-width` | Character widths (`src/shared/terminal-unicode.ts`): emoji and CJK take two cells and box drawing one in every pane, the headless screens in main (`codara_terminal_read`, the Codex mirror) wrap where the pane wraps, and file links (`file-link-provider.ts`) underline the right cells after wide characters. |
| `test-terminal-osc52` | OSC 52 copies from programs in a pane (`osc52.ts`, `terminalClipboard.ts`): parsing as tmux, Neovim and SSH send them, a size cap, clipboard reads never answered, the setting, replayed history, hidden panes and mirrors blocking copies, a burst collapsing to its last copy. |
| `test-terminal-xtversion` | The pane's answer to XTVERSION (`terminalVersion.ts`): CSI > q gets one reply naming xterm.js and its version, so Claude Code leaves a right-click paste to the pane instead of pasting a second time; other sequences, mirrors and replayed history get none. `tests/e2e/terminal-right-click-paste.spec.ts` covers the right-click end to end. |
| `test-terminal-context` | "Copy terminal context" (`terminalContext.ts`) and terminal link clicks (`terminalLinks.ts`): recent output read back as logical lines, the pasted block and its fence, a plain click opening the link menu, Ctrl or Cmd+click opening the link, and the menu rows per scheme. |
| `test-terminal-text` | Text Codara types into a terminal (`src/shared/terminal-text.ts`): a bracketed paste no text can end early, even with nested markers, page text without control characters, the worker prompt paste, and every paste writer using them. |
| `test-servers` | Dev servers, the status view and launch arguments (`src/main/servers/`): the keeper with real processes and fixture servers on free ports (never two copies, port conflicts named, env names without values, logs by cursor and to a file, stop, restart, exit codes, auto-start after a restart), the saved server named when a preview navigates to its down port, learning servers from pane output, adopted agent terminals, tool hellos, the per-runtime startup flags and `--chrome`, and `cora server`. |
| `test-shell-integration-agent-wrappers` | The `claude`, `codex`, `grok` and `pi` functions bash, zsh and PowerShell define in a pane, which add Codara's per-launch flags and the Startup flags from Settings. |

### Claude hooks, the MCP server and the agent socket

`test-hook-installer`, `test-hook-watcher-lifecycle`, `test-codara-studio-mcp`
(the tool list for each `SPARK_MCP_MODE`, protocol negotiation, offline and
error handling, cancellation), `test-agent-terminal-io` (terminal reads with a
cursor, screen rendering and `terminal.run` completion in
`agent-terminal-io.ts`), `test-standing-terminals` (what
`codara_spawn_terminals` opens), `test-builtin-mcp-opt-out`,
`test-builtin-mcp-ownership`, `test-grok-mcp-copy`, `test-omp-mcp`, `test-agent-sync-toml`
(Capability Center config reads and edits, sync scope, skills, the MCP
probe), `test-mcp-snippet-parse` (the Add server paste box),
`test-capability-center-ui`, `test-skill-import` (Add skill: writing,
folder, zip and git imports), `test-skill-updates` (where skills came from,
update checks against a local repository, update and rollback, CLI copies
only with the capability, Claude Code plugin skills),
`test-remote-capabilities`,
`test-agent-socket-capabilities`, `test-agent-socket-pane-open` (a pane's own
credential and `pane.open`: overlays over the calling pane, tabs beside it),
`test-shell-integration-codara-pane` (the `codara-pane` helper and the
`codara-pane` and `cora` wrappers written at boot), `test-mcp-tool-manifest`
(the tool module contract, module size budgets, the manifest against every
roster, worker fences for new tools), `test-agent-delivery` (sending to a
pane, a chat or the inbox, and `preview.inbox`), `test-workspace-status`
(workspace statuses and notes: the rules in `src/shared/workspace-status.ts`,
the store in `src/main/workspace-status/`, each agent's own note in
`agent-notes.ts`, and the `workspace.status` socket method that writes the
caller's own line), `test-agent-status` (each agent's line in the rail and the
workspace's summary line in `src/shared/agent-status.ts`, a focused tab
clearing done, and a closed pane taking its note along), `test-cos-task-store` (the
workspace task list in `src/main/cos/task-store.ts`: states, the gate-only
`done`, the log and `TASKS.md`, and `scrubSecrets`), `test-cos-verify-gate`
(`.codara/verify.json`, check selection and gate runs against a throwaway
repository), `test-cos-task-tools` (the `task.*` and `inbox.add` socket
methods), `test-run-message-scrub` (a key pasted into a Cora chat or an answer
never reaches run files or manager prompts), `test-agent-socket` (needs a
build).

### Preview browser

`test-preview-*` (auto-open, capture-paint, input-references, keyboard,
navigation, registry, workspace, tools-routing: every tool's socket method has
one handler, `chrome:` ids are gated, every tab tool has a Chrome handler and
results name the tab they acted on; point: the element probe behind
`codara_preview_inspect`, source maps, source files and the workspace search,
and crops), `test-browser-pane-webview-liveness`,
`test-browser-storage-boundary`, `test-guest-popups`, `test-browser-targets`
(tab ids and target backends), `test-browser-cdp-session` (the shared
DevTools protocol session and its console and network recorders),
`test-browser-screenshot-locator` (crop and scale math, saved files, and
selectors, boxes and names in a real page), `test-browser-devtools`
(network detail and HAR, emulation, site storage; parsing and bookkeeping
always, then against `tests/e2e/fixtures/devtools-site.cjs` in a real page)
and `test-browser-insight` (the audit and performance tools: contrast and WCAG
formatting, quality check thresholds, trace and heap snapshot summaries on
synthetic files, then axe, page checks, vitals, traced loads and interactions
and a heap snapshot against `scripts/fixtures/insight-pages.cjs`). The last
four run in Playwright's Chromium through `scripts/fixtures/cdp-chromium.cjs`
and print SKIP without it (only the real-page parts of `test-browser-devtools`
and `test-browser-insight` are skipped).
`test-browser-capture` covers the capture features without a browser (pixel
diff and regions, baselines on disk, the sizes sheet, the GIF encoder on its
worker thread, the recorder's sampling and limits), and
`test-browser-capture-chromium` runs them on a real page (element, full-page
and zoomed shots, a diff across a reload, sizes in light and dark,
recordings, and WebM when `ffmpeg` is installed); it prints SKIP without
Chromium too.

The agent's cursor and driving banner (`components/Preview/agent-presence/`):
`test-agent-presence` checks the glide (duration by distance, easing, the
curve), that an action waits for its cursor but never past the cap, Stop and
Undo per agent and tab, and the driver main stamps on every call.
`tests/e2e/agent-presence.spec.ts` drives a Claude Code pane's MCP server in
the built app: the cursor glides before the click lands, the banner names the
agent and its workspace, the agent's own screenshot has no cursor in it, and
Stop refuses its next calls until Undo. Run it with
`CODARA_PRESENCE_VIDEO=1` to film the glide and take stills from the private
X display with `ffmpeg` into `test-results/agent-presence/`.

The browser pane's toolbar and tabs view (`components/Preview/toolbar/`,
`components/Preview/tabs-memory/`): `test-browser-pane` checks when a tab may
sleep and why not (on screen, playing media, recording, downloading, edited,
recently used by an agent, its own session), when a hidden page is slowed, why
a page failed, what the recent pages keep, the saved idle time, the memory and "asleep
for" texts, the full screen steps of the button, F11 and Esc, and the address
bar's short forms (`5173`, `:3000/admin`). `tests/e2e/browser-pane-toolbar.spec.ts`
drives the built app: the View menu by keyboard, the Video or
GIF chooser, the tabs view with real memory, sleep and wake by hand and by an
agent call, the timer with a live video and a draft, full screen in the window and on
the display, Esc from the page, and the narrow toolbar. It saves screenshots
in both themes to `test-results/browser-pane/`.
`tests/e2e/browser-page-states.spec.ts` covers the empty tab, a failed and a
crashed page with their retry, and that a slept tab comes back with its
history and scroll position.
`test-browser-site-icons` covers the site icon on a browser tab: which addresses
are tried or refused, what a public page may not reach through it, the size
limits, the picture taken from an .ico, the plate, and the per-site store;
`tests/e2e/browser-site-icons.spec.ts` shows real ones from a made-up server in
both themes (`test-results/browser-site-icons/`).

What agents do on a page: `test-preview-key-chords` (chord notation, the case
and codes of chord keys, and which of the user's chords stay in the page),
`test-preview-waits` (codara_preview_wait_for: url, navigation, load,
networkidle, fresh elements, a quiet DOM, hot updates, timeout messages),
`test-preview-dialogs` (dialog policies and the guard that keeps a dialog
from freezing a call), `test-preview-find-outline` (find by description, link
targets and icon names in the outline) and `test-preview-console-filter`.
All but the first drive a real Chromium through
`scripts/fixtures/browser-page-target.cjs`, which wraps a page as a
BrowserTarget with the tab recorders running. `test-studio-csp` checks the
Content-Security-Policy of Codara's own window through Vite's dev transform
and in Chromium; `tests/e2e/preview-agent-input.spec.ts` covers all of it in
the built app over the socket, the stdio MCP server and `cora tool`, and
`tests/e2e/preview-hot-reload.spec.ts` runs hot reload waits against a real
Vite dev server.

Browser code mode (`codara_browser_use`, `src/main/browser/code/`):
`test-browser-code` checks the snippet transform (persistent declarations,
top-level await, syntax errors with line and column), the QuickJS kernel as a
sandbox (no require, process, fetch, import or host functions; an endless
loop is interrupted and the session lives on; a timeout keeps the bindings;
late calls are refused), the session lifecycle (reset, isolation, the
dead-owner and idle sweep, six images per call) and Playwright-style locators
driving a login form, a table and a settings form on a real Chromium page.
`test-cdp-crashed-page` checks in Electron that resizing a tab whose page
crashed fails with a message instead of closing the app.
`test-browser-cdp-access` checks the DevTools allowlist
(`src/main/browser/cdp-policy.ts`: what reaches past the tab or the machine
is refused, navigation stays on http and https) and drives `tab.cdp` and
`tab.network` on a real Chromium page: commands, refusals as BrowserErrors,
`Network.disable` leaving the recorder running, a Debugger that never pauses,
subscriptions that belong to their caller, big results saved to a file, and
redacted sign-in headers on a Chrome tab.
`tests/e2e/browser-code.spec.ts` runs it in the built app over the stdio MCP
server, DevTools access included, and measures it against the single tools.

The Chrome extension link: `test-chrome-extension` (the extension's own
tests in `extensions/chrome/test/`: sharing and blocked-site rules, which
DevTools protocol commands need the cookie permission or are always refused,
cookie redaction, the link client against a fake Codara, the store zip, and
that the packaged app and Settings ship the same files) and
`test-chrome-link` (Codara's side in `src/main/browser/chrome/`: origin and
host checks, pairing with the code and Allow, tokens bound to one extension,
shared and blocked tabs, the relayed protocol, the activity log and
`codara_preview_chrome`, unpairing), and `test-chrome-link-ipc-handlers`
(every chromeLink channel the preload invokes has a handler in main). The
real extension in Playwright's Chromium is
`tests/e2e/chrome-extension.spec.ts`. `test-browser-awkward-pages` drives
the real extension, headless, through the real link and the tools agents
call, on the local pages of `scripts/fixtures/awkward-pages.cjs` (frames,
shadow roots, canvas, editors, covered buttons, a very large page, a page
that never stops loading). It adds Firefox when `CODARA_E2E_FIREFOX` names
one, takes `chrome` or `firefox` and part of a case's name, and prints
times, sizes and idle cost with `--bench`. `test-e2e-extension-ports` reads the
end-to-end specs: one that loads the extension and presses Connect must move
each browser's extension to the test's own port first, or the pairing prompt
appears in the real Codara of whoever runs the tests.

The Firefox extension: `test-firefox-extension` (its tests in
`extensions/firefox/test/`: the pages Firefox keeps extensions off, the
protocol commands its hello lists, the manifest, and the assembly that takes
the shared files from `extensions/chrome` unchanged but for checked patches)
and `test-firefox-link` (Codara's side: `moz-extension://` origins and
nothing shaped like one, pairing bound to the profile's extension uuid, only
the protocol commands the extension's hello lists relayed and every other
refused with the reason before it is sent). The real extension in a headless
Firefox is `tests/e2e/firefox-extension.spec.ts`, which CI (Linux) runs on
the current Firefox and on ESR 153.

### Security boundaries and packaging

`test-ipc-gate-default`, `test-trusted-sender`, `test-fs-sandbox`,
`test-navigation-allowlist`, `test-declared-deps` (every module the main and
preload bundles load at runtime is a declared dependency),
`test-lockfile-security-floors` (every copy of a package with a fixed
security advisory, in both lockfiles, is at or above the fixed version, the
overrides that hold Pi's pinned copies up are still there, and node-gyp keeps
the tar major it supports),
`test-bundled-resources`, `test-renderer-chunks.mjs` (size budget of the
renderer's JavaScript), `test-appimage-launch` (only the process running
from an AppImage's mount keeps its APPIMAGE, so electron-updater cannot
replace an installed AppImage from a build that merely inherited it),
`test-open-with` (Finder and Explorer "Open in Codara Studio": registered
types, launch arguments, the open queue and its checks, generated entries).

### App state, files and system meters

`test-feedback` (Send feedback's client against a local fake of the
feedback service, `tests/e2e/fixtures/feedback-service.cjs`: the exact fields
sent, each error as a plain sentence; the dialog itself is
`tests/e2e/feedback.spec.ts`), `test-maintainer-reports` (the maintainer's
GitHub sign-in over a loopback address: wrong state, second use, timeout; the
session never leaving main; grouping; the page is
`tests/e2e/maintainer-reports.spec.ts`), `test-feedback-agent` (`codara_feedback_send`:
nothing reaches the service without a yes on a question showing the exact
text, except a problem report under Send automatically; no, no answer, a
closed window and a withdrawn call send nothing; when problem reports ask,
repeat and stop), `test-feedback-admin` (the admin tools: nothing
without a token, the token never in a result, a delete only after Delete on a
question showing the stored item), `test-storage-state-transaction` (a failed write of `spark-state.json` does
not leave half-saved workspaces in memory), `test-storage-openrouter-key`
(the OpenRouter key is encrypted at rest and never lost), `test-fs-watcher-lifecycle` (interrupts the
Explorer watcher during startup and a pending refresh, then checks retries and disposal),
`test-fs-watcher-events` (runs that watcher on a temporary workspace: changes
in nested and symlinked folders reach the explorer),
`test-fs-tree-sort-order` (the explorer and file list order from
`src/main/fs-tree.ts` is exactly `localeCompare`'s, under five locales),
`test-fs-watcher-budget` (Linux: counts the process's inotify watches while
that watcher serves a tree full of nested `node_modules`: one per expanded
folder within a budget, polling past it, and back to the baseline after
hundreds of open, expand, collapse and close cycles),
`test-system-metrics` (the title-bar meters and System activity samplers,
`src/main/system-metrics*.ts`: every platform's parsers on captured output,
the Linux sampler on a fake `/proc` and `/sys`, Intel, AMD and NVIDIA GPUs
with fake `nvidia-smi` loops for totals and video memory per process, and
processes grouped by the pane that owns them with CPU, memory, video memory
and swap per pane and other apps folded by program; a GPU's name is a copy,
so cached cards do not keep the PCI ID database alive),
`test-ascii-bundles` (built JavaScript stays pure ASCII so V8 stores it at one
byte per character: escaping a regular expression literal keeps its meaning,
flags `u` and `v`, astral characters, accented group names, `\c`, `\x` and
`\u` included; the escape's source map; and, after a build, every `.js` under
`out/`, the thread workers included),
`test-system-apps` (`src/main/system-apps.ts`: other apps' real names and
helpers per platform, which may be asked to quit, and the check main makes
again before it asks; it quits nothing),
`test-system-activity-model` (the popover's model: how each pane's row is
named, where a click on it goes, each resource's rows and top processes,
formatting and the minute of chart history),
`test-keep-awake` (keeping the computer awake
while agents work, `src/main/keep-awake/`: the modes, the OS holds kept in step,
the screen hold on top of the awake hold, the Linux lid helper and its backoff, that the helper dies with a killed
parent, where the lid option is offered, what counts as work, the
preferences and the quit release).

### Crash and freeze black box

`test-diagnostics-hang-watchdog` (the freeze detector and its settings, then
the real watchdog thread against a busy loop, a block in native code, a
healthy stretch and an exit in the middle of a freeze,
`src/main/diagnostics/hang-watchdog*.ts`), `test-diagnostics-records`
(breadcrumbs and their file, listing and pruning crash dumps, stopping the
AppImage crash handler, event loop windows), `test-diagnostics-export`
(redaction, the zip writer, checked with `unzip -t` and Python's zipfile when
they are installed, and the exported bundle of a fake home). The built app is
covered end to end by `tests/e2e/crash-diagnostics.spec.ts`: a real freeze,
a real renderer crash, a real GPU process crash (launched before `ready`, so
it proves Crashpad starts early), Settings, About and the export.

### Remote access (phone) and SSH workspaces

| Suites | Covers |
|---|---|
| `test-remote-port-forward` | SSH port forwarding: terminal URL and port-listing parsers (ss, netstat, lsof, /proc), local port choice, and the forward lifecycle against an in-process ssh2 server. |
| `test-remote-access`, `test-remote-access-hostile.mjs`, `test-remote-relay-client`, `test-mutation-ledger` | `src/main/remote-access/`: pairing, the protocol, the relay, idempotent writes, attacks before sign-in. |
| `test-computers.mjs` | Another computer's chats (`src/main/computers/`): the real host and client over an encrypted loopback connection with the scripted chat driver. Links that work once, wrong tries, both levels, removal from either side, reconnecting, hostile data and floods. |
| `test-computers-server.mjs` | The server without a screen, built and started as its npm package: link, chat, approval, restart, its other commands, refused folders and addresses, idle agents, and the service with stand-ins for `systemctl` and `launchctl`. |
| `test-remote-cora-contract`, `test-cora-history-interop`, `test-cora-run-interop`, `test-cora-run-message-window` | The exact data the phone app receives for Cora chats. |
| `test-terminal-leases`, `test-studio-terminal-share`, `test-phone-terminal-spawn`, `test-remote-access-terminal-launch` | Terminals used from the phone, and that they run the desktop's own launch commands. |
| `test-remote-access-workspace-roots`, `test-remote-access-cora-send-rate`, `test-remote-access-preview`, `test-remote-access-mobile-v2` | What a phone may not do: add the home folder or a credentials folder as a workspace, send Cora messages faster than its budget, bypass remote Browser Preview URL, rate, frame, open/close, and lifecycle guards, or break remote workspace tree, session search, resume, and desktop close bounds. |
| `test-remote-access-chats` | The phone's `chats.*` methods over the real RPC session: unknown where there are no chats, checked fields, the per-phone message limit, and change events. |
| `test-remote-access-phone-chats` | Every chat on a phone (`phone-chats.ts`) with the real service, chat engine and Studio's list of chats: the overview with a chat that rests, start and worktree once, trust, live events and their gaps, pictures, taking a message back, limits, and a removed phone. |
| `test-phone-notify`, `test-terminal-phone-notify` | Notifications sent to the phone. |
| `test-phone-rail-tree` | Which worktrees the phone is told are merged, and the branch of each folder. |
| `test-remote-connection-lifecycle`, `test-box-key-retry`, `test-ssh-keys` | SSH workspaces (`src/main/remote/`), not the phone. |
| `test-ssh-config-match` | Which `~/.ssh/config` and `/etc/ssh/ssh_config` blocks apply to a host (`ssh-config-match.ts`), checked against `ssh -G` when ssh is installed, and the refusals for a Match Codara cannot evaluate or a line ssh cannot read. |
| `test-remote-proxycommand`, `test-ssh-config-include`, `test-codara-boxes-cli` | SSH over a ProxyCommand (`proxy-command.ts`), `~/.ssh/config` Include and ProxyCommand reading with the refusal of unsafe `%h`/`%r`/`%n`, Studio's edits and hiding of config hosts without writing the file (the dialog is `tests/e2e/ssh-manager.spec.ts`), and the Codara Cloud boxes picker that reads the `codaracloud` CLI (`codara-boxes.ts`). |
| `test-machine-probe`, `test-host-keys` | The Machines page: the probe's parser on recorded output from a host, a container limited by cgroup v2 and macOS (`scripts/fixtures/machine-probe/`), the service against fake connections (never probes a disconnected host, stops only orphaned sessions), fingerprints against `ssh-keygen`, `known_hosts` matching, and the confirm, refuse and changed-key flows of `connections.ts`. The UI and a real sshd are `tests/e2e/machines.spec.ts`. |
| `test-machines-default` | Machines on by default: no file and an old saved default both read on, only the user's own choice turns it off; with no SSH machines nothing connects or probes and the Add pane menu has no Where row; after an update a restored SSH agent starts once, in tmux. |
| `test-session-launcher-agents` | New session and Home in headless Chromium: an SSH workspace lists only its host's agents, with loading, empty, unreadable, offline and late answers, and Open shell always works. The machine probe checks agents on the login shell PATH. |
| `test-machine-picker` | The Where picker in headless Chromium with fake machines. Checks host tools, a machine whose agents cannot be read, explicit paths, suggestions, pins, a hidden host offered only to its own workspaces, and refusal of missing, replaced or disconnected destinations. |
| `test-remote-agents`, `test-remote-pty`, `test-pty-remote-agents` | Agents on SSH machines kept in tmux (`remote-agents.ts`, `remote-pty.ts`, and their wiring in `pty-manager.ts`): the launch, attach, probe and kill lines run under `/bin/sh` against fake `tmux` and `claude`, reconnects after a dropped connection, and which closes end the agent. The real sshd and tmux are `tests/e2e/remote-agent.spec.ts`, which starts a throwaway container with `scripts/ssh-test-host.cjs` (`tests/e2e/fixtures/ssh-host`) and is skipped without Docker. |

### Git and GitHub

`test-git-*`, `test-github-*` (30 files: the `gh` wrapper, publishing,
merging, reviews, pull request import, issues, push alerts, the work queue,
stashing while another process holds the index lock, GIT_OPTIONAL_LOCKS=0 on
every git Codara spawns; `test-git-fix-prompts`, `test-git-fix-context` and
`test-git-fix-targets` cover Fix with agent: redaction, log and conflict
slicing, prompt budgets, hooks and conflicts in throwaway repositories, a
scripted `gh`, and the dialog's targets; `test-github-ci-watch` covers the
pull request watcher: REST parsing, the backoff, rows, alerts and the green
note; `test-ci-agent-nudge` covers telling the agent, once per failing
commit and never mid-turn, and the ETag reads; `tests/e2e/pr-watch-agent.spec.ts`
runs it end to end with a scripted `gh`),
`test-git-reader-cache` (the status, log and diff-stats cache: a read that
started before a commit and settles after a newer one never puts the old
state back, at most 64 entries, expired entries dropped on every write),
`test-git-panel-repo-switch` (Source Control in headless Chromium: a commit,
its failure or a generated message lands only in the repository it started
in, a failed commit comes back with its message, Amend rewords a clean tree
and unticks when HEAD moves; a conflict keeps Commit off, a git error is
shown as one, counts, ages and stashes follow changes made elsewhere, and the
commit menu leaves out what git refuses),
`test-source-control-git` (stage all, commit, push, pull, undo and checkout
against real git: conflicts, a branch that tracks main, new commits on both
sides, the first commit, a remote branch),
`test-source-control-keyboard-ui` (changed rows, their hover actions, folders
and section toggles from the keyboard, and where focus is once a row or a
section is gone),
`test-git-discard-checkpoints` (the optional helper's location, environment,
workspace checks and refusal of stale checkpoints, with the Source Control
buttons covered by `tests/e2e/git-discard-checkpoints.spec.ts`),
`test-git-untracked-stats` (line counts of untracked files read in 64 KiB
chunks match a whole-file read: CRLF, chunk edges, a NUL in a later chunk,
folders, links, unreadable files and seeded random files),
`test-git-status-untracked-limit` (a status with 200,000 untracked files
lists at most 1,000 of them, counts the rest by folder and stays within a
time budget the old sort failed; an ordinary status keeps the old entries
and order),
`test-worktrees`, `test-worktree-delete-dialog`, `test-untrusted-pr-policy`
(the checkout of an imported pull request stays untrusted, whatever path
tricks it tries), `test-agent-worktrees` (worktrees agents create and remove
through the MCP tools: merge proofs, every refusal, recovery refs, the audit
log, the repository lock and the process scan, against throwaway
repositories with a fake git config), `test-agent-worktree-base` (which
commit a new worktree forks from: a local `main` behind origin, an upstream,
offline, `fetch: false`, and `HEAD`, the default and `checkout` unchanged),
`test-agent-worktree-differential`
(each removal scenario against the merge proofs as they were before the
proof through another branch name's pull request: nothing removable now
that was kept then, except through that proof), `test-agent-worktrees-docs` (every
removal refusal code is documented in `docs/mcp-tools.md`),
`test-source-tree-layout` (which row and line each commit and branch of the
Source Control tree gets, on made-up histories: main on the left, open
branches, merged loops, what Pull brings, folds, the cap on lines),
`test-source-branch-state` (what a branch of that tree says and asks for),
`test-lane-size` (a branch's size in Source Control,
split into code, tests, docs and generated: the path rule as a table, the
parts adding up to the lane's total, and the one numstat the lane already
runs, with no extra git process), `test-worktree-cleanup`
(the worktree cleanup screen: the scan's git facts, filters, the full check,
every refusal, confirmed removals with their recovery refs, kept branches,
sizes and their cache, against throwaway repositories with a fake git config),
`test-worktree-rail-cleanup` (merged and missing worktrees in the rail:
a branch already gone counts as deleted and an unmerged one is kept with a
note, the rail's merge state, Clean up and Remove from rail, and the automatic
cleanup of a missing folder refusing dirty, unpushed, busy, locked and
possibly unmounted worktrees), `test-workspace-refresh-scope` (heavy,
Chromium: switching workspaces re-reads no branch, a checkout re-reads only
its own rows, a cached SSH Explorer lists each open folder once, and a local
one lists again once its watcher is armed),
`test-worktree-mounts-electron` (the mount check under the Electron binary:
an installed electron package's `.asar` is not a drive mounted inside),
`test-worktree-auto-archive` (merged worktrees leaving on their own with their
ignored data copied to the archive and counted first: a copy that fails keeps
the worktree, the maker's tab quiet 5 or 31 minutes, unmerged work and an
unreachable remote never touched, archive pruning, and codara_worktree_remove),
`test-worktree-auto-sweep` (agents' merged worktrees leaving with the window
unfocused: never one the user made, one outside Codara's folder, or one
unmerged, dirty, busy, held or on screen, and the setting, backoff and clock),
`test-worktree-cleanup-agent` (codara_worktree_cleanup: the recommendation
rules, the scan's facts across repositories, nothing removed without the
user's approval, unticked, unsaved and busy worktrees kept, and remote
branches deleted only when offered and unmoved, with a fake GitHub and remote),
`test-worktree-cleanup-approval` (the agent's removal dialog: its one line
cleaned and shown as text, rows that can go first, blocked rows folded and
counted by cause, nothing ticked at first, Tick all leaving blocked rows out,
and what ticking each row does),
`test-worktree-share` (equal files of two worktrees share disk space and
stay separate), `test-worktree-setup` (what a new worktree gets from `.worktreeinclude` and
`.codara/worktree.json`: git's own pattern matching, copies that never
overwrite or leave the repository, the copy limit, commands in order, stop,
restart and the agent tools; the POSIX-only checks skip on Windows).

### Notifications

`test-notify-policy`, `test-notify-deliver` (which transports fire and the
chime burst filter), `test-notify-linux-click` (a real Electron clicked over
a private D-Bus by a fake notification server: the default action, a click
after garbage collection, the routed target, and the COSMIC raise when the
compositor keeps the window behind), `test-notify-compositor-raise` (when a
click asks `cosmic-activate` to raise Studio), `test-notify-center-store` (persistence, mutes, the
summary push), `test-notify-center-model` (folding, eviction, age limits,
settling, the badge count), `test-notify-center-view` (the bell panel's
sections, stacks, times, that the badge, tab and pinned header agree, and
what a click on a gone target does), `test-notify-run-settle` (a run that
is deleted, stopped or cancelled settles its question),
`test-toast-lifecycle`, `test-auto-updater` (packaged and development checks
with a simulated clock), `test-notify-release` (`notify-release.cjs`).

### Renderer UI logic

These suites bundle renderer modules without React where they can:
`test-chat-*`, `test-composer-fast-mode`, `test-model-effort-shortcuts`,
`test-agent-labels` (the agents you open as tabs read "<Name> agent" in both
+ menus, the commands and the status bar; "worker" stays Cora's word),
`test-agent-destinations` (where a send to an agent can go, and the default),
`test-dock-layout`, `test-split-drop`, `test-tab-reorder`, `test-tab-groups`
(group membership, naming, colors, collapse, drops into and out of a group,
saved groups), `test-session-tab-group` (the group a session gets when its
start names none), `test-workspace-reorder`, `test-workbench-routing`, `test-editor-tabs`,
`test-workspace-colors`, `test-explorer-clipboard`, `test-file-tree-marquee`,
`test-list-keyboard` (what each key does on an Explorer or Source Control row,
and which row takes over from one that left), `test-explorer-keyboard-ui` (the
Explorer from the keyboard in headless Chromium: rows, menus, rename, delete
and focus, in a small and in a virtualized tree),
`test-file-preview-capabilities`, `test-csv-preview`, `test-csv-preview-ui`
(CSV, workbook and database tables on the shared grid in headless Chromium),
`test-xlsx-edit` (a workbook's formats, and a save that changes the edited
cells and no other part of the file),
`test-markdown-image` (the local pictures of a Markdown preview: main reads only
a picture really inside the document's folder or workspace, links resolved),
`test-viewer-menu` (the viewer bar's View menu: its fixed section order,
where a sub-menu opens in a wide and a 480 px pane, the rows each file type
gets, and Find reaching the document inside a pane; `tests/e2e/viewer-bar-menu.spec.ts`
runs the bar and menu on Markdown, HTML and code tabs in the built app, and
`tests/e2e/viewer-code-rows.spec.ts` the code editor's text size, full
screen, Copy source and Go to line, the size kept through tab and workspace
switches, with `VIEWER_CODE_SHOTS=<folder>` for its screenshots, and
`tests/e2e/viewer-markdown-rows.spec.ts` the Markdown Outline, kept through
the same switches, and Copy as rich text, with `VIEWER_MARKDOWN_SHOTS`),
`test-viewer-menu-data` (the CSV table's and the workbook's View menus: the
old View settings panel as rows, reading rows locked while a cell is edited,
one column always shown, Source rows, rows and columns on a workbook's bar;
`tests/e2e/viewer-bar-data.spec.ts` runs them in the built app),
`test-viewer-menu-media` (the image's, players' and board's View menus: what
their bars say, Playback in place of Zoom, no full screen for a sound, the
volume row's steps, an image's Background and Copy image, a player's Speed
and Loop; `tests/e2e/viewer-bar-media.spec.ts` runs them in the built app,
and `tests/e2e/viewer-media-rows.spec.ts` proves the new rows there, the
copied picture on the clipboard, and that what they set is kept through a
tab and a workspace switch),
`test-copy-image` (Copy image: a PNG copied as its own bytes, another type
drawn to a PNG, a picture over 40 megapixels refused before any canvas, a
failed read rejecting),
`test-viewer-menu-copy` (the new data and board rows: Copy as Markdown table
on a CSV table and a sheet, with pipes, line breaks, empty cells and the
row and size caps; Copy as Markdown on a board, linked and unlinked cards;
Freeze top row on a sheet; `tests/e2e/viewer-bar-data-copy.spec.ts` runs
them in the built app, Freeze top row across a tab and a workspace switch),
`test-file-views` (Settings, Editor, Remember the view per file: the store
of each file's last view, its 500-file cap, SSH and local keys, what a
hand-edited list keeps, the off switch, and the Preview or Edit choice for a
first open; `tests/e2e/file-views-remembered.spec.ts` runs it in the built
app), `test-text-files` (a save keeps encodings, line endings, permissions and
links; the JSON layout, front matter and tick box text rules;
`tests/e2e/viewer-markdown-notes.spec.ts` runs a messy report through
Preview, Edit and a save in the built app, with `VIEWER_BAR_SHOTS`),
`test-editor-open-mode-ui` (heavy, Chromium: a new editor pane opens
Markdown and HTML straight in the chosen mode, with no flash of the other,
before its own preferences load),
`test-viewer-menu-documents` (the PDF, Word and slides bar: the menu rows
these tabs had before, PDF's and Word's Whole page and copy rows, and the
page field's page from the scroll; `tests/e2e/viewer-bar-documents.spec.ts`
runs them in the built app, Whole page kept across a tab and a workspace
switch too), `test-document-text` (the text of Copy text on a PDF or Word
tab and of Word's Copy as Markdown: headings, lists, tables, bold, links),
`test-viewer-menu-slides` (a slides tab's rows: Slide strip, Whole slide,
which is Whole page under a slide's name, From the start on F5 and Copy
text, F5 shown only while no shortcut takes it, the width and whole-slide fits, the strip's and the show's keys, the strip's record on the tab and Whole
slide saved as the zoom's page flag;
`tests/e2e/viewer-bar-slides.spec.ts` runs them in the built app, through a
workspace and a tab switch),
`test-open-in-app` (Open in default app: main refuses every script and
program type, an executable bit, a program's first bytes, a link to a
script and odd paths, and the row sits between Copy path and the reveal row
on the ten types; `tests/e2e/viewer-open-in-app.spec.ts` clicks it in the
built app with the system's open call replaced),
`test-document-pager-ui` (heavy, Chromium: a page jump from the bar wins over
a saved-scroll restore still running, and after Next or Previous focus is
back in the document, so Escape leaves full screen; with Whole page on, a
pane resize shows the page being read from its top, and the one read just
before it after a scroll or a jump, but never while a saved scroll restores
or has just come back; a zoom below 50% comes back at its level and Zoom out
never zooms in, nor from a lowest zoom below 10%),
`test-document-reload-ui` (heavy, Chromium: a deck or Word file that failed
to load is drawn once the file changes on disk; a slide show stays up
through a reload, and Escape while the file is read ends it for good; Word
edits are typed, undone and saved, and a file changed on disk is never
written over without a yes),
`test-docx-edit` (editing a Word file's text: every other part and paragraph
stays byte for byte, what is locked and why, and the copy of the XML that
the pages are drawn from),
`test-browser-view-menu` (the browser pane's View menu: every action of its
old More menu, bar and keys as a row, rows that wait for a page, bound keys
only; `tests/e2e/browser-view-menu.spec.ts` runs it in the built app),
`test-overlay-performance`,
`test-renderer-boot-ready`, `test-onboarding`, `test-usage-analytics`,
`test-usage-roster` (who is behind each provider in the status bar's usage
panel: provider order, every account with its email, what a switch does),
`test-usage-day` (one day by the hour: days with a clock change, midnight, how
each limit moved, which rises are marked as used elsewhere, Codex's logged
limits, the worker's scan), `test-usage-day-view` (what the page says about
that day), `test-limit-history` (the limit recorder: what it keeps, for how
long, a damaged file), `tests/e2e/usage-day.spec.ts` (Today, picking a day and
the + menu in the built app, a plan without a 5-hour limit),
`test-home-data` (the home page's saved layouts, where a dragged card
goes, its service status reader without a network, the library of widgets agents make, and the recorded
week of limits), `test-home-page`
(chart columns, light panels, what the composer remembers of each agent, how a past
session opens again, which widgets can be added),
`tests/e2e/home-custom-widgets.spec.ts` (widgets an agent makes through its tool
and from Create widget), `tests/e2e/home-page.spec.ts` (the page in the built app; `HOME_PAGE_SHOTS`
names a folder for screenshots),
`test-antigravity-quota` (shared refresh, Gemini limits only, resets and
sign-out),
`test-usage-glance` (what the status bar's meters and the panel say: which
limits each choice of the setting shows, when one counts as nearly used up,
when another account is suggested, which banked ChatGPT reset is spent and
when spending is off, which providers get a meter and what it says without a
number), `test-usage-panel-ui` (heavy, Chromium: the meter keeps its place
through a slow or failed first read, an own-login switch, a failed reset and
a failed poll, and providers that are not connected have none),
`test-usage-bar-preference` (both limits by default, a choice sticks, and a
preferences file from a build with the usage forecast still loads),
`test-settings-dialog` (Settings closes only through Escape, X, Done or
Cancel; every search result is rendered; the face is opaque; a menu closes on
a scroll only when its anchor moved), `test-settings-search` (every rendered
Settings row has a search entry; ranking, typos, synonyms and highlights),
`test-settings-registry` (`lib/settings-sections.ts` is the one list of pages: nav,
search, deep links and rendering follow it, and startup never loads it),
`test-settings-draft` (an unsaved Terminal or API edit survives a save made on
another Settings page, and everything not edited follows it),
`test-account-card-keys` (an account
card keeps its key while it gains or loses a half), `test-account-card-rejected`
(a grant the provider refused shows Reconnect, not "Signed in"),
`test-first-account-ui` (with no account, Accounts shows one sign-in list and
folds the rest; a failed Google read keeps the full page),
`test-feature-tips` (the feature tips catalog, when a tip may appear
and where it goes, the feature-tips.json store and its IPC; a catalog
selector naming a control the
renderer no longer has fails here).

### The `cora` CLI and its benchmark

`test-cora-cli` (runs the CLI offline against made-up runs), `test-cora-tool`
(`cora tool` against a fake socket: pane identity, images as files, exit
codes), `test-cora-task-cli` (`cora task` and `cora inbox add` against a fake
socket), `test-bench-*` (`cli/bench/`) except `test-bench-harness`, which
checks the app benchmark under `scripts/bench/` (see `bench/run.cjs` under
Tooling).

### Release tooling

`test-release-pipeline` (bundles, tags and publishing in the nightly
release), `test-macos-keychain` (the electron-builder signing patch).

## Smoke and live scripts

None of these are in the registry.

| Script | Needs |
|---|---|
| `smoke-pi-live.cjs`, `smoke-pi-worker-live.cjs`, `profile-pi-subagent-lifecycle.cjs` (`npm run smoke:pi-live`, `smoke:pi-worker-live`, `profile:pi-subagent-lifecycle`) | Real inference on your subscription. They refuse to run unless `CODARA_ALLOW_LIVE_PI_SMOKE=1` is set. |
| `smoke-cora-*.cjs`, `smoke-harness-comparison.cjs`, `smoke-browser-reference.cjs`, `smoke-preview-dom.cjs` | A running development Studio, reached over the agent socket through `cli/lib/rpc.cjs`. Most also need variables naming a separate lab home and an output file, such as `CODARA_CONTEXT_SMOKE_HOME` and `CODARA_CONTEXT_SMOKE_OUTPUT`. See [docs/harness-lab/README.md](../docs/harness-lab/README.md) for how to set up that instance. |
| `smoke-claude-chat-driver.cjs` (`npm run smoke:claude-chat-driver`) | `claude` on `PATH`, or `CLAUDE_BIN`. No subscription or network: it drives the real Claude Code through the chat driver against a local fake API and a throwaway home (picture, approval, question, plan, stop, kill, close), then hands the session to `claude --resume` in a terminal and back three times. |
| `smoke-claude-live-slot-hotswap.cjs` (`npm run smoke:claude-hotswap`) | `claude` on `PATH`. No subscription or network: it runs a real Claude Code session against a local mock API, switches Codara's live slot from one account to another between two turns, and checks that the next request carries the new account's token. On macOS it creates and then deletes one Keychain item named after its temporary slot. |
| `smoke-chat-driver-codex.cjs` | `codex` on `PATH` (or `CODEX_BINARY`). No subscription, login or network: a throwaway `CODEX_HOME` and a local model. It runs the driver's scenarios on the real binary, then passes one conversation between Chat and `codex resume` in a PTY for three rounds. Pass scenario names to run some; `--record` rewrites the recordings of `test-chat-driver-codex`. |
| `smoke-chat-engine.mjs` (`npm run smoke:chat-engine`) | The agents on `PATH`; pass `pi=/path` and `omp=/path` for those two. No subscription or login: throwaway homes and local models. It takes one conversation per agent through the whole chat engine: a picture, approvals, the queue, stops, background work, a crash, closes, the agent's own CLI in between and reopening, and checks after every close that no process is left. Name agents to run some. |
| `smoke-chat-folder-trust.mjs` (`npm run smoke:chat-folder-trust`) | The agents on `PATH`; pass `pi=/path` and `omp=/path` for those two. No subscription or login: throwaway homes and a local model. It opens a repository full of traps (hooks, MCP servers, extensions) with each agent, shows which ones hold them back by themselves, and checks that Chat refuses every folder in which `claude` or `agy` would ask in a terminal. Name agents to run some. |
| `live-github-push-watch-probe.cjs` | Network access and a signed-in `gh`. |
| `remote-access-e2e.mjs` with `remote-test-client.mjs` (`npm run test:remote-access-e2e`) | Nothing extra. It starts the real remote-access service over a temp home and drives it the way the phone does. |
| `profile-session-index.cjs` | Nothing extra. It builds the agent session index from this computer's real transcripts into a temp folder (reading them only) and prints the time, peak memory, index size and search times. `--pace interactive` measures a pass you start; `--claude DIR` and the like point it at other folders. |

## Snappiness benchmark

`bench-snappy/` measures how fast the built app feels: start, workspace and
tab switches, typing in Chat and a terminal (key to pixels on screen), opening
and scrolling a long chat, a 40-second reply, the Explorer and a 2 MB file,
the browser pane, a busy terminal, idle CPU and memory of every process, and
five agents running. It is Linux only and not in the registry; its pure parts
are checked by `test-bench-snappy`. For before/after numbers on start-up,
memory, chat scroll and terminal bursts, use `bench/run.cjs` below.

```sh
npm run build
node scripts/bench-snappy/run.mjs --rounds 5 --out /tmp/bench
node scripts/bench-snappy/summarize.mjs /tmp/bench    # Markdown table: medians, p95, noise
```

A round takes about three minutes. Everything runs on a private Xvfb display
with a throwaway home, an allowlisted environment and a fake `claude`, so no
sign-in, real CLI or window on your desktop is involved. Run one benchmark at
a time. `--flows workspaceSwitch,chatStream` picks flows, and
`CODARA_BENCH_ROOT=<dir>` measures the build in another checkout. A stale
build is refused, runs of different builds are never pooled, and a failed flow
makes both commands exit with 1. Streaming CPU profiles land in
`<out>/profiles` for Chrome DevTools.

`--apps studio,t3code` adds [t3code](https://github.com/pingdotgg/t3code) as
an optional reference, run back to back with Studio in alternating order. It
runs only inside a bubblewrap sandbox (`bench-snappy/t3code/`, needs `bwrap`)
that hides your home folder and sign-ins and can write only inside
`T3CODE_BENCH_DIR`, with a fake `pi`:

```sh
export T3CODE_BENCH_DIR=/path/to/empty/folder
scripts/bench-snappy/t3code/setup.sh                  # clone, Node, install, build
node scripts/bench-snappy/run.mjs --apps t3code --build-profile
node scripts/bench-snappy/run.mjs --apps studio,t3code --rounds 5 --out /tmp/ab
```

The latest results and what they mean are in `docs/benchmarks/snappy-*.md`.

## Tooling

| Script | When it runs | What it does |
|---|---|---|
| `run-all-tests.cjs` | `npm test`, `npm run test:all` | The test runner described above. |
| `check-bundle-budgets.cjs` | `.github/workflows/budgets.yml`, on pull requests into `main` and pushes to it; by hand after `npm run build` | Measures raw and gzip bytes of `out/` (the renderer entry chunk, what `index.html` loads before first paint, all renderer files, the main entry, all main files, the preloads) and fails when one is over its limit in `bundle-budgets.json`. The limits started at the 2026-11-02 build plus 3%. When growth is intended, raise the limit in the same pull request and say why; `--update` rewrites every limit to today's size plus 3%. After a size win, lower the limit so the win sticks. Checked by `test-bundle-budgets`. |
| `measure-startup.cjs` | `.github/workflows/budgets.yml`; by hand after `npm run build` | Boots the built app three times on fresh homes (on Linux inside Xvfb) and reports the median time to the first window and to a visible workspace, and the resident memory of all app processes after 5 s idle. It only warns, against the `startup` levels in `bundle-budgets.json`, because CI machines are noisy. |
| `bench/run.cjs` | By hand after `npm run build` (on Linux inside Xvfb) | Boots the built app repeatedly on fresh homes and reports median, min and max of: cold start (`cold-start`, the same timing as `measure-startup.cjs` plus first paint), memory after boot (`boot-memory`), the main event loop and drain time while 20 terminals print 2 MB each, with every byte checked (`pty-burst`), chat scroll frames over several sweeps (`chat-scroll`) and memory after opening and closing 20 tabs (`tab-churn`). `--only`, `--runs`, `--json` saves a report and `--compare base.json` prints the change against it, refusing reports taken under different conditions. It shares its isolated environment with `measure-startup.cjs` and `measure-spawns.cjs` (`bench/lib.cjs`). Checked by `test-bench-harness`. |
| `measure-spawns.cjs` | by hand after `CODARA_MAIN_SOURCEMAP=1 npm run build` (Linux) | Boots the built app inside Xvfb with many workspaces (real git repositories and worktrees, `--projects` and `--worktrees`), one terminal running a Codex stand-in and an offline `gh` stand-in, and prints the child processes the main process starts in the first minute from boot and per minute while idle, focused and blurred, by program and by source line. It reads the app's spawn census (`CODARA_SPAWN_CENSUS`, `src/main/spawn-census.ts`). |
| `measure-terminal-backlog.cjs` | By hand: `node --expose-gc scripts/measure-terminal-backlog.cjs [megabytes]` | Fills a paused pane with 20 MB of three kinds of output (log lines, a full-screen program, an inline agent) through the real `pty-manager.ts`, and prints the memory main holds for it, then the switch back: the message main sends, its receive and decode time, the longest block of the xterm parse as one write and as the renderer's 128 KB slices (`@xterm/headless`), and what an unmount right after the first slice costs (its drain parses the queued rest in one call). |
| `measure-terminal-notify.cjs` | By hand after `npm run build` (Linux, Xvfb) | Counts the status rows returned to 12 terminals and the registry entries sent while opening and closing five files. Uses the real notifier with local shells printing agent markers in a fresh home. Set `CODARA_BENCH_ROOT` to compare with a different build. |
| `measure-terminal-scrollback-memory.mjs` | By hand | Fills `@xterm/headless` terminals to their scrollback limit, each in its own process, and prints the MB one full terminal costs (`--cols 200` by default; pass line limits to compare others). Measures the old 10,000-line default against today's defaults. |
| `ensure-packages.cjs` | `predev`, `prestart`, `prebuild` | Installs the packages the code needs when a pull changed them. |
| `stamp-dev-electron-icon.cjs` | `postinstall`, `predev`, `prestart` | Puts the Codara icon and version strings on the development Electron binary. |
| `brand-pi-oauth-page.cjs` | `postinstall` | Puts Codara's mark on the page a subscription sign-in ends on. Checked by `test-pi-oauth-branding`. |
| `patch-macos-keychain.cjs` | `postinstall` | Adds an unreleased electron-builder fix for macOS signing. Checked by `test-macos-keychain`. |
| `inspect-run.cjs` | `npm run inspect-run -- <run-id>` | Writes a markdown dump of one run: `run.json`, events, manager calls, worker prompts, logs and reports. Use it to debug a run. |
| `dev-commit-message-preview.cjs` | By hand | Runs the real commit message pipeline against a repository. |
| `release.cjs`, `publish-release.cjs` | `npm run release:mac\|win\|all` | The manual release, built from a clean worktree. Needs the untracked `.env.releases`. |
| `check-packaged-app.cjs` | `.github/workflows/release.yml`, after both platforms are packaged; by hand with `node scripts/check-packaged-app.cjs dist` after `npm run package:linux` | Reads each `app.asar` under the folder and fails when a package that `out/main` or `out/preload` requires, or one of its own dependencies, is not inside it, which would ship an app that dies with "Cannot find module". Checked by `test-check-packaged-app`. |
| `ci-tested-tree.cjs` | `.github/workflows/ci.yml`, on a push to `main` | Says whether the merged pull request passed `test` on the same git tree, so the macOS suites are not repeated. |
| `ci-version.cjs`, `release-github.cjs`, `release-bundle.cjs`, `publish-release-bundle.cjs`, `release-storage.cjs`, `notify-release.cjs` | `.github/workflows/release.yml` | The steps of the nightly release: pick the version, save the build bundle, tag, publish, announce. |
| `check-pr-hygiene.cjs` | `.github/workflows/pr-hygiene.yml`, on every pull request | Warns above 800 changed lines, and fails when the branch carries already merged pull requests. Run it locally with `node scripts/check-pr-hygiene.cjs --base origin/main`. Checked by `test-pr-hygiene`. |
| `setup-release-app.cjs` | Once, by an organization owner | Creates the GitHub App that tags releases. |

[docs/releasing.md](../docs/releasing.md) covers both release paths.
