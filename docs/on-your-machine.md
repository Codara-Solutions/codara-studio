# What Codara writes on your machine

Codara Studio keeps everything in one folder. It does not edit the agent
CLIs' own config or logins unless you turn on **Codara tools in other apps**,
and the few other places it writes are listed below, so you can audit them or
undo them. Paths are for macOS and Linux; on Windows `~` is your user profile
folder.

## Codara's own folder: `~/.codarastudio/`

Set `CODARA_HOME_DIR` to use another location. Older installs used `~/.Cora`,
`~/.Codara` or `~/.SparkAgent`; those are migrated on first start. Files with
a `spark-` prefix keep the product's old name for compatibility.

| Path | Contents |
|---|---|
| `spark-state.json`, `spark-settings.json`, `spark-preferences.json` | Workspaces and tabs, settings, and UI preferences. The OpenRouter key in the settings file is encrypted by the operating system (Keychain on macOS, DPAPI on Windows, libsecret or KWallet on Linux). Where no encryption is available, as on Linux without a keyring, it stays in plain text and the file is readable only by you. |
| `runs/<id>/run.json`, `runs/<id>/events.jsonl` | Every Cora run: transcript, workers, board, and an event journal. A run that had a whiteboard in an older version keeps it in its `run.json`; Codara no longer shows it and leaves it as it is. |
| `memory/` | Cora's memory, global and per workspace, as plain markdown you can edit. Lines Cora saves with `codara_remember` (tagged `[cora ...]`) stay until you or Cora remove them; lessons it records on its own (tagged `[auto ...]`) expire after 30 days. |
| `scheduler.json` | Left by older versions: the automations you had saved. Codara no longer reads or runs them, and does not delete the file. |
| `workspace-status.json` | The status and one-line note you set on a workspace yourself, with its five latest checkpoints. A workspace's entry is dropped when you delete the workspace. Agents' own notes are kept in memory only and go with their tab. |
| `cos/<workspace>/` | Each workspace's task list: `tasks.jsonl`, the log of every change, `TASKS.md`, the list as you and agents read it, and `verify/`, the output of each check the verify gate ran. `cos/workspace-origins.json` holds each workspace's `origin` URL as it was when you added the workspace; the verify gate fetches from nothing else. Credentials typed into a task or inbox item are replaced by `[redacted]` before they are written. |
| `notifications.json`, `notification-mutes.json` | The notification center's history (at most 200 rows; read rows are dropped after 7 days, any row after 30) and the sources you muted. A history file that cannot be read is kept beside it as `notifications.json.corrupt-<time>`. |
| `notes/` | Markdown copies of the notes you kept in the Notebook, which an earlier version had. Studio makes them once, at the first start without the Notebook, and never touches your files or the original notes again. `notes-copied.json` records that it did. |
| `onboarding.json` | Whether the first-run guide is done. |
| `gpu-drawing.json` | Only on Linux with native Wayland, while **Draw with the graphics card** is on or after Codara turned it off: the process id of the run using the graphics card (removed when it quits normally), and why and when Codara turned the switch off after a graphics driver crash or an unclean exit. Deleted when you turn the switch on again. See [Draw with the graphics card](./shortcuts-and-settings.md#draw-with-the-graphics-card). |
| `terminal-scrollback/` | Each local terminal pane's recent output, one file per pane (mode 0600, in a 0700 folder), so a pane reopened after a quit, an update or a crash shows what it printed before. Up to 3,000 lines and a few MB per pane and 64 MB in all, oldest first out. A file is deleted when you close its pane, when it has not been written for 30 days, and all of them when you turn off **Keep terminal output across restarts** (Settings, Sessions). It holds whatever the pane printed, so treat it like your shell history. SSH panes are never saved here; see [Terminal history on an SSH host](#terminal-history-on-an-ssh-host). |
| `agent-socket.json` | The loopback address and token of the running app (mode 0600), rewritten on every start. |
| `hooks/`, `hooks/processed/` | Claude Code hook events and Codex turn-complete events, one JSON file each. Processed files are kept for 24 hours. |
| `claude-hooks/` | A durable copy of the hook script, so the hook survives app updates. |
| `pane-mailbox/` | For each Claude Code session Codara started, a mark that its hooks listen (`<pane>.ready`, removed when the session ends) and, for a second or two, a message from Codara to it (the CI failure line, Explain more) until its hook takes it. Readable only by you. |
| `codex-hooks/` | A durable copy of the Codex notify script (`codara-codex-notify.py`), for the same reason. |
| `builtin-mcp.json` | The CLIs you switched the Codara Studio MCP server off for. |
| `skill-origins/receipts/`, `skill-origins/backups/` | Where each skill you imported in the Capability Center came from (the git address, branch or tag, commit and folder, or the folder or zip), one JSON file per skill folder (mode 0600), with the last update check. `backups/` keeps the version the last update replaced, so **Roll back** can restore it. Nothing is written inside the skill folders. |
| `integrations/` | What Codara passes to the Claude Code and Codex sessions it starts, rewritten at every start: `claude/settings.json` (the hooks, given with `--settings`), `claude/mcp-<mode>.json` (the `codara-studio` server, given with `--mcp-config`), `codex-notify.json` (your own Codex `notify`, which Codara's chains to), and `claude/args.txt`, `codex/args.txt` for the commands you type in a Codara pane. |
| `global-config-cleanup.json`, `backups/global-config-cleanup/<time>/` | The one-time removal of what earlier versions wrote into your Claude Code and Codex config: a report, and a backup of every file it changed with a `manifest.json`. |
| `pi-agent/` | Cora's Pi state: the Cora side of each account (`accounts/<id>/auth.json`), Cora's Pi sessions (which keep what you typed, keys included), `pasted-keys/<run>.json`, the keys you pasted into each run so the run's files keep them replaced after a restart (mode 0600, in a 0700 folder, deleted with the run), the MCP bridge config of each running session and its `.status.json` connection report (no secrets), `skills/` for skills only Cora should load, and a `settings.json` holding Cora's provider retry budget (mode 0600; other keys you add there are kept). Cora never reads your own `~/.pi`. |
| `claude-cli/` | Claude Code accounts: each account's login (`accounts/<id>/login.json`, mode 0600) and the one slot every Codara terminal on a Codara account runs in (`live/home`, its `CLAUDE_CONFIG_DIR`). |
| `codex-cli/`, `grok-cli/` | One private home per Codex or Grok account (`accounts/<id>/...`), its `CODEX_HOME` or `GROK_HOME`. |
| `chat-engine/` | Chat with agents (mode 0700): messages waiting to be sent, with their pictures (`sessions/`), and the folders you said you trust when Chat asked (`trusted-folders.json`; delete it to be asked again), and the chats you asked to continue when a usage limit resets (`continue.json`). The conversations stay with each agent. |
| `shell/active-cli-env` | Which account home running Studio shells should follow. |
| `spark-remote-hosts.json`, `spark-known-hosts.json`, `spark-remote-secrets.json` | SSH workspaces: saved hosts, pinned host keys, and passwords or passphrases encrypted by the operating system (if encryption is unavailable, they are not saved). |
| `computers/` | [Other computers](./other-computers.md): this computer's identity (private key mode 0600), the computers it may connect to, the ones it lets in, and whether it lets any in. |
| `server/` | Only on a computer that runs the server without a screen: its own `computers/`, its folders and chats (`server.json`), messages that wait (`sessions/`), the socket its commands use, and with the service a copy of the program (`app/`). `codara-studio service install` also writes `~/.config/systemd/user/codara-studio.service`, or on a Mac `~/Library/LaunchAgents/com.codara.studio.server.plist`. |
| `remote/` | Remote access: the desktop's identity (private key mode 0600), paired devices and the mutation ledger. |
| `feedback.json` | For automatic reports, local fingerprints of the last week of submissions, without report text. For Codara staff and maintainers only, also the feedback admin token or the GitHub-backed reports session from Settings, About, each encrypted by the system keyring (never in plain text). A random installation ID written by earlier versions may remain; nothing sends it. |
| `logs/main.log` | The main-process log, capped at 1 MB with one rotation. |
| `logs/worktree-audit.jsonl` | One line for every worktree an agent created, removed or was refused, and every removal from Clean up worktrees or from a row in the rail (mode 0600): ids, paths, branches, commits and the reason, never tokens. Rotated once at 5 MB. |
| `diagnostics/` | The freeze and crash record shown in Settings, About (files mode 0600). `hangs.jsonl` has one line for each time the main process stopped answering for 5 s or more, and for up to 6 shorter stalls of 1 s or more an hour (marked `"kind":"stall"`): how long, whether it recovered, CPU and memory, the recent events, and the stack of the blocked JavaScript when it could be read; it is rotated once at 512 KB. `hang-pending.json` marks a freeze still under way, so one that ended in a quit or a crash is recorded at the next start. `breadcrumbs.json` and `breadcrumbs.previous.json` keep the last 200 notable log lines of this session and the one before, with tokens, email addresses and your home folder removed. |
| `crash-dumps/` | Crash reports (minidumps) that Electron's Crashpad writes when the app or one of its processes crashes. They hold process memory and never leave the computer: uploading is off. At most 20 reports and 64 MB are kept; the oldest go first. |
| `session-index/sessions.sqlite` | The agent session search index (mode 0600, in a 0700 folder, with its `-wal` and `-shm` files): your messages and agent replies in Claude Code, Codex, Grok and Pi, plus Antigravity titles and previews, with each session's title, folder, model and times, and how far each transcript was read. No tool output. It is a cache, except for the kept copies of sessions an agent tool deleted, which it holds only with **Keep sessions the agent removed** on (off by default) and which nothing can build again. **Delete index** (Settings, Sessions) removes it, kept copies included, and turns the search off. See [agent-session-search.md](./agent-session-search.md). |
| `catch-up.json` | Recent agent reports, open and dismissed questions, up to 20 exchanges, 40 short extracts and the agent's last 20 rail notes per session, and one optional pin with its copy text. Closing a pane hides its entries. A session identified by workspace, agent and session ID can restore them for up to 14 days after its last activity. The file holds at most 200 sessions and 3 MB. Older entries can expire sooner to fit. The last visit time for each session is stored in the window's local storage. So are the addresses of the last 200 pull requests Studio saw merged. |
| `workspace-data/<workspace>/catch-up/<session id>.json` | The **Got it record** of one agent session, written each time you press Got it in the Catch-up panel, so the agent can read what you have seen (only for a session whose id Codara knows, such as a Claude Code session). The format is below. |
| `limit-history/` | How full your account limits were over time, for the day view of the Usage page: one JSON file per UTC day (mode 0600, in a 0700 folder) with a time, the provider, an account ID, the limit, the percent used and its reset time. A line is added when a limit Studio reads anyway has changed, and every 15 minutes otherwise. No emails and no tokens: Antigravity names its account only by email, so its ID is a one-way hash made with a random `salt` file kept in the folder. Days older than 400 are deleted. The first start copies what an older version left in `usage-history.jsonl`. Delete the folder to start over. |
| `worktree-sizes.json` | The last measured size on disk of each worktree Clean up worktrees listed (at most 2000), so it opens with sizes. Delete it to measure everything again. |

### The Got it record

One JSON file per agent session, replaced whole at each Got it:

```json
{
  "version": 1,
  "sessionId": "the agent's session id (the file's name)",
  "paneId": "the terminal pane it runs in",
  "workspaceId": "its workspace",
  "gotItAt": 1764460800000,
  "seen": [{ "text": "Should a coupon apply before or after shipping?", "asked": 3, "seenAt": 1764460800000 }],
  "unseen": [{ "text": "A question that came after the screen was drawn", "asked": 1 }],
  "finished": ["What this Got it cleared from Finished"]
}
```

Times are milliseconds since 1970. `seen` are the open questions the user
has marked as read, `unseen` the ones still open and not read. An agent can
read it to tell that a question it keeps asking has been seen, and not ask it
again in the same words. The file is a snapshot taken at Got it: it is
rewritten at the next Got it, not when a report or an answer changes the open
questions, so `gotItAt` says how old it is. It is removed when its pane is
closed, when another session starts in that pane, and when the panel stops
keeping the pane (14 days without a report, or past its 200 panes); turning
the setting on removes any record no kept pane owns. It stays (unread by
Codara) while the setting is off.

## How Codara sessions get its tools

Codara passes its hooks, the `codara-studio` MCP server and the Codex notify
program on the command line of each Claude Code or Codex session it starts,
so a session started anywhere else behaves as if Codara were not installed:

- **Claude Code** gets `--settings ~/.codarastudio/integrations/claude/settings.json`
  (the hooks) and `--mcp-config=.../mcp-<mode>.json` (the server, in the
  `=` form so a prompt typed after it is not read as another config). Claude
  keeps only the last `--settings` it is given, so if you pass your own,
  yours wins and that session runs without Codara's hooks. Under
  `--strict-mcp-config`, Codara adds no server.
- **Codex** gets `-c mcp_servers.codara-studio={...}`, `-c notify=[...]` (which
  runs your own `notify` afterwards with the same payload), and
  `-c tui.notifications=true` when you left that unset. A Codex that Codara
  itself starts in a folder (a worker or an autorun) also gets that folder
  marked trusted for the session, with `-c projects=...`; your
  `config.toml` is not edited.
- **Commands you type** in a Codara pane get the same arguments: the shell
  integration defines `claude` and `codex` functions for that pane only,
  which read `integrations/<cli>/args.txt`. They are not defined if you have
  your own function of that name; an alias such as
  `claude='claude --verbose'` still goes through them in bash and zsh, but
  one that names another path (or a fish or cmd pane) runs the CLI without
  Codara's flags. Management commands (`claude mcp`, `codex login` and the
  like) run untouched.
- **Grok** has no such flags; its Codara account homes carry a copy of your
  `config.toml` with the server added.

The **Codara Studio** switch for each CLI in the Capability Center, MCP
servers, turns the server off for the sessions Codara starts.

## Files owned by other tools that Codara edits

| Path | What Codara does | How to turn it off |
|---|---|---|
| `~/.claude.json`, `~/.codex/config.toml`, and Grok's `config.toml` | Only with **Codara tools in other apps** on (Settings, Behavior; off by default): adds the `codara-studio` MCP server so sessions outside Codara can use it. Turning it off removes the entries. | Leave the setting off. |
| The MCP configs above and a project's `.mcp.json` or `.codex/config.toml` | Only when you add, edit, copy, sync or remove a server in the Capability Center. Writes are atomic, keep the file's permissions and the keys Codara does not edit. | Do not use those actions. |
| Skill folders in `~/.claude/skills`, `~/.codex/skills` or a project's `.claude/skills` and `.codex/skills` | Only when you click **Add** in a CLI column of the Skills section (a copy), **Remove**, or **Update** and **Roll back** on a skill you copied there from git. An update keeps the replaced folder in Codara's `skill-origins/backups/` first. | Do not use those actions. |
| `~/.claude/settings.json`, `~/.claude.json`, `~/.codex/config.toml`, Grok's `config.toml` (once) | On the first start of a version that no longer writes them, Codara removes what earlier versions added: its hooks, its `codara-studio` entries (unless **Codara tools in other apps** is on) and its `notify`, putting your previous `notify` back. Only the entries made for this Codara home go; a Codara started with a temporary home or from a worktree build changes none of these files. Each file is backed up first, and a file you changed in the meantime is left for the next start. Settings, About shows where the backup is. | Not needed: it runs once and touches only Codara's own entries. |
| Your own CLI folders, through a Codara account's links | A Codara account's home links to your `~/.claude` (projects, sessions, skills, agents, commands, plugins, settings, history and the like), `~/.codex` (everything but the login and its caches) or `~/.grok`, so the CLI running in Codara reads and writes that shared state as it would at home. Codara does not write there on its own, and a link target that does not exist is not created. | Use your own login: new sessions then run in your own folder. |
| Your global npm packages | **Install Pi** in Settings runs `npm install -g @earendil-works/pi-coding-agent@~0.85.1` (the Pi line Codara is tested against) once, when you click it. Codara never updates or removes it. | Install Pi yourself, or not at all: until Pi is installed, Cora runs on a Pi build bundled with the app. |
| `~/.cache/spark/shell-integration/` | Staged copies of the shell integration files that Studio terminals source. | No setting yet; worker and agent panes already run without it (`SPARK_NO_SHELL_INTEGRATION=1`). |
| `~/.zshrc`, `~/.bashrc`, `~/.bash_profile` (macOS), fish `conf.d/codara-claude-follow.fish`, your PowerShell profile (Windows) | Only in the installed app, with **Use the Active Claude account in other terminals** on (Settings, Accounts; on by default): one guarded line between `# >>> codara studio claude >>>` markers, so a plain `claude` in other terminals uses the Active Claude account (see [accounts.md](./accounts.md#claude-in-other-terminals)). Only files of shells you use; a missing file is created only for your login shell. Each file is backed up to `~/.codarastudio/backups/claude-follow/` first. Files in a git repository and signed PowerShell profiles are left alone. | Turn the setting off: the lines go. The Windows uninstaller removes them too; on macOS and Linux they do nothing once the app is gone. |
| `~/.claude.json` (MCP servers and trusted folders only) | With the same setting on: MCP servers (`mcpServers`, per folder too), folder trust and `.mcp.json` approvals are kept in step both ways with the active account's copy, so what you add in either place is there in both. Other keys, `oauthAccount` above all, are never written. | Turn the setting off. |
| `~/.claude/settings.json`, `CLAUDE.md`, `keybindings.json`, `history.jsonl` (Windows only) | With the same setting on: these are shared with Codara's accounts through hard links, and when a program replaces one of them the change is copied to your file. If both changed, yours is kept and the other copy goes to Codara's backups. | Turn the setting off. |
| Worktrees Codara makes, and their git folders | [Worktree setup](./worktree-setup.md) copies the ignored files `.worktreeinclude` names from the main checkout and links the folders `.codara/worktree.json` names (never overwriting, never outside the repository), runs the setup commands there, and keeps its status, file list and log in `.git/worktrees/<name>/codara-setup/`. Removing the worktree removes them. | Leave the repository without those two files and your own setup command blank. |
| Your repositories' `.git/info/exclude` | A linked folder git does not already ignore is added under a `# Folders Codara Studio links into worktrees` comment, so it never shows as a change. | Link only folders the repository already ignores. |
| `.worktreeinclude` and `.codara/worktree.json` in a repository | Written only when you save the worktree setup dialog. | Do not save it. |
| Your repositories' refs under `refs/codara/removed-worktrees/` | When an agent removes a merged worktree, its last commit is saved there first, named by date and workspace, so the worktree can be restored. Each is kept at least 30 full days (counted from the end of the UTC day it is named after), then deleted at the next removal or cleanup. | Turn off **Let agents create and remove worktrees** in Settings, Git. |
| `~/Library/Services/Open in Codara Studio.workflow` (macOS) | Adds an "Open in Codara Studio" Quick Action to Finder's right-click menu for the file types Studio previews, rewritten on start when it points at another build. | No setting yet. Deleting the workflow lasts until the next app start. |
| `HKCU\Software\Classes` (Windows only): `SystemFileAssociations\.<ext>\shell\CodaraStudio.Open`, `.<ext>\OpenWithProgids` and `CodaraStudio.Preview` | Adds "Open in Codara Studio" to Explorer's right-click menu and lists Codara Studio under Open With for the file types Studio previews. Default apps are never changed. The uninstaller removes these keys. | No setting yet. |
| `~/Library/Application Support/Codara Studio/open-with/Codara Studio (dev).app` (macOS, dev runs only) | A stand-in app registered with Launch Services so Finder's Open With lists a dev build. | A dev run (`npm run dev`) installs none of these Finder or Explorer entries unless `CODARA_DEV_OPEN_WITH=1` is set and it runs on your real data (`--real-data`). |
| `%APPDATA%\powershell\Community\Terminal-Icons\*.xml` (Windows only) | Deletes a cache that breaks the Terminal-Icons module inside Studio terminals. | Not configurable. |
| Git refs in your workspace repository: `refs/spark/runs/<run>` and `refs/spark/undo/<run>` | Cora snapshots the workspace before each message so **Undo message and code** can restore it. That undo asks for a second click, puts back every file changed since the message (and removes files created since), and first saves the files as they were on `refs/spark/undo/<run>`, so an undo can be reversed with `git checkout refs/spark/undo/<run> -- <path>`. Neither ref moves a branch or HEAD. | Deleting the chat removes both refs. |
| The same `refs/codara/removed-worktrees/` refs, from Clean up worktrees | When you remove a worktree there, its last commit is saved first (also when only git's record of a gone folder is cleared), named by date and workspace (or `wt-<hash>` when no workspace shows it), and uncommitted changes you confirmed deleting are saved as a commit under the same name ending in `-changes` when they are small enough (ignored files never are). A removal that fails keeps them, since git may already have deleted part of the folder. They are kept at least 30 full days like the others. | Do not remove worktrees from the cleanup screen. |
| `<tmpdir>/spark-terminal-notify.log` | A diagnostic trail of agent state changes in terminals (no terminal content). | Set `SPARK_TERMINAL_NOTIFY_LOG=0`. |

Your logins are never written: not the `Claude Code-credentials` Keychain
item, `~/.claude/.credentials.json`, `oauthAccount` in `~/.claude.json`,
`~/.codex/auth.json` or Grok's `auth.json`. Codara reads only who they are
signed in as, and once, when **Use the Active Claude account in other
terminals** first takes effect, the MCP sign-ins stored next to your Claude
login, to copy the ones the active account lacks. Start Codara with `SPARK_CODEX_NOTIFY=0` to leave Codex's
`notify` out of the sessions it starts.

For Pi, Codara reads without editing: while a Pi pane runs, it lists the
session files of that folder in `~/.pi/agent/sessions/` (names and
modification times, never their contents), so the pane can come back in the
same Pi session when Codara reopens. It records the session id in
`agent-session-starts.json`. Cora itself never reads `~/.pi`.

With agent session search on (the default), Codara also reads the
transcripts in `~/.claude/projects/`, `~/.codex/sessions/`,
`~/.codex/archived_sessions/`, `~/.grok/sessions/` and `~/.pi/agent/sessions/`
to build its search index, without changing them (see
[agent-session-search.md](./agent-session-search.md)).

The Usage page and the Activity widget read the same folders for token counts,
compressed Codex sessions (`.jsonl.zst`) included. Claude Code deletes old
transcripts, so days with none left come from the daily totals it keeps in
`~/.claude/stats-cache.json`.

For Codex panes, Codara also reads the session file Codex is writing
(`~/.codex/sessions/.../rollout-*.jsonl`) from its end, looking only for the
turn started, turn complete and turn aborted records, so a finished turn is
announced with Codex's own last message even without the notify program.

Everything about accounts is explained in [accounts.md](./accounts.md).

## Terminal history on an SSH host

**Save terminal history on SSH host**, in an SSH workspace's menu, is off by
default and set per workspace. While it is on, Codara writes one file per
pane to `~/.codara-terminal-history/` on that host (mode 0600, in a 0700
folder), about every 10 seconds while the pane prints. Nothing is copied to
this computer, and the local setting **Keep terminal output across restarts**
does not affect it. What the file holds depends on the pane:

- **A plain shell, or an agent running without tmux:** the last 256 KiB it
  printed, secrets included and not encrypted. A reopened pane shows up to
  3,000 lines of it.
- **An agent running in tmux:** only which tmux session the pane belongs to,
  no output. tmux keeps the output in its own memory (up to 50,000 lines)
  until the session ends, whether saving is on or off. A reopened or
  reconnected pane reads up to 3,000 lines from it.

Local and SSH history are kept and deleted differently:

| When you | Local panes | SSH panes |
|---|---|---|
| Quit or restart Codara | Kept, shown when the pane reopens. | Kept, shown when the pane reopens if saving is on. |
| Close a pane | Its file is deleted. | Its file stays on the host. Closing an agent pane also ends its tmux session, and the output tmux held goes with it. |
| Turn the setting off | Every file is deleted. | Saving and restoring stop. Files already on the host stay. |
| Choose **Clear saved terminal output** | Every file is deleted. | Nothing changes; the size shown does not count them. |
| Do nothing | Deleted after 30 days without a write, or oldest first above 64 MB. | No expiry and no total limit. |

Output a plain shell prints while saving is off is not saved when you turn it
back on, unless a program prints it again. For an agent in tmux, that output
can still appear in the pane, because tmux kept it, but Codara does not write
it to the file. To delete SSH history, turn saving off and remove
`~/.codara-terminal-history` on the host.

## Environment variables in Studio terminals

Codara sets these in the terminals it opens. They are the contract with child
CLIs, hooks and the MCP server, and keep the legacy `SPARK_` prefix.

| Variable | Meaning |
|---|---|
| `SPARK_PANE_ID`, `SPARK_AGENT_PANE_ID` | The Codara pane the process runs in. The hook script tags its events with it. |
| `SPARK_IN_CHAT` | `1` for an agent Studio runs in its Chat, so its tools suggest drawing there and hold back in a terminal. |
| `SPARK_HOOK_URL`, `SPARK_HOOK_TOKEN` | Where agents in the pane report hook events. |
| `SPARK_HOME_DIR` | The Codara home, for hooks and MCP children (the same folder as `CODARA_HOME_DIR`). |
| `SPARK_MCP_MODE`, `SPARK_RUN_ID` | In worker panes: which MCP tool set to expose, and which run the worker belongs to. |
| `SPARK_TERMINAL` | Marks a Studio terminal. |
| `SPARK_NO_SHELL_INTEGRATION`, `SPARK_USER_ZDOTDIR`, `SPARK_FOLLOW_ACTIVE_ACCOUNT` | Shell integration controls. |
| `SPARK_AGENT_ARGS_DIR` | Where the pane's `claude` and `codex` functions find the arguments Codara adds (`~/.codarastudio/integrations`). |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME` | Point the CLI at the Active Codara account's home. Not set when you use your own login. |

A Studio terminal is a terminal of its own, even when you started Codara from
another one. It does not inherit the launching terminal's name or pane
address (`TERM_PROGRAM`, `WEZTERM_PANE`, `TMUX`, `KITTY_WINDOW_ID` and the
like), so a tool that opens something "in the current pane", such as a script
calling `wezterm cli split-pane`, cannot reach the window Codara was started
from. Its `TERM` is always `xterm-256color`.

Terminals do not get the agent socket's token. Tools that call the app, such
as the Codara Studio MCP server and the `cora` CLI, read its address and
token from `agent-socket.json`. Only Cora's processes for an imported pull
request get `SPARK_AGENT_SOCKET` and `SPARK_AGENT_TOKEN`, with a token scoped
to that run, and they are not terminals.

With your own login Active, Claude Code, Codex and Grok get no home variable
from Codara and run in your own `~/.claude`, `~/.codex` and `~/.grok` (or
your own `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME`, if you set one),
exactly as in any other terminal.

## Sleep

**Keep awake** (Settings, General, Sleep) changes no power setting. It asks
the system for a hold that belongs to the Codara process and ends with it.
**Keep the screen on** adds a hold on the screen that ends the same way.
With **Keep awake with the lid closed** on, a Linux laptop also gets a child
process, `systemd-inhibit --what=sleep:handle-lid-switch --mode=block cat`,
while Codara holds the computer awake. It is listed by `systemd-inhibit
--list` as Codara Studio and exits with Codara. While it runs, a suspend
you start yourself is held off too. See
[shortcuts-and-settings.md](./shortcuts-and-settings.md#keep-the-computer-awake).
On a Mac laptop the child is `osascript`. It tells the kernel not to sleep on
a closed lid, and puts that back when Codara lets go or ends.

## Network

Supported installed builds read the release manifest at
`https://studio.codarasolutions.com/releases/` on launch, every six hours
and after a sleep of at least 30 minutes. **Settings → About → Check for
updates** checks immediately. Updates download automatically and install on
quit. Development builds skip the updater.

With background fetch and push or PR alerts on, Studio uses your GitHub CLI
login to check up to 32 repositories directly at `api.github.com`. It sends
neither your CLI token nor the list of repositories to Codara for these
checks. Alerts can lag behind GitHub. CI and individual PR watches have
separate settings.

**Settings → Git → Remotes → Live GitHub events** starts off, including on
upgrade. Teams with their own HTTPS route can add instant delivery.

1. Enable background fetch and live events. Forward only your webhook route
   to `http://127.0.0.1:43941/github` while Studio is listening. Preserve the
   original JSON bytes, GitHub event, delivery and signature headers. Your
   route sees full webhook payloads.
2. Under **Signed webhooks**, select a repository and create and copy its
   signing secret. Studio encrypts it with the system keyring. Use a separate
   secret for each repository.
3. In that repository’s GitHub webhook settings, enter your public HTTPS
   route and the copied secret. Choose JSON, push and pull request events.
   The last delivery time in Studio includes GitHub’s test ping.

Studio accepts signed deliveries up to 2 MiB. A delivery can trigger a targeted
fetch even with alerts muted. Turning off live events closes the listener
and leaves direct checks running. Manage existing GitHub App installations,
webhooks and forwarding routes separately. Studio never changes those for you.

Studio also connects to the sign-in providers you use and, if you turn on
remote access, to the Codara relay. **Send feedback** (Settings, About, or the
command of that name) sends `https://studio-feedback.codara.cloud` only what
you type, the app version, your operating system, and your email if you add
one. A maintainer who signs in under **Settings, About, Reports from users**
also connects to the same service to read reports, and to GitHub in their own
browser to sign in; GitHub returns the browser to Studio on `127.0.0.1`, port
17893, 23719 or 29461, which is open only while signing in.

Agent reports go to the same service with the app version and OS, without
contact details or an installation ID. Studio always shows you feedback an
agent wrote, including a `/report`, and sends it only if you press Send. For
problem reports, which hold issue categories and a short description,
**Settings > Privacy** and the welcome screen offer **Never send**, **Ask me
every time** (the default) and **Send automatically**. Only the last sends
without showing you the report. Studio omits the description if it contains
words outside a limited vocabulary. Studio does not attach transcripts or
logs. The service uses a temporary hash of the network address for rate
limiting.

Freezes and crashes are recorded only on your computer, and
**Export diagnostics** in Settings, About writes them to a zip you choose
where to save, with tokens, keys, email addresses and home folder paths
removed.
