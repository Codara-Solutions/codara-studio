# Getting started

This page takes you from download to your first agent session: installing
the app, what the first-run guide checks and installs, and what to try once
it is done. The last section has notes for contributors who work on the
guide itself.

## Install

Download the app from
[studio.codarasolutions.com](https://studio.codarasolutions.com).

- **macOS:** open the `.dmg` and drag Codara Studio to Applications. Builds
  are signed and notarized.
- **Windows:** run the installer. Builds are not signed yet, so SmartScreen
  warns on first run; [SECURITY.md](../SECURITY.md) shows how to check the
  installer's hash before you continue.
- **Linux:** there is no download yet. Build an AppImage from source with
  `npm install && npm run package:linux` (see the
  [README](../README.md#build-from-source)).

The app updates itself: a new release is announced to running apps within
seconds of being published.

## The first-run guide

On a fresh install (no workspaces yet) Codara opens one small screen with the
two things a first session needs. Both are optional: **Skip for now** or
Escape leaves at any point, and nothing is installed or signed in to until you
press for it.

1. **Choose an agent.** Codara looks for agents on this computer. One that is
   installed and signed in shows **Ready** and needs nothing. Otherwise its row
   offers **Install** or **Sign in**. A login you already use in your terminal
   counts.
2. **Choose a folder.** Your project, or an empty folder. Files stay where they
   are. With an agent ready, this press also closes the guide.

The home page then points at its message box, with two example tasks to start
from. The hint goes away once something is in the box.

If you quit halfway, the guide opens again next time. Later, open it from
Settings, General, **Setup guide**. `~/.codarastudio/onboarding.json` only
notes whether it is done.

### Agents and tools

**More agents and tools** shows the optional ones too:

| Tool | What it is for |
|---|---|
| Claude Code, Codex, Grok, Antigravity | The agents, for a Claude, ChatGPT, Grok or Google account. |
| Pi, Oh My Pi | Open source agents that work with many providers. |
| Git | Source control and worktrees (separate copies of a project). |
| Python 3 | Runs the hook that lets Codara follow Claude Code activity. |
| Node.js | Runs JavaScript projects and their tools. |

A tool only counts as installed when it actually runs: a Python 2 binary, or
the Windows Store placeholder for Python, does not pass. An agent that is there
but does not start shows **Not starting** with its location, and Studio does not
install over it.

**Install** shows the exact command and where it comes from. Nothing runs
until you choose **Install now**. The same row appears in Settings > Accounts
on the home page and in New session:

| Tool | Installer |
|---|---|
| Agents, any platform | The vendor's own installer (`curl ... \| bash`, or PowerShell on Windows). It needs neither Homebrew nor npm. |
| Git, Python, Node.js on macOS | Homebrew |
| Git, Python, Node.js on Windows | WinGet |
| Anything else | A link to the official setup page. Studio looks again when you come back, or press **Check again**. |

Only one installer runs at a time, and you can leave the guide while it does.
Its output is under **Details**. A failure says what went wrong and offers
**Retry** and the official guide. Studio finds the new tool without a restart,
also when its folder (such as `~/.local/bin`) is not on your `PATH`.
Terminals that were already open may need to be reopened to see it.

### Signing in

**Sign in** opens your browser. It is the same sign-in as Settings, Accounts,
so everything in [accounts.md](./accounts.md) applies.

Studio discovers tools you have installed. Its updater skips missing tools
and waits for active sessions to finish. Pi uses your installed CLI. Studio
supplies a session extension for the MCP servers you choose in **MCP & skills**.

## Your first session

1. Open a workspace. With no tab open it shows the [home page](#the-home-page):
   type what you want built, choose an agent and press Enter. To start
   without a message, pick **Chat** or **Terminal** and choose Claude Code,
   Codex, Grok, Pi or Antigravity. **Open shell** gives you a plain terminal.
2. In Chat, use Shift+Enter for another line. Type `/` for commands, `@`
   for files. To bring in another agent, ask for it, for example "ask Codex
   to review this". **Subagents** shows who is at work and who has finished. Hover
   over the pane and use the button beside the drag handle to move the
   session between Chat and Terminal.
3. Use Terminal to sign in or to use a screen only the CLI has. Remote
   workspaces open in Terminal.
4. Choose **Past sessions** on the home page, or **Resume a session** in the
   rail, to find earlier work.
   [Session search](./agent-session-search.md) explains what each CLI saves.

### The home page

A workspace with no tab open shows it. **Home** in the tab strip's **+** menu
or Mod+Shift+O opens it as a tab beside your work, one per workspace. What
you start there takes the tab's place.

- The message box takes images, `@` files and `/` commands, and remembers the
  last agent, model and effort. Models and commands of an agent appear once it
  has run in Chat.
- **Past sessions** (or `/`) lists what you did before. Enter opens a session
  the way you last used it; each row also has **Chat** and **Terminal**.
- In an SSH workspace there is no message box here: pick an agent and its chat
  opens. The agent runs on that machine, with its own install, sign-in and
  settings. It stops when Studio closes or the connection drops, and the chat
  continues from its saved conversation. Antigravity opens in Terminal there.

Below are widgets: your activity, the limits of each connected account with the
past week, tokens and cost. **Edit widgets** adds more, and removes, resizes and
moves them. Drag a widget to where the outline shows, or focus its header and
use the arrow keys. **Default** makes this page the one every workspace you have
not changed shows, or goes back to a default.

The status widget reads the public status pages of the services you keep
selected, while the page is visible.

### Catch up on a session

Select a pane to see its pending questions and recent turns under the
file tree. Open a file to see an overview of the workspace. If you resume
the same CLI session in that workspace, Studio can restore its recent
thread and pin when the CLI supplies a stable conversation ID.

Try asking a connected agent to “Pin the test command in Catch-up as a
snippet.” **Copy** copies the exact text. **Dismiss** clears the note.
Each session has room for one pin. The local thread works without an
extra model call. [Studio tools](./mcp-tools.md) describes the pin and
how agents can leave each other short notes in a workspace.

### Undo

In an idle session with an empty draft, **Undo** opens the agent's own
history controls. Codex can restore the most recent prompt directly in
supported Linux sessions. For the other agents, finish choosing the message
in Terminal. Choose the conversation-only option to leave files alone.

Keyboard shortcuts are in
[shortcuts-and-settings.md](./shortcuts-and-settings.md), and
[glossary.md](./glossary.md) explains the terms you will see.

## For contributors

- The guide's code is `src/renderer/src/components/onboarding/` (UI),
  `src/main/onboarding.ts` (tool checks and installers) and
  `src/shared/onboarding.ts` (saved progress, tool catalog). Its agent list is
  `AccountsSettings` with `guided`.
- Renderer hot reload does not reload the main process. After adding an
  onboarding IPC handler, stop and restart `npm run dev`; until then the
  guide shows a restart notice and can still be closed.
- `npm test -- onboarding` covers tool detection, installer routing,
  concurrency, failed installs and saved progress without installing
  anything. `tests/e2e/onboarding.spec.ts` covers the first-run UI and
  `tests/e2e/agent-install.spec.ts` every install state, both with simulated
  installers and sign-in.
- Before a release that changes the guide, also try a real install and
  browser sign-in on clean macOS and Windows machines, including one without
  Homebrew or WinGet.
