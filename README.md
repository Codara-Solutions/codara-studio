<p align="center">
  <img src="./docs/images/codara-studio.svg" width="64" height="64" alt="Codara’s silver double C on graphite">
</p>

<h1 align="center">Codara Studio</h1>

<p align="center"><strong>The desk for your coding agents.</strong></p>

<p align="center">
  Run Claude Code, Codex, Grok, Pi, Oh My Pi and Antigravity side by side,
  with your editor, browser, Git changes and task board in the same window.
</p>

<p align="center">
  <strong><a href="https://studio.codarasolutions.com/download">Download for macOS or Windows</a></strong>
  &nbsp; <a href="https://studio.codarasolutions.com/demo">Try&nbsp;the&nbsp;demo</a>
  &nbsp; <a href="#build-from-source">Build&nbsp;on&nbsp;Linux</a>
</p>

![A Claude Code chat in Codara Studio beside the built-in browser showing the page it changed, with workspaces and Source Control on the left](./docs/images/studio-chat-and-browser.webp)

*Claude Code adds an elevation chart to a trail guide. All four screenshots use sample projects.*

## What you can do

<p>
  <a href="#six-agents-one-window">Chat&nbsp;and&nbsp;Terminal</a> ·
  <a href="#a-board-that-checks-the-work">Board</a> ·
  <a href="#review-before-you-commit">Review</a> ·
  <a href="#git-and-github">Git&nbsp;and&nbsp;GitHub</a> ·
  <a href="#files-and-notebooks">Files&nbsp;and&nbsp;notebooks</a> ·
  <a href="#a-browser-agents-can-use">Browser</a> ·
  <a href="#remote-machines-and-your-phone">SSH&nbsp;and&nbsp;phone</a> ·
  <a href="#automations">Automations</a>
</p>

## Six agents, one window

Studio runs the agent CLIs installed on your computer with the accounts you
already use. Choose **New session**, pick **Chat** or **Terminal**, then select
an agent. Both views show the same running agent, so you can switch at any
time without starting a second one.

- **Workspaces** keep each project's tabs, splits and terminals together.
  Organize projects into groups with icons and colors. An optional
  [team setup](./docs/team-projects.md) connects local folders to repositories,
  shared documents and an existing memory provider.
- **Chat** offers `/` commands, `@` file references and up to six images per
  message. Expand tool steps to see what ran or inspect a failure.
- **Delegate** gives a task to another agent in its own session. For example,
  ask Codex to review a change while Claude Code works on the next file.
  Follow the child session from its parent or copy a tab link to message an
  existing agent through Studio's MCP server.
- **MCP & skills** shows which tools and skills are available to each agent.
  Connected agents can show interactive comparisons alongside their answers.
- **Models** and reasoning levels can be changed from the chat in Claude Code,
  Codex and Pi.
- **Session search** finds past conversations by their words. Resume, fork
  or delete a local session where the agent supports it.
- **Catch-up** follows the selected session and shows open questions, the latest
  update and anything the agent pinned for you.
- **Notifications** tell you when an agent finishes or needs an answer.
- **Usage** shows token counts, costs and account limits where the agent
  supplies them.
- **Sleep** frees the memory of idle agents and resumes them when you return.

Some views depend on the agent or the system. On Windows, Chat is a read-only
transcript and you type in Terminal. Remote workspaces open agents in Terminal.
Antigravity shows its terminal output in Chat, and session search covers only
its titles and previews.

## A board that checks the work

![The Codara Studio board with tasks in the Needs you, Ready, Working, Done and Inbox lanes, assigned to different agents](./docs/images/studio-board.webp)

Write a task, say what done means, then drag it to **Working** and choose an
agent. Agents connected to Studio can add and update tasks on the same board.

A task moves to **Done** only when the checks in your repository pass. You list
those checks in `.codara/verify.json` on the base branch. Without that file, a
finished task waits in **Needs you** for your decision.

Use **+** on the tab strip to open the board, workspace notebook or results
in a tab. Use **+** in a terminal to open one alongside your session.
Keep notes in the workspace notebook and check recent replies in **Catch-up**.

## Review before you commit

![Review changes showing a unified diff of the trail guide and two notes for the agent](./docs/images/studio-review.webp)

**Review changes** puts every edit in one place. Look at uncommitted work or
compare your whole branch with its base.

- Leave notes on a line, a range, a file or rendered Markdown.
- Mark files as reviewed and see which ones changed since.
- Send all your notes to an agent in one message.

## Git and GitHub

- Stage, commit, stash and browse history in **Source Control**.
- See which agent changed which files.
- Choose a connected Claude Code, Codex or Antigravity model under
  **Settings → Git** to draft commit messages. Review the files you stage
  first. With nothing staged, drafts can include untracked changes.
- Give each task its own Git worktree so agents can work in parallel, each
  on its own branch in a separate folder. [Setup steps](./docs/worktree-setup.md)
  can copy settings and install dependencies.
- Open, follow and merge pull requests, browse issues, and get an alert when CI
  fails. This part uses the GitHub CLI, `gh`.

## Files and notebooks

![A Jupyter notebook in Codara Studio with a table and a chart, beside the file explorer](./docs/images/studio-notebook.webp)

- **Code** opens in an editor with search, split views and an optional Vim mode.
- **Markdown** has visual editing, slash commands, source and preview modes.
  Preview Mermaid diagrams and math.
- **Tables** let you sort and filter data, resize columns and read long values
  below the grid. Open a local SQLite database to browse its tables.
  Choose a paper background for reading or match the app theme.
- **Previews** cover images, SVG, PDF, video, audio, Word, PowerPoint, Excel,
  CSV, SQLite and HTML. Older `.doc`, `.ppt` and `.xls` files and OpenDocument
  spreadsheets are not supported. **Edit** on a Word document changes its text,
  bold, italic and underline, and leaves the rest of the file as it was.
- **Whiteboards** are saved as `.coraboard` files in your project.
- **Jupyter notebooks** open, edit and run in local workspaces.

Studio asks you to trust a notebook before it runs any code. Cells use the
Python 3 on your computer and do not use a project's virtual environment. New
runs show text results. Text and images already saved in the file are displayed
too.

## A browser agents can use

Open your site next to the chat. Point at an element, leave a comment or record
your steps, then send them to the agent. You can also check your page at
different device sizes.

Agents connected to [Studio's MCP server](./docs/mcp-tools.md) can open pages,
click, type, take screenshots and read the console and network. You see the
agent's pointer as it works and can stop it at any time.

For sites you're already signed in to, [add Codara Studio to Chrome](https://chromewebstore.google.com/detail/codara-studio/naefnckhpahogojgfpgbhaomphahamfh).
Match the six-digit code in Studio and the extension, then choose which tabs
to share with agents. The [Chrome extension](./extensions/chrome/README.md)
also works in Edge and Brave. The [Firefox extension](./extensions/firefox/README.md)
requires Firefox 153 or later and a developer install for now.

## Remote machines and your phone

**SSH workspaces** open a folder on another machine, with its files and
terminals. Ports are forwarded for you. With tmux 2.1 or newer on that machine,
Claude Code, Codex, Grok and Pi can keep working after you close Studio or lose
the connection.

**Phone access** is optional and requires the separate Codara phone app.
If you have the companion app, you can follow runs, use
terminals, browse files, handle pull requests and get notifications from
anywhere. It is off until you turn it on. Pairing happens on your local network,
and you approve each phone on your computer. A paired phone can do nearly
everything you can do at the computer, so
pair only phones you control. [Remote access](./docs/remote-access.md) explains
the security design.

## Automations

Start a job on demand, on a schedule, or when a folder or branch changes. A new
pull request, a failed CI run or another automation can start one too. Combine
agents with shell, script, HTTP, file and notification steps.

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
   A short guide checks your tools, connects an account and helps you pick a
   project folder.
2. Choose **New session**, then **Chat** or **Terminal**, then an agent. For a
   plain shell, press Cmd+T on Mac or Ctrl+T on Windows and Linux.
3. Ask for something small, such as a summary of the project.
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
| Open the board, notebook, results or Catch-up | Click **+** in the tab strip. |
| Review changes | Click the review button at the top of Source Control. |
| Open automations | Press Cmd+Shift+A on Mac or Ctrl+Shift+A elsewhere. |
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
| [Share as link](./docs/share-links.md) | See how sharing a page by link will work. It is not available yet. |
| [Remote access](./docs/remote-access.md) | Pair a phone and understand what a paired device can do. |
| [Team projects](./docs/team-projects.md) | Connect workspaces to shared documents and an existing memory provider. |
| [What Codara writes on your machine](./docs/on-your-machine.md) | Audit or undo every file and setting Codara touches. |
| [The `cora` CLI](./docs/cli.md) | Inspect legacy runs from a terminal. |
| [Whiteboards and review](./docs/whiteboard-review.md) | Read older project maps and review records. |
| [Glossary](./docs/glossary.md) | Look up a term such as run, worker, loom or pass. |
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
feeds. A night with nothing
new is skipped. [Releasing](./docs/releasing.md) covers version bumps, recovery
of a failed publication, and the manual fallback.

## License

Codara Studio is open source under the [MIT License](./LICENSE), copyright
Codara Solutions. Use it, modify it, redistribute it and build on it,
commercially or otherwise. Keep the copyright and permission notice with copies
of the software.
