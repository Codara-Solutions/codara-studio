# Codara Studio

Codara Studio is a desktop app for working with Claude Code, Codex, Grok,
Pi and Antigravity. Switch between a chat and the live terminal in a single
session. Keep the editor, browser and Git changes alongside the conversation.

It is for developers who already use terminal coding agents and want one
place to run several of them side by side, across projects and accounts.

- **Download:** [studio.codarasolutions.com](https://studio.codarasolutions.com)
  (macOS and Windows). macOS builds are signed and notarized. Windows builds
  are not signed yet, so SmartScreen warns on first run;
  [SECURITY.md](./SECURITY.md) shows how to verify an installer. On Linux,
  build it yourself (see [Build from source](#build-from-source)).
- **Updates:** releases are cut nightly whenever something new has been
  merged, and a running app hears about a new release within seconds.
- **License:** MIT.

## What you get

- **Terminals and workspaces.** Tabs and split panes, grouped into one
  workspace per project folder, local or over SSH. Shell integration for zsh,
  bash and PowerShell lets Codara tell when a command or an agent turn starts
  and ends. Your shell startup files are never edited. An optional
  [team project list](docs/team-projects.md) connects local workspaces to
  shared documents and an existing memory provider.
- **Chat and Terminal.** Start or resume an agent from **New session**.
  Both views follow the same process, account and working directory.
  Use Terminal for sign-in, permissions and interactive prompts.
- **Catch-up.** The right panel follows the selected session. See pending
  questions, recent answers and a short note or copyable snippet an agent
  can leave for you. When you open a file, see the workspace overview.
- **A browser agents can use.** Agents connected to Studio's MCP server
  can navigate, take screenshots and read the console and network.
- **Automations.** Choose a CLI, model and effort for each worker. Combine
  workers with shell, script, HTTP, file or notification steps and run the
  graph on demand, on a schedule or on a Git or folder event.

- **Several accounts per CLI.** Keep more than one Claude, ChatGPT or Grok
  sign-in and switch which one is Active. For Claude Code and Codex a switch
  works like `/login` as another account, so your settings, history and MCP
  sign-ins stay put.
- **Workspace tools.** A code editor, file search, Git and GitHub pull
  requests, usage and cost meters, desktop notifications, and optional
  pairing with the Codara phone app.

## Quick start

1. Install the app and open it. A first-run guide checks your tools (Git,
   Python 3, Node.js, Claude Code, Codex), connects an account, and helps you
   pick a project folder. See [Getting started](./docs/getting-started.md).
2. Choose **New session**, pick **Chat** or **Terminal**, then your CLI.
   To open a plain shell, use Cmd+T on Mac or Ctrl+T on Windows and Linux.
3. Try a short request. Switch views in the pane to see the same agent
   without starting a second process. Some sessions require Terminal for
   input, including SSH sessions and sessions on Windows.
4. Ask a connected agent to pin a command in Catch-up. **Copy** puts the
   text on your clipboard. It never runs the command.

**Tools & skills** in the launcher opens the Capability Center. Review
which CLIs receive Studio tools, or open **Legacy runner** for the settings
of existing jobs. [On your machine](./docs/on-your-machine.md) lists the
files Studio touches.

Open **+**, then **Run history** to read an archived Cora conversation.
Existing jobs keep their original worker until you choose a new one.
The standalone CLI and bundled runner remain available for compatibility.

## Accounts in brief

Each account is one sign-in with Claude, ChatGPT or Grok. Chat and Terminal
share the active account of the CLI running in that session.

- **Claude Code and Codex** run every account in your own `~/.claude` and
  `~/.codex`. Switching the Active account works like `/login` as another
  account: MCP sign-ins, settings, history and project trust stay, and
  terminals outside Codara see the new account too. It also works the other
  way: a `/login` or `codex login` in any terminal as an account Codara knows
  makes it the Active one within a minute.
- **Grok** keeps a private home per managed account.
- **Pi** panes use your own `~/.pi` and its own sign-ins.
- While Studio runs, it refreshes the active Claude login.

Manage accounts in Settings, Agents, or with `cora studio auth`. The full story is in
[docs/accounts.md](./docs/accounts.md).

## Documentation

| Page | Read it when you want to |
|---|---|
| [Getting started](./docs/getting-started.md) | Install the app and get through the first-run guide. |
| [Accounts](./docs/accounts.md) | Add accounts, switch the Active one, and understand sign-in and refresh. |
| [Shortcuts and settings](./docs/shortcuts-and-settings.md) | Look up a key binding or find which Settings tab holds an option. |
| [The `cora` CLI](./docs/cli.md) | Drive Cora and inspect runs from a terminal. |
| [MCP tools](./docs/mcp-tools.md) | See which Codara tools an agent gets and what each one does. |
| [Worktree setup](./docs/worktree-setup.md) | Make every new worktree start with its .env files, dependencies and terminals. |
| [Whiteboards and review](./docs/whiteboard-review.md) | Understand Cora's project maps and what "Cora reviewed" means. |
| [Remote access](./docs/remote-access.md) | Pair a phone and understand what a paired device can do. |
| [What Codara writes on your machine](./docs/on-your-machine.md) | Audit or undo every file and setting Codara touches. |
| [Glossary](./docs/glossary.md) | Look up a term: run, worker, loom, pass, Active account, and more. |
| [Codebase tour](./docs/codebase-tour.md) | Find your way around the code as a new contributor. |
| [Architecture](./docs/architecture.md) | Understand how the parts fit together and why. |
| [Tests and scripts](./scripts/README.md) | Run, debug or add a test suite. |
| [Releasing](./docs/releasing.md) | Ship or recover a release (maintainers). |

`docs/harness-lab/` and `docs/benchmarks/` hold measurement records from
experiments on Cora's harness. They are evidence, not guides.

## Build from source

You need Node 22 or newer (see `.nvmrc`), a C++ toolchain for the native
modules (`node-pty`, `sodium-native`), and Python 3.8 or newer for the Claude
Code hook script.

```sh
npm install              # also downloads Electron and rebuilds its native modules
npm run dev              # hot-reloading development build
npm run typecheck        # node, web and e2e projects
npm test                 # the unit suites (scripts/test-*.{cjs,mjs})
npm test -- hook         # only suites whose name matches a regex
npm run test:e2e         # Playwright against a fresh build
npm run package:linux    # an AppImage for Linux (package:mac, package:win too)
```

Before opening a pull request, read [CONTRIBUTING.md](./CONTRIBUTING.md).
AI agents working in this repository follow [AGENTS.md](./AGENTS.md).
New to the code? Start with the
[codebase tour](./docs/codebase-tour.md).

## Releases

The `Release` GitHub Actions workflow runs every night at 02:17 UTC. It tests,
builds and signs everything merged since the last `vX.Y.Z` tag, tags the built
commit, then publishes the installers and update feeds. A night with nothing
new is skipped. [docs/releasing.md](./docs/releasing.md) covers version bumps,
recovery of a failed publication, and the manual fallback.

## License

Codara Studio is open source under the [MIT License](./LICENSE), copyright
Codara Solutions. Use it, modify it, redistribute it and build on it,
commercially or otherwise; keep the copyright and permission notice with
copies of the software. Report security problems as described in
[SECURITY.md](./SECURITY.md).
