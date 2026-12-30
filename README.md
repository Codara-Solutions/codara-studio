<p align="center">
  <img src="./docs/images/codara-studio.svg" width="64" height="64" alt="Codara’s silver double C on graphite">
</p>

<h1 align="center">Codara Studio</h1>

<p align="center"><strong>The desk for your coding agents.</strong></p>

<p align="center">
  A free, open source desktop app for working with Claude Code, Codex, Grok, Pi,
  Oh My Pi and Antigravity in one window, next to your files, browser and Git.
</p>

<p align="center">
  <strong><a href="https://studio.codarasolutions.com/download">Download for macOS or Windows</a></strong>
  &nbsp; <a href="https://studio.codarasolutions.com/demo">Try&nbsp;the&nbsp;demo</a>
  &nbsp; <a href="#build-from-source">Build&nbsp;on&nbsp;Linux</a>
</p>

![A Claude Code chat in Codara Studio beside the built-in browser, which shows the checkout page it changed](./docs/images/studio-chat-and-browser.webp)

*Claude Code adds a coupon field and Codex reviews it. The pictures on this page use sample projects.*

## What it is

Coding agents are good at the work and hard to keep track of. Each one lives in
its own terminal, and you lose sight of who is working, who is waiting for you
and what changed.

Codara Studio puts them on one desk. It runs the agent tools already on your
computer, with the accounts and subscriptions you already have. You talk to them
in a clear chat or in their own terminal, watch several at once, and check their
work before you commit it. Studio has no model of its own to sell you.

- **[Chat or terminal](#chat-or-terminal)**: the same session in either one.
- **[Agents that work together](#agents-that-work-together)**: ask one to bring in another.
- **[Know what is going on](#know-what-is-going-on)**: who needs you, what finished, how much of your limits is left.
- **[Check the work](#check-the-work)**: diffs, reviews, worktrees and pull requests.
- **[Browser](#a-browser-agents-can-use)** and **[files](#files-and-notebooks)**: see what they made without leaving the window.

## Start from Home

![The Home page of Codara Studio, with a message box, agents to choose from, an activity calendar and the limits left on two accounts](./docs/images/studio-home.webp)

Open a project and say what you want built. Choose the agent, the model and how
much it may do without asking, then press Enter. **Past sessions** brings back
earlier work.

Below the message box are widgets: your activity, the limits of each account,
tokens and cost. Add, move and resize them, or ask an agent to make a new one
for you.

## Chat or terminal

Studio opens agents in **Chat** or in **Terminal**. Between turns you can move a
session from one to the other, and it continues where it was.

**Chat** keeps long work readable. While an agent works you see each step. When
it is done the steps fold into one line, such as "Worked for 3m 12s", and the
answer stays. Open the line to see every command, edit and result.

- Type `/` for commands, `@` for files and `$` for skills. Paste or drop up to
  12 images in a message.
- Choose what an agent may do by itself, from asking first to full access. The
  choices are the agent's own. Its questions and approvals appear in the chat.
- Change the model and reasoning level where the agent allows it.
- Agents can answer with charts, comparisons and small interactive pages.

**Terminal** is the agent's own screen in a full terminal, with splits, search
and tmux sessions. Use it for plain shells and dev servers too.

## Agents that work together

Ask in your own words: "ask Codex to review this". Your agent starts the other
one, reads its answer and goes on. **Subagents** lists the ones it started, and
opens any of them in a panel beside the chat, where you can read along or write
to it.

Connected agents also share one **task list** per workspace, saved in
`TASKS.md`. A task moves to **Done** only when the checks you list in
`.codara/verify.json` pass. Without that file, a finished task waits for your
decision.

## Know what is going on

- **Workspaces** keep each project's tabs, splits and terminals together.
  **Agents** lists every agent in every project, sorted by what needs you.
- **Catch-up** shows what the current session is doing, what it finished, what
  comes next and any question it has for you.
- **Notifications** tell you when an agent finishes or needs an answer.
- **Usage** shows tokens and cost by day or by hour, and the limits left on each
  account where the provider reports them.
- **Session search** finds old conversations by their words, so you can continue
  them.
- **Keep awake** stops the computer from sleeping while agents work. On Mac
  laptops, and on Linux laptops with systemd, it can also work with the lid
  closed.
- **Idle agents sleep** to free memory, and resume when you return.

## Check the work

- **Source Control** shows the diff of every changed file. Stage whole files or
  parts of them, commit, stash and browse history. It can draft commit messages
  with a connected Claude Code, Codex or Antigravity model.
- **Review with agent** has an agent read a branch. Open its findings one by
  one, or send them all to the agent that wrote the change.
- **Worktrees** give each task its own folder and branch, so agents can work at
  the same time without touching each other's files.
  [Setup steps](./docs/worktree-setup.md) copy settings and install dependencies,
  and merged worktrees are cleaned up.
- **GitHub**: open, follow and merge pull requests, browse issues and get an
  alert when CI fails. This uses the GitHub CLI, `gh`.

## A browser agents can use

Open your site next to the chat, record a tab as a video or GIF, and check your
page at different device sizes.

Agents connected to [Studio's MCP server](./docs/mcp-tools.md) can open pages,
click, type, take screenshots and read the console and network. You see the
agent's pointer as it works and can stop it at any time.

For sites you're already signed in to, [add Codara Studio to Chrome](https://chromewebstore.google.com/detail/codara-studio/naefnckhpahogojgfpgbhaomphahamfh).
Match the six-digit code in Studio and the extension, then choose which tabs
to share with agents. The [Chrome extension](./extensions/chrome/README.md)
also works in Edge and Brave. The [Firefox extension](./extensions/firefox/README.md)
requires Firefox 153 or later and a developer install for now.

## Files and notebooks

![A Jupyter notebook in Codara Studio with a table and a chart, beside the file explorer](./docs/images/studio-notebook.webp)

- **Code** opens in an editor with search, split views and an optional Vim mode.
- **Markdown** has a visual editor, with Mermaid diagrams and math in the preview.
- **Documents** open in the app: PDF, Word, PowerPoint, Excel, CSV, images, video,
  audio and HTML. Sort and filter tables, and change the text of a Word document.
  Older `.doc`, `.ppt` and `.xls` files and OpenDocument spreadsheets are not
  supported.
- **SQLite** databases open as tables you can browse.
- **Jupyter notebooks** open, edit and run in local workspaces, with the Python 3
  on your computer. Studio asks you to trust a notebook before it runs any code.
  It does not use a project's virtual environment, and new runs show text results
  only.

## Remote machines and your phone

**SSH workspaces** open a folder on another machine, with its files and
terminals. Ports are forwarded for you. With tmux 2.1 or newer on that machine,
Claude Code, Codex, Grok and Pi can keep working after you close Studio or lose
the connection.

Remote workspaces open agents in Terminal.

**Other computers** with Studio show their workspaces and chats in yours: read
them live, answer, start new ones. A computer without a screen can run a small
server for it. [Other computers](./docs/other-computers.md) shows how.

**Phone access** is optional and needs the separate Codara phone app. With it
you can use terminals, browse files, handle pull requests and get notifications
from anywhere. It is off until you turn it on. Pairing happens on your local network,
and you approve each phone on your computer. A paired phone can do nearly
everything you can do at the computer, so
pair only phones you control. [Remote access](./docs/remote-access.md) explains
the security design.

## Accounts and privacy

Keep several Claude, ChatGPT and Grok accounts and choose which one is active.
Accounts you add in Codara stay in Codara's own folder, and the logins you
already have in your terminal are not changed.

On macOS and Linux, local Pi sessions follow your compatible active Studio
accounts by default, ahead of a personal Pi subscription for the same provider.
To keep Pi on its own sign-ins, set **Pi session account** to **Pi providers
only** in Settings, **Accounts**. On Windows and over SSH, Pi always uses its own.

By default, the active Claude account also works in your other terminals. For
that, Studio backs up your shell startup files and adds one line to each. You
can turn this off in Settings, **Accounts**.

Read [Accounts](./docs/accounts.md) for sign-in and switching, and
[What Codara writes on your machine](./docs/on-your-machine.md) for every file
and setting it touches.

## Quick start

1. [Download the app](https://studio.codarasolutions.com/download) and open it.
   A short guide finds or installs an agent, signs you in and asks for a
   project folder.
2. On the Home page, choose an agent and ask for something small, such as a
   summary of the project.
3. For a plain shell, press Cmd+T on Mac or Ctrl+T on Windows and Linux.
4. Open **Source Control** to see what changed.

| System | How to get it |
|---|---|
| macOS | Download. The app is signed and notarized. |
| Windows | The installer is unsigned. SmartScreen may show a warning. [Check the installer](./SECURITY.md) before you continue. |
| Linux | No download yet. [Build an AppImage from source](#build-from-source). |

The app updates itself. New releases come out nightly when something new has
been merged.

### Find your way around

| To | Do this |
|---|---|
| Start or resume an agent | Press Cmd+Option+N on Mac or Ctrl+Alt+N elsewhere. |
| Jump to any workspace, tab or agent | Press Cmd+J on Mac or Ctrl+Shift+J elsewhere. |
| Open the Home page in a tab | Press Cmd+Shift+O on Mac or Ctrl+Shift+O elsewhere. |
| Find a past session | Press Cmd+Shift+H on Mac or Ctrl+Shift+H elsewhere. |
| Open Catch-up in a tab | Click **+** in the tab strip. |
| Have an agent review a branch | Open Source Control, click the branch in the tree, and press **Review with agent**. |
| See token use and cost | Press Cmd+Shift+U on Mac or Ctrl+Shift+U elsewhere. |
| Pair a phone | Open Settings, **Remote access**. |

[Shortcuts and settings](./docs/shortcuts-and-settings.md) lists the rest.

## Documentation

| Page | Read it when you want to |
|---|---|
| [Getting started](./docs/getting-started.md) | Install the app and get through the first-run guide. |
| [Accounts](./docs/accounts.md) | Add accounts, switch the active one, and understand sign-in and refresh. |
| [Shortcuts and settings](./docs/shortcuts-and-settings.md) | Look up a key binding or find which Settings tab holds an option. |
| [Agent session search](./docs/agent-session-search.md) | Start, find and resume sessions, and use Chat. |
| [MCP tools](./docs/mcp-tools.md) | See which Codara tools an agent gets and what each one does. |
| [Worktree setup](./docs/worktree-setup.md) | Make every new worktree start with its .env files, dependencies and terminals. |
| [Remote access](./docs/remote-access.md) | Pair a phone and understand what a paired device can do. |
| [Team projects](./docs/team-projects.md) | Connect workspaces to shared documents and an existing memory provider. |
| [Other computers](./docs/other-computers.md) | Use the chats of another computer, or of a server, in your Studio. |
| [What Codara writes on your machine](./docs/on-your-machine.md) | Audit or undo every file and setting Codara touches. |
| [The `cora` CLI](./docs/cli.md) | Inspect legacy runs from a terminal. |
| [Glossary](./docs/glossary.md) | Look up a term such as run, worker or step. |
| [Codebase tour](./docs/codebase-tour.md) | Find your way around the code as a new contributor. |
| [Architecture](./docs/architecture.md) | Understand how the parts fit together and why. |
| [Tests and scripts](./scripts/README.md) | Run, debug or add a test suite. |
| [Releasing](./docs/releasing.md) | Ship or recover a release as a maintainer. |

`docs/harness-lab/` and `docs/benchmarks/` hold measurement records from
experiments on the earlier Cora harness.

## Build from source

You need Node 22.22.2 or newer (on Node 24, 24.15 or newer; Node 23 and 25 are
not supported; see `.nvmrc`), a C++ toolchain for the native modules
(`node-pty`, `sodium-native`), and Python 3.8 or newer for the Claude Code hook
script.

```sh
npm install              # also downloads Electron and rebuilds its native modules
npm run dev              # hot-reloading development build, with its own data folder
npm run typecheck        # node, web, e2e and Pi extension projects
npm test                 # the unit suites (scripts/test-*.{cjs,mjs})
npm test -- hook         # only suites whose name matches a regex
npm run test:e2e         # Playwright against a fresh build
npm run package:linux    # an AppImage for Linux (package:mac, package:win too)
```

## Contributing

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you open a pull request, and
start with the [codebase tour](./docs/codebase-tour.md) if the code is new to
you. AI agents working in this repository follow [AGENTS.md](./AGENTS.md).

Please report security problems privately, as described in
[SECURITY.md](./SECURITY.md).

## Releases

The `Release` GitHub Actions workflow runs every night at 02:17 UTC. It tests
and packages the changes since the last `vX.Y.Z` tag, signs and notarizes the
macOS app, then tags the built commit and publishes both installers and update
feeds. A night with nothing new is skipped. [Releasing](./docs/releasing.md) covers version bumps, recovery
of a failed publication, and the manual fallback.

## License

Codara Studio is open source under the [MIT License](./LICENSE), copyright
Codara Solutions. Use it, modify it, redistribute it and build on it,
commercially or otherwise. Keep the copyright and permission notice with copies
of the software.
