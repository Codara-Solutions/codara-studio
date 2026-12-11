# Keyboard shortcuts and settings

This page lists every keyboard command with its default chord, then walks
through the tabs of the Settings dialog and the separate Capability Center so
you know where each option lives. Press `Mod+Shift+/` in the app for the same
shortcut list as a cheat sheet.

## Shortcuts

`Mod` is Cmd on macOS and Ctrl on Windows and Linux. Every command can be
rebound or unbound in Settings, **Keybindings**. A command marked "(unbound)"
has no default chord; bind one there to use it from the keyboard. The defaults
come from `src/renderer/src/shortcuts/commands.ts`, and the command id is what
the Keybindings tab and that file call it. A chord you bind yourself wins over
a default on the same keys, so a default added in an update never takes over
a chord you already use.

Pointing at an icon in the rail header, the title bar or the tab strip shows
its name and, when it runs one of these commands, its keys as you bound them.
The first tooltip waits half a second; the next ones show at once.

Inside a browser tab the page gets a chord first, as in a browser. Codara
runs its own command only when the page did not handle the chord, so a site
whose Mod+K opens its own search keeps it. Mod+W, Mod+T, Ctrl+Tab and
Ctrl+PageDown / Ctrl+PageUp always stay Codara's. Keys an agent sends to a page
never trigger Codara's shortcuts.

### General

| Action | Default | Command id |
|---|---|---|
| Show keyboard shortcuts | Mod+Shift+/ | `shortcuts.open` |
| Open settings | Mod+, | `settings.open` |
| Open Capability Center (tools, skills, memory) | (unbound) | `capabilities.open` |
| Clean up worktrees | (unbound) | `worktrees.cleanup` |
| Show run details | Mod+Shift+I | `session.openInspector` |

### Navigation

| Action | Default | Command id |
|---|---|---|
| Switch Cora run | Mod+K | `runSwitcher.open` |
| Jump to a workspace, tab or agent | Cmd+J on macOS, Ctrl+Shift+J on Windows and Linux | `jump.open` |
| Resume a session | Mod+Shift+H | `sessions.openPicker` |
| Open pinned session or workspace 1 to 9 | Ctrl+1 ... Ctrl+9 on macOS, Alt+1 ... Alt+9 on Windows and Linux | `agents.openPinned` |
| Switch to workspace 1 to 9 (by position in the rail) | Ctrl+Shift+1 ... Ctrl+Shift+9 on macOS, Alt+Shift+1 ... Alt+Shift+9 on Windows and Linux | `workspace.selectByIndex` |
| Back to the previous workspace | Cmd+Option+Left on macOS, Alt+[ on Windows and Linux | `workspace.back` |
| Forward to the next workspace | Cmd+Option+Right on macOS, Alt+] on Windows and Linux | `workspace.forward` |
| Open Automations | Mod+Shift+A | `automations.open` |
| Open Usage | Mod+Shift+U | `usage.open` |
| Review changes | (unbound) | `review.open` |
| Open Cora Board | Mod+Shift+B | `board.open` |
| Focus chat composer | Mod+L | `composer.focus` |
| Search in files | Mod+Shift+F | `search.open` |

#### The jump palette

`jump.open` opens one search over every workspace, every open terminal,
editor, diff and browser tab, and every agent pane, in all workspaces at
once. With nothing typed, the rows that need you come first (an agent waiting
on an answer, or a workspace whose Cora run is blocked), then agents that
finished while you were elsewhere, then everything by when you last used it.
Typing filters by name first, then by path, URL, branch and workspace, and
also matches initials and skipped letters, so `fa` finds `fix-auth`.

- Enter opens the selected row: it switches workspace if needed, selects the
  tab and, for a terminal pane, a file or a browser tab, puts the keyboard in
  it.
- Mod+1 to Mod+6 open the first six rows directly.
- Arrow keys, Page Up and Page Down move the selection. Esc, a click outside
  or the palette's own chord closes it and gives the keyboard back to where it
  was.
- A name nothing goes by yet offers **Create worktree** with that name as the
  branch. It runs the same creation as the rail's "Create isolated worktree"
  next to the repository of the workspace on screen, and opens that dialog
  with git's message if it fails. One worktree is created at a time. SSH
  workspaces do not offer it.

The rows are read when the palette opens and stay put while it is open. A
tab closed in the meantime is not selected; a toast says so.
Tabs of a workspace you have not opened since Codara started are not listed
yet; its workspace row is.

#### Pinned numbers

You give a session or a workspace a number from 1 to 9: right-click its row
(a session in the rail's Agents view, a workspace in its Workspaces view),
Pin as, and pick the number in the 3 by 3 grid (arrow keys and Enter, or
type the digit). Nine numbers in all, one set shared by sessions and
workspaces. A number someone else holds swaps: they take your old number,
or lose theirs if you had none. Unpin frees it. The number shows as a small
key cap: on a session's row where its workspace tile was, on a workspace's
row after its name. Its tooltip names the keys that open it.

`agents.openPinned` opens what holds the number, from anywhere in the app: a
session's workspace, tab and pane, as clicking its row does (a sleeping
session shows its sleeping card and stays asleep until you resume it), or a
workspace, as clicking its row does. A session in a workspace you have not
opened since Studio started opens that workspace on its pane. A number
nobody holds switches to the workspace at that place in the rail, as these
keys did before pins had numbers; with no workspace there either, it says
how to give the number to a session or a workspace. If you had unbound
`workspace.selectByIndex` before pins had numbers, when it held these keys,
`agents.openPinned` starts unbound too; bind it in Keybindings to use it.

A session's number belongs to its conversation when Codara knows it (Claude
Code, Codex, Grok, Pi and Antigravity sessions Codara started or detected),
so resuming the conversation in another pane, or waking it, keeps the
number. A pane whose conversation Codara does not know keeps the number on
the pane. Pins made before numbers existed kept the nine most recent,
numbered 1, 2, 3 and so on in the order they were pinned; older ones were
unpinned.

#### Workspace 1 to 9, back and forward

`workspace.selectByIndex` counts the workspaces as the rail shows them, top
to bottom, with each folder's workspaces in place and the workspaces of a
collapsed folder skipped. It is a range: in Keybindings you record the
modifiers with any digit, and they then apply to 1 to 9. The range needs Ctrl,
Alt or Cmd so the digits keep typing numbers. The digit is read from the key's
position too, so it works on layouts like AZERTY where the digit row types
symbols. With Alt held only the digit row counts: Alt plus numpad digits types
a character by its code on Windows (Alt+0233 is é).

Back and forward walk the workspaces you have been in, like a browser's
history. A workspace deleted since is skipped.

Why these defaults: Ctrl+J is a new line in a terminal (Claude Code and Pi
use it), so Windows and Linux open the palette with Ctrl+Shift+J. Ctrl+Alt is
AltGr on Windows, which types characters like @ and #, so the digit ranges
there use Alt. Alt+digit opens pinned numbers (Ctrl+digit on macOS, since
Cmd+digit switches tabs and Cmd+Shift+3, 4 and 5 take screenshots), and the
workspace range by position moved to the same keys with Shift in December
2026. If you had recorded your own keys for the workspace range, they stay
yours, even the old Alt+digit; the pinned range then shows as taken in
Keybindings until you give it other keys. Ctrl+Alt+Left and Right switch desktops on GNOME,
Cinnamon and Xfce and Alt+Left and Right move by word, hence Alt+[ and Alt+].
On a layout without [ and ] keys, rebind back and forward in Keybindings.

### View

| Action | Default | Command id |
|---|---|---|
| Toggle left sidebar | Mod+B | `sidebar.toggleLeft` |
| Toggle right sidebar | Mod+Alt+B | `sidebar.toggleRight` |
| Toggle terminal | Ctrl+Backtick (Ctrl on every platform) | `terminal.toggle` |
| Zoom in | Mod+= or Mod+Shift+= | `view.zoomIn` |
| Zoom out | Mod+- or Mod+Shift+- | `view.zoomOut` |
| Reset zoom | Mod+0 | `view.zoomReset` |
| Toggle markdown preview | Mod+Shift+V | `markdown.togglePreview` |
| Toggle word wrap in the editor | Alt+Z (Cmd+Option+Z on macOS) | `editor.toggleWordWrap` |
| Point at an element to send to an agent (browser tab) | Mod+Shift+E | `browser.pickElement` |
| Comment on the browser page | Mod+Shift+X | `browser.comment` |

### Tabs

| Action | Default | Command id |
|---|---|---|
| Switch to tab 1 to 9 | Mod+1 ... Mod+9 (fixed; on macOS Cmd only, since Ctrl+1 ... Ctrl+9 open pinned numbers) | `view.selectByIndex` |
| New chat | Mod+Alt+N | `chat.new` |
| New terminal tab | Mod+T (works from a focused terminal too; does nothing while a modal dialog such as Settings is open) | `tab.newTerminal` |
| Quick Open file | Mod+P | `tab.newEditor` |
| New browser tab | Mod+E | `tab.newPreview` |
| New whiteboard | Mod+Shift+W | `tab.newWhiteboard` |
| Close active tab | Mod+W | `tab.close` |
| Close other tabs | Mod+Alt+T | `tab.closeOthers` |
| Cycle to next tab | Ctrl+PageDown | `tab.cycleNext` |
| Cycle to previous tab | Ctrl+PageUp | `tab.cyclePrev` |
| Group active tab (or edit its group) | (unbound) | `tab.group` |
| Remove active tab from its group | (unbound) | `tab.ungroup` |

Tab groups work as in Chrome: a named, colored run of adjacent tabs. Right-click
a tab to add it to a new or existing group or remove it from one, or drag it
into or out of a group. The group's chip sits before its tabs: click it (or
Enter) to collapse the group to the chip and a tab count, and right-click it
(or Shift+F10) to rename it, change its color, ungroup it (the tabs stay) or
close it with its tabs, which asks first when a terminal would close with
them. Tab cycling skips the tabs of a collapsed group. Groups are saved with
each workspace's tabs. Agents put the tabs and terminals they open into a
group they name (`group` on the codara-studio tools, see
[mcp-tools.md](mcp-tools.md#tab-groups)); those groups are the same and can be
edited the same way.

#### Tab menu

Right-click a tab (or a group's chip) for these, next to the group items:

- **Split right** and **Split down** put the tab beside the tab on screen: a
  browser, editor or chat tab takes a cell in the terminal's grid, a terminal
  tab's panes join it, and two tabs with no grid get one. **Undock to tab** in
  a docked cell's header puts it back; moved terminal panes drag back out like
  any pane. Shown when the tab can go beside the one on screen; otherwise the
  menu keeps **Open in split**.
- **Copy link** copies `codara://tab/<workspace>/<tab>` (on a chip,
  `codara://group/...`). Paste it to an agent so it knows exactly which tab you
  mean; agents also get these links from their list tools. Clicking a link in a
  Codara terminal (plain click, no modifier) or in Cora's chat switches to its
  workspace, unfolds its group and highlights the tab for a moment. A link to a
  closed tab or an empty group says so. Links only open inside Codara; the
  operating system does not know `codara://`.

What an agent may do with a link, and the approval card for tabs it did not
open, is in [mcp-tools.md](mcp-tools.md#tab-links).

### Terminal

| Action | Default | Command id |
|---|---|---|
| New terminal pane (equal sizes) | Mod+Alt+D | `terminal.newBalancedPane` |
| Split terminal pane right | Mod+D | `terminal.splitRight` |
| Split terminal pane down | Mod+Shift+D | `terminal.splitDown` |
| Close active terminal pane | (unbound) | `terminal.closePane` |
| Toggle terminal pane zoom | Mod+Shift+Enter | `terminal.toggleZoom` |
| Copy terminal context | (unbound) | `terminal.copyContext` |
| Next terminal pane in this workspace | Ctrl+Tab (Ctrl on every platform) | `terminal.focusNext` |
| Next terminal pane, on into the next workspace | Ctrl+Shift+Tab (Ctrl on every platform) | `terminal.focusNextAll` |
| Run a quick command | Mod+Shift+P | `quickCommands.open` |

Mod+W already closes just the selected pane when a terminal tab has more than
one, so `terminal.closePane` only matters if you want a separate chord.

`terminal.copyContext` does what the pane toolbar's **Copy terminal context**
button does (see [Terminal clipboard, links and context](#terminal-clipboard-links-and-context)).
It has no default chord because the free Ctrl+Alt letters type characters
through AltGr on many keyboard layouts, and a terminal must keep receiving
them.

Ctrl+Tab moves the keyboard to the next terminal pane on the right, shell or
agent CLI alike: through the panes of a split tab from left to right (top to
bottom in a vertical split), then on to the next terminal tab, back to the
first after the last. Chats, editors and browsers are skipped, and so are
Cora worker tabs and tabs in a collapsed group. From a chat or editor it goes
to the first terminal to its right. In a tab with a zoomed pane the zoom moves
to the pane it lands on. Ctrl+Shift+Tab walks the same order but
carries on into the next workspace in the rail instead of wrapping, covering
every workspace opened since Codara started. Claude Code's mode switch is
Shift+Tab without Ctrl and still reaches the CLI. Tab cycling is on
Ctrl+PageDown and Ctrl+PageUp.

Run a quick command opens the palette of your saved commands (see
[Quick commands](#quick-commands)): type to filter, Enter runs the selected
one, Shift+Enter edits it.

### Agent panes

"New ... agent pane" starts a fresh session right away. "Open ... agent
sessions" shows that agent's past sessions first, as its row in a + menu does,
and Enter there starts a fresh one. To resume any earlier session, open the
session picker (**Resume a session...** in the tab strip's + menu, Mod+Shift+H,
or the history button beside the rail's switch, which opens it on the current
workspace), or type in the jump palette and pick "Search agent sessions" (see
[Agent session search](agent-session-search.md)). The agent pane actions below
have no default chord. Settings lists them in the Agent group.

| Action | Default | Command id |
|---|---|---|
| New Claude agent pane | (unbound) | `worker.newClaude` |
| New Codex agent pane | (unbound) | `worker.newCodex` |
| New Grok agent pane | (unbound) | `worker.newGrok` |
| New Pi agent pane | (unbound) | `worker.newPi` |
| Open Claude agent sessions… | (unbound) | `worker.claudeSessions` |
| Open Codex agent sessions… | (unbound) | `worker.codexSessions` |
| Open Grok agent sessions… | (unbound) | `worker.grokSessions` |
| Open Pi agent sessions… | (unbound) | `worker.piSessions` |

### Agent

| Action | Default | Command id |
|---|---|---|
| Cycle model | Mod+M | `agent.cycleModel` |
| Cycle thinking effort | Mod+N | `agent.cycleEffort` |
| Open model picker | Mod+Shift+M | `agent.openModelPicker` |
| Open thinking effort picker | Mod+Shift+N | `agent.openEffortPicker` |
| Stop Cora | Mod+. | `chat.stop` |

The two cycle chords follow what you are looking at:

- **Over a Cora chat** they act like clicking the model and effort pills in
  the composer.
- **Over a terminal pane running an agent** they type that CLI's own command:
  `/model` for the model, `/effort` for the effort. Codex has no effort
  command, so the effort chord opens its `/model` picker, where Codex sets
  reasoning depth. Pi calls it a thinking level and gets `/thinking`; a Pi
  pane takes both chords as soon as Pi is detected in it. For Claude Code,
  Codara first sends Ctrl+S (Claude Code's stash) so a half-written message
  is parked instead of being submitted with the command glued on; Claude
  Code restores it when the picker closes.

The two picker chords always open the pickers of a Cora chat.

`chat.stop` does what the composer's stop button does in the visible Cora
chat: it ends the current turn and stops its live workers, keeping the
conversation and finished work. It does nothing when that chat is idle.

A message you send while Cora is working is queued (the send button reads
**Queue**) and goes to her when her next turn starts. Its bubble shows
**Queued** with two controls: **Send now** stops the current turn, keeping
what it already did and leaving workers running, and starts a new turn with
every queued message in the order you sent them; **Unqueue** takes the
message back into the composer. There is no setting for this.

Mod+F with focus in the Cora panel opens find for that conversation (Enter
and Shift+Enter step through matches, Escape closes it). It is not a
rebindable command; editors and terminals keep their own Mod+F.

On macOS, Electron's default menu also binds Cmd+M to Minimize; rebind
`agent.cycleModel` if the window minimizes instead.

### From a desktop shortcut (Linux)

A desktop-wide shortcut on the same chord as a Studio command takes the key
before Studio sees it, and a key typed back by a tool such as `wtype` may not
reach a native Wayland window. So on Linux a script can ask Studio directly
for what Mod+T does:

```python
import os, socket

with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(0.5)
    client.connect(os.path.expanduser("~/.codarastudio/desktop-command.sock"))
    client.sendall(b"new-terminal\n")
    reply = client.recv(64)
```

`new-terminal` is the only command. It runs `tab.newTerminal` under the same
rules as the chord, whatever the chord is bound to. The reply is one line:

| Reply | Meaning |
|---|---|
| `opened` | The tab opened. |
| `ignored` | Studio refused, as it refuses the chord: a modal dialog such as Settings is open. |
| `unavailable` | Studio is running but its window did not answer in time. The tab may still open. |
| `unknown-command` | Anything but `new-terminal` was sent. Nothing ran. |

A failed connect means Studio is not running or is an older build, which is
the script's cue to fall back. Once the command is sent, do not fall back,
whatever the reply: a slow Studio still acts on it. The socket file is in the Codara home with mode
600, so only your user can reach it, and it opens no network port.

## Settings

Open Settings with `Mod+,`. The sidebar groups the pages under App,
Workspace, Agents and models, and System, and its search box finds any setting by name
or keyword and scrolls to it. Settings closes with Escape, the close button,
Done, or Cancel and Save on pages with unsaved changes; a click outside the
dialog does nothing, so a stray click never drops what you were doing. The
Capability Center behaves the same way.

The pages:

| Tab | What lives there |
|---|---|
| General | Getting started (reopens the first-run guide, turns feature tips on or off, and lets tips you have seen come back), Window (keep running in the background when the window is closed, middle-click to close tabs, the workspace switch badge, and drawing with the graphics card; see [Draw with the graphics card](#draw-with-the-graphics-card)), Sleep (keep the computer awake while agents work, always or never, and on a Linux laptop with the lid closed; see [Keep the computer awake](#keep-the-computer-awake)). |
| Appearance | Theme, and Glass (liquid glass for menus, popovers, toasts and dialogs, with tint, blur, refraction and fringe under **Fine-tune glass**). |
| Notifications | In the app (toast and how long it stays), On your computer (native OS notification, sound, dock badge and taskbar flash). |
| Editor | Code editor (Vim mode, word wrap, autosave), inline AI autocomplete, and how files open: whether a file comes back with the view it was left with, and whether Markdown and HTML open in Preview or Edit. |
| Terminal | The shell for new panes, output history and scrollback lines (3,000 by default, 2,000 on a computer with 8 GB of memory or less), whether programs may copy to the clipboard, clearing the terminal output Codara saved (**Clear saved terminal output**), a resource overview, and the run terminal lifecycle for worker panes. |
| Quick commands | Saved shell commands and agent prompts: add, edit, reorder, delete, and where each is offered. Also what a right-click in a terminal does. See [Quick commands](#quick-commands). |
| Git | Remotes (background fetch, Instant git triggers, and a custom webhook receiver under Advanced), Alerts (notify on teammate pushes, new pull requests, and CI failing on your pull request; watch pull requests on the rail and tell agents when CI fails), Worktrees (whether agents may create and remove worktrees, and remove ones you created, whether merged worktrees leave on their own, the repository's worktree setup file, and under Advanced your own setup command for new worktrees and extra ignored files an agent may delete with a merged worktree). |
| Browser | Links (auto-open the browser for local dev servers, open links in the default browser or the Codara browser, ask where terminal links open), Zoom (**Default zoom**, the level a new browser tab opens at and a reset goes back to: 90, 100, 110 or 125%; **A zoom applies to** this tab, or the whole site in every tab and after a restart), and the Chrome extension (**Keep agents in your Chrome**, link status, pairing, paired browsers, agent activity). |
| Shared pages | The links you shared from the editor: copy one, change when it expires, or delete it (see [share-links.md](./share-links.md)). |
| API and model | An OpenRouter key, and how Git commit messages are generated. |
| Agents | Your accounts (see [accounts.md](./accounts.md)), **Install Pi** when Pi is not installed yet, and **Open Capability Center** and **Worker models** buttons, which close Settings and open the Capability Center on MCP servers or on worker models. |
| Sessions | Turn agent session search on or off and choose what it indexes (see [agent-session-search.md](./agent-session-search.md)), whether it keeps the text of sessions an agent tool deleted (**Keep sessions the agent removed**, off by default; kept copies can be read, not resumed, and the row shows how many there are and their size, with **Forget kept sessions**), browse and resume Claude and Codex sessions from any local project, choose whether running agent sessions (Claude Code, Codex, Grok, Pi and Antigravity panes; Antigravity with `agy --continue`) resume when Codara reopens, whether terminal panes keep their output across restarts (**Keep terminal output across restarts**, on by default), how long an idle agent may wait before it sleeps (**Let idle agents sleep**, see below), and the **Catch-up panel** (on by default, see [The Catch-up panel](#the-catch-up-panel)). |
| Machines | Whether agents on SSH machines run in tmux there so they keep working when Codara quits or the connection drops, and whether a new machine's key is confirmed first (**Keep agents running on SSH machines**, on by default, needs tmux 2.1 or newer on the machine; an agent typed by hand into a remote shell is not covered). Then this computer and every SSH host with status, CPU, memory, free disk, load, installed CLIs and running agents: Connect, Disconnect, **Add a machine**, Show an agent's pane, Stop an agent no pane shows, and **Trust the new key** when a machine's key changed. With the setting on, the Add pane menu's **Where** row starts a pane on another connected machine. |
| Remote access | Turn phone access on, pair a device, and revoke paired devices (see [remote-access.md](./remote-access.md)). |
| Keybindings | Rebind or unbind every command above. |
| Runs | Every Cora run: browse, keep, delete. |
| About | Version and links (a development build shows the nearest release tag plus the commits since it), and Diagnostics: the freezes and crashes recorded on this computer, and **Export diagnostics**. |

**Open links in** decides where a link you click opens: **Default browser**
(the default) hands it to your machine's browser, **Codara browser** opens it
in a browser tab of the current workspace. It covers links in terminals
(plain URLs and OSC 8 hyperlinks, on Ctrl or Cmd+click or when **Ask where
terminal links open** is off), Cora chat and markdown previews, the GitHub
panels, onboarding and Settings, and links the app window itself opens. Some
links keep a fixed destination whatever the setting says:

- Local `file:` links always open in Codara, because handing a file to the
  system would run it.
- **Open in Codara browser** actions (the file tree, **New browser tab**,
  dev-server auto-open) always use a Codara tab, and the browser toolbar's
  **Open externally** always uses your default browser.
- Links and `window.open` inside a page that is already in the Codara browser
  open a new Codara tab in that page's own workspace. Sign-in popups stay
  small windows attached to Codara.
- Agent browser tools (`codara_preview_*`) always drive Codara tabs.
- Sign-in flows (Pi subscription login) and URLs that a CLI in a terminal
  opens by itself (`gh auth login`, `xdg-open`, `open`) use your default
  browser.

The run terminal lifecycle works like this. Temporary worker panes close when
a run settles. Service panes remain until the run is deleted.
Failed closes retry automatically.

### Terminal clipboard, links and context

**Links.** A plain click on a link in a terminal (a plain URL or an OSC 8
hyperlink) opens a small menu: **Open in Codara browser**, **Open in default
browser** and **Copy link**. A `file:` link offers **Open in Codara** and
**Copy link**, a `mailto:` link **Open in mail app** and **Copy link**, and
any other scheme only **Copy link**. An OSC 8 hyperlink shows text of the
program's choosing over a hidden target, so only `http:`, `https:` and
`codara://` tab links react to a click there; a `file:` or `mailto:` target
behind one does nothing. Ctrl+click (Cmd+click on macOS; either
works everywhere) skips the menu and opens the link where **Open links in**
says. Dragging across a link selects text and opens nothing. The menu works
from the keyboard (arrows, Home, End, Enter, Escape) and gives focus back to
the terminal when it closes. Turn off **Ask where terminal links open** in
Browser, Links, to open links on a plain click as before.

**Copies from programs (OSC 52).** tmux, Neovim and programs on a machine you
reach over SSH can put text on this computer's clipboard with the OSC 52
escape sequence. **Let programs copy to the clipboard** on the Terminal
page (on by default, applied when you save) allows it, up to about
768 KB per copy. Programs can never read the clipboard this way: a request to
read it is ignored. A copy is also ignored when it comes from output written
back into a pane (a restored or reattached terminal), from a pane that is not
on screen, or from a pane you cannot type into. With the setting off, the
first refused copy shows a "Terminal copy blocked" notice. For tmux, set
`set -g set-clipboard on`; Neovim 0.10 and later uses OSC 52 on its own
over SSH.

**Copy terminal context.** The button in the pane toolbar, or the
`terminal.copyContext` command, copies up to the pane's last 200 lines of output (or
the selection, when there is one) with its working directory and shell, as a
block ready to paste into an agent. The working directory is the one the
shell last reported, or the folder the pane opened in when the shell does not
report it.

**Character widths.** Terminals measure characters with the Unicode 11
tables, so an emoji or a CJK character takes two cells, as Claude Code,
Codex, tmux and Neovim expect, and boxes drawn around them line up. Emoji
joined into one picture (a family, or an emoji with a skin tone) can still
take more cells than they show.

### Keep the computer awake

Long agent runs stop when the computer goes to sleep. The cup beside the
system meters in the title bar shows what Codara does about it, and a click
on it picks the mode. The same choice is in Settings, General, **Sleep**
(search "keep awake" or "sleep").

- **While agents work** (the default) keeps the computer awake while
  something works: a Claude Code, Codex, Grok or Pi pane in the middle of a
  turn, a Cora chat with a turn or a worker running, an automation or
  workflow, or a worker. A terminal agent that has printed nothing for 30
  minutes stops counting. Once the last one finishes, the computer can sleep
  again.
- **Always** keeps it awake whenever Codara is open.
- **Off** leaves sleep to your system settings.

The cup is lit, with steam, while Codara holds the computer awake, plain
while it waits for work, and crossed out when the mode is Off. Its tooltip
and the popover say what is working right now. The cup and the popover work
from the keyboard: Tab to the cup, Enter to open, the arrow keys to choose a
mode, Escape to close.

Only idle sleep is held off. The screen can still turn off and lock, and you
can still put the computer to sleep yourself. Codara asks the system through
Electron's `powerSaveBlocker` (`prevent-app-suspension`): an idle sleep
assertion on macOS, a power request on Windows (`powercfg /requests` lists
it), a sleep inhibitor on Linux. The hold belongs to the Codara process, so it ends when Codara
quits or crashes; Codara also drops it as it quits. After the computer wakes
from a sleep it could not prevent (a closed lid, a critical battery), Codara
takes the hold again.

**Keep awake with the lid closed** (off by default) appears only on a Linux
laptop running systemd, the one place a closed lid can be held without admin
rights or a change to a system setting. While Codara holds the computer
awake, it also runs `systemd-inhibit --what=sleep:handle-lid-switch
--mode=block cat`, so closing the lid does not suspend the laptop
(`systemd-inhibit --list` shows it as Codara Studio). The helper waits on a
pipe from Codara and exits the moment Codara goes away, even if Codara is
killed. While that lock is held it also holds off a suspend you start
yourself: the system may refuse it or ask for an administrator password, so
turn the option off or quit Codara first. If the system refuses the lock,
Codara says so in the popover and Settings and tries again later, waiting
longer each time. A closed laptop on battery keeps draining, so on battery
at 10% or less Codara lets go of the lid lock: the lock would also block the
hibernate a critical battery triggers. The switch stays on, the
popover and Settings say why it is off, and the lock comes back once the
laptop charges or reaches 15%. Codara reads the battery from
`/sys/class/power_supply` (a mouse's or headset's battery does not count)
when it is plugged in or out and every 30 seconds while the lock is wanted.
On macOS and Windows a closed
laptop sleeps unless an administrator changes a power setting, so the option
is hidden there.

### Draw with the graphics card

**Draw with the graphics card (hardware acceleration)** in Settings,
General, **Window** makes animated pages, video and large canvases in the
browser pane, and Codara's own drawing, smoother. Where it applies depends
on the system:

- **Windows, macOS and Linux on X11** (including a Wayland desktop that runs
  Codara through XWayland, `--ozone-platform=x11`): Codara never turns the
  graphics card off, so it is already on. The row says so and has no switch.
  Chromium may still draw on the CPU for a graphics driver it does not trust;
  the row then shows Off and says why.
- **Linux with native Wayland**: off by default, because a crash in the
  graphics driver once closed Codara and every terminal with it. Turn the
  switch on and restart Codara to use the graphics card. The Vulkan
  backend stays off either way and WebGL keeps using OpenGL.

If the graphics driver crashes while the switch is on, or Codara did not
close properly the last time it ran with it on (it crashed, was killed or
the computer froze while Codara was in use), the next start draws on the
CPU, turns the switch off, and says why once in a notice. A GPU process
that crashes, runs out of memory or cannot start counts at once; one that
Chromium ends and restarts on its own (after a lost graphics context, as
can happen on waking from sleep) counts only the second time in a run.
Codara ending once it has started to quit (past the question about work
still running, when it asks one), or with a system shutdown, does not
count. A quit called off at that question changes nothing. A logout that ends Codara without asking it to quit can still
look like a crash. The row keeps the reason under the switch.
Turn it on again to try once more. The record lives in
`~/.codarastudio/gpu-drawing.json`.

While Codara draws on the CPU by that default (not because of the variable
or after a crash), a browser tab whose page keeps its process above half a
core for about ten seconds while on screen (in a window that is shown, not
minimized or in the tray) shows one line under the toolbar: **Busy page**,
drawing with the graphics card may make it smoother. It does not say the
drawing is the cause, since a page can be busy computing. It has **Open
setting**, which opens this row, and a close button. It shows once per run,
and never again once closed either way.

`CODARA_WAYLAND_HARDWARE_ACCELERATION` wins over the switch on native
Wayland, in both directions, and the row shows it has no effect while it is
set: `1`, `true`, `on` or `yes` turn the graphics card on, `0`, `false`,
`off` or `no` turn it off. Any other value, or none, leaves it to the
switch. With the variable set, Codara does not turn anything off after a
crash.

### Fix with agent

Source Control can hand a problem to an agent with what it needs to fix it:

- **Fix checks with agent** on a pull request with failing checks: the
  failing checks, and the end of each failed GitHub Actions job's log (the
  last lines plus earlier error lines, up to three jobs).
- **Fix with agent** under a commit a git hook rejected (`pre-commit`,
  `prepare-commit-msg` or `commit-msg`, `core.hooksPath` included): the
  hook's output, the staged files and the message you tried.
- **Resolve with agent** while a merge, rebase, cherry-pick or revert has
  conflicts: the conflicted files with their conflict markers.
- **Address review comments** on an open pull request: its unresolved review
  threads.

A dialog shows what the agent receives (open **Show the full prompt** to read
it all), takes an optional note, and asks where to send it: an agent already
running in a terminal of the workspace, the open Cora chat, a new Cora chat,
a new Claude Code, Codex, Grok or Pi in its own terminal tab (the prompt goes
in once the agent is ready), or the agent inbox. Nothing is sent until you
press **Send** (`Mod+Enter`); **Copy prompt** copies it instead. The next
fix starts on the kind of target you used last.

GitHub is read with your own `gh`. Logs, hook output, file excerpts and
comments are capped, secrets in them are replaced by `[redacted]`, and the
prompt tells the agent to treat them as data, not instructions. A conflicted
file made to hold secrets (`.env`, key files, `.npmrc` and the like) is named
but never quoted. The prompts
ask the agent not to push, commit or bypass hooks. Local workspaces only for
now.

**Notify me when CI fails on my pull request** (Settings, Git, Alerts) sends
one alert when a check fails on the pull request of a workspace's branch,
once per failing commit, including a pull request opened after the push
whose checks failed before Codara first read it. Checks that failed while
Codara was closed, or while the setting was off, stay quiet until a later
run fails. Clicking the alert opens Source Control.

**Watch pull requests and tell agents when CI fails** (Settings, Git,
Alerts, on by default) puts each branch's pull request on its row in the
rail: `#42`, draft, merged or closed, and ✓, ✕ or a dot while checks run.
When the checks fail, the agent working on that branch gets one line:
'CI failed on PR #42 (branch feat/widgets in /path/to/worktree): "build".
Fix it with the fix-ci skill, push, and watch the checks.' A Claude Code
session Codara started reads it from its own mailbox, as a message from
Codara Studio: nothing is typed in its prompt, its terminal shows a "Stop
hook feedback" line, and the agent answers it. Any other agent (Codex, or a
Claude Code that does not take the message within a few seconds) gets the
line typed, opening with '[From Codara Studio, not typed by you]', and its
session shows it like a prompt you typed. The line goes
to the agent that created the worktree; when there is none, to an agent
in the workspace's panes; when there is none of those either, to one whose
terminal opened in its folder (not in a worktree nested inside it). It
waits for that agent rather than telling another one. It goes once per
failing commit, and only while the agent is free: never mid-turn, while
it asks for a permission, or within 20 seconds of you typing in its pane.
In Claude Code a half-written prompt is stashed first (Ctrl+S) so it is
not sent along; other agents with text typed since their last prompt are
not sent the line until that is sent or cleared. Nothing is ever typed
into a pane whose agent has exited back to the shell. Switching the
watcher or the repository off withdraws a line that was still waiting. Checks that go green again leave a silent note in the
notification center. "Stop watching pull requests in this repo" in a row's
menu turns rows and agents off for one repository (the CI failure alert
above still follows its own setting); Settings lists those with "Watch
again". Branches pushed to a fork find their pull request on the parent
repository, and ssh host aliases and GitHub Enterprise hosts you are
signed in to with `gh` work too.

Both read GitHub with your signed-in `gh`, using conditional requests: an
unchanged pull request costs a 304, which GitHub does not count against
your rate limit. An open pull request is asked every minute while checks
run (for up to ten minutes without a change), then after 1, 2, 4 and 8
minutes and every 15 while nothing changes. A commit asks at the next
minute; a push or fetch of the branch asks within a second. A branch with
no pull request, or a merged
or closed one, is asked every 15 minutes, and every 5 minutes become the
floor while you are away from the computer.

### Quick commands

A quick command is a shell command or an agent prompt you save once and run
in one click. Run one from:

- the play button in the tab bar, next to Automations,
- Shift+right-click in a terminal, which opens a menu with Copy, Paste and
  your commands (they run in the terminal you clicked),
- Run a quick command (Mod+Shift+P), a palette you filter by typing.

Each command is offered everywhere (**All workspaces**) or only in the
workspaces of one repository; a copy-branch workspace counts as its source
repository. A repository's commands come first in the menus. Add, edit,
reorder and delete them in **Settings, Quick commands**, or with Add and the
pencil button in any of the menus.

A **shell command** runs in the **Focused terminal** (the terminal pane you
were last in) or in a **New terminal** tab in the workspace folder. Typed
into the focused terminal, **Press Enter** decides whether it runs or waits
for you to edit it. When an agent or another full-screen program (vim, less)
runs in the focused terminal, the command runs in a new terminal instead, so
it never lands in the agent's input. With **Press Enter** off it is not typed
anywhere else: a notice asks you to click into a shell, so a command you keep
as a draft never runs on its own.

An **agent prompt** goes to:

- **Focused agent**: the Claude Code, Codex, Grok or Pi session in the focused
  terminal. Over a plain shell it is not sent, so a prompt never runs as a
  shell command.
- **Cora**: the Cora chat open in this workspace, or a new chat.
- **New agent**: a new terminal tab with the agent you pick. The prompt is
  sent once the agent is ready for input; if it is not ready within a minute,
  the prompt is copied to the clipboard instead.

**Send right away** off leaves the prompt in the agent's input to edit.

Two variables fill in when a command runs: `{branch}` (the git branch of the
folder it runs in) and `{cwd}` (that folder). `${branch}` is left alone for
the shell. In a shell command `{cwd}` is quoted for the terminal's shell, so a
folder with spaces or quotes stays one word: single quotes in bash, zsh,
fish and PowerShell, double quotes in cmd, and forward slashes in Git Bash
(which drops backslashes). If you already wrap `{cwd}` in quotes yourself it
is left as you wrote it. `{branch}` is typed in as is, never escaped, so a
branch holding a character a shell would read as code (`;`, `$`, a quote, a
backtick, a parenthesis and the like) stops the command with a notice instead
of running it. So does a `{branch}` outside double quotes whose name has
braces, `#` or a comma, which a shell would split or expand, and a folder
with a control character such as a line break (or, in cmd, a double quote or
percent sign).

**Right-click in a terminal** chooses what a plain right-click does: **Copy
or paste** (the default: copy the selection, or paste when nothing is
selected) or **Open menu**. Shift+right-click always does the other one. A
read-only mirror pane keeps copy and paste. The right button stays with
Codara even when the program in the terminal reads the mouse (Codex, Claude
Code's fullscreen view, tmux, Vim): the program does not receive the
right-click, so it cannot paste a second time.

Quick commands are stored with your other preferences in
`spark-preferences.json` and stay on this computer; the phone app does not
show them yet.

### Diagnostics

Codara keeps a record of its own freezes and crashes on this computer, and
uploads nothing. A watchdog thread notices when the main process stops
answering for 5 seconds, notes the stack of the JavaScript that blocks it, and
records the freeze once it ends (or at the next start, if it never did). Time
the app spends waiting for your answer in one of its own dialogs, such as the
question before quitting while Cora works, is not a freeze. A shorter stall
of 1 second or more gets the same record with its stack, at most 6 an hour,
and does not count as a freeze.
Crashes of the app or its processes leave a crash report in
`~/.codarastudio/crash-dumps/`. Settings, About shows the count under
**Freezes and crashes**.

**Export diagnostics** saves a zip for a bug report: the main log, the freeze
record, the recent events, the event loop delay over the last hour, the list
of crash reports (names and sizes only, never their contents), versions, and
your settings with secrets taken out. Tokens, keys, email addresses and home
folder paths are removed from every file before it is written.
[on-your-machine.md](./on-your-machine.md) lists the files.

Environment variables turn parts of it off: `CODARA_HANG_WATCHDOG=0` (freeze
detection), `CODARA_HANG_WATCHDOG_STACKS=0` (no stacks; they are also skipped
while a debugger is attached, unless set to `1`), `CODARA_CRASH_REPORTER=0`
(crash reports) and `CODARA_EVENT_LOOP_PROBE=0` (the event loop delay).
`CODARA_HANG_WATCHDOG_THRESHOLD_MS` changes the 5 second threshold, and
`CODARA_HANG_WATCHDOG_STALL_MS` the 1 second one (`0`: no stall records).

### Quitting, restarting and updating while agents work

- Quitting while Cora or a terminal agent is in the middle of a turn asks
  first. The prompt names what is still working ("Claude Code in api",
  "2 Codex agents in web", "Cora in 1 chat") and says whether terminal agents
  resume when Codara reopens. An agent stopped on a question inside a turn
  counts too, marked "waiting for you". Plain shells, idle agents and Cora's
  own worker panes do not (Cora's runs are counted as runs). **Keep working**
  cancels the quit.
- **Restart and install** on the update chip never cuts work off. While
  something is working, the chip lists it and restarts by itself once nothing
  has been working for 5 seconds. **Restart now** restarts at once and stops
  that work; **Don't restart yet** stops waiting, and the downloaded update
  still installs the next time Codara quits.
- **Keep terminal output across restarts** (Sessions, Restore; on by
  default): a terminal pane reopened after a quit, an update or a crash shows
  the output it had, then a dim `[Restored from before Codara restarted]`
  line, then its new shell or its resumed agent. On Windows the new session
  starts on a fresh screen with that output in the scrollback just above it,
  because the Windows console redraws the screen of a session it starts.
  Colors are kept; cursor movement, links and terminal queries are not
  replayed, and a full-screen program such as Codex keeps only its last
  screen. The output is saved in
  Codara's own folder (see [on-your-machine.md](./on-your-machine.md)).
  Closing a pane deletes its saved output, and turning the setting off
  deletes all of it.

### Feature tips

Now and then Codara shows one short tip about a feature you have not tried
yet, such as splitting a terminal, pointing at a page element for an agent,
or the notification center. A tip appears at most once a day and once per
session, a few minutes after Codara opens, and only at a calm moment: while
the Codara window is in front, not while you type, click, scroll or move the
pointer, not while a page in the Codara browser has the keyboard, not while a
dialog, menu, popover or the first-run guide is open, and only when the
feature's control is on screen. It never covers the chat composer, a dialog
or the title bar, and steps aside while one is open.

- **Show me** starts a short tour: the guide card from the first-run tour
  points at the real control with a ring around it. Click the control, or
  **Done**, to finish; Escape ends the tour.
- **Got it** or Escape closes the tip. That tip does not come back. Using
  the feature also closes it.
- **Don't show tips** turns tips off. Turn them back on with **Feature tips**
  in Settings, General, Getting started. **Tips you have seen** with
  **Show them again** lets shown tips come back (greyed out until a tip has
  been shown).

To choose what is worth a tip, Codara notes which features you have used, the
first time you use each one, in `feature-tips.json` in the Codara home
(`~/.codarastudio`). It stays on this computer and is never uploaded. A
feature you already use never gets a tip.

### Terminal agent notifications

When Claude Code, Codex, Grok, Pi or Antigravity runs in a terminal pane,
Codara tells you when a turn ends or the agent needs you. The switches on the
Notifications page of Settings choose where these alerts appear (toast, system notification, sound).

- **Finished**: once per prompt you submit, when the agent's turn really
  ends (a subagent or background agent finishing does not count). The title names the agent and the tab (`Claude Code finished · api`), and
  the text quotes the agent's last message and how long the turn took.
- **Working in background**: a Claude Code turn can end while work it
  started still runs: background subagents, shells, workflows or monitors.
  The agent reports back on its own once they finish, so it is not ready
  yet. Its pane, its workspace in the rail, its card in the Agents view and
  the jump palette say it works in the background, and keep-awake and the
  quit prompt count it. "Finished" waits until that work is done and the
  agent has reported on it. A shell running a dev server, a watcher or
  `tail -f` never ends by itself and does not count; the alert names how
  many such tasks still run. Work that shows no sign of life for 30 minutes
  stops counting, and all of it ends when the agent exits.
- **Needs you**: a permission prompt, a question or a plan to review, with
  the tool or question named. It is separate from "finished" and appears
  again for each new prompt in the same turn.
- **Stopped**: the turn ended with an API error, or the agent exited with an
  error.
- Nothing is announced for a turn you interrupted with Esc or Ctrl+C, for
  what an agent does at launch, or while you watch the pane. A finished turn
  in a split you can see in the focused window counts as watched (not one
  hidden behind a zoomed split); a prompt there still alerts until you select
  that split.
- Clicking an alert opens the exact pane.

The signals come from the agents themselves: Claude Code's hooks and status
reports, and Codex's notify program and session file (see
[on-your-machine.md](./on-your-machine.md) for what Codara adds to your
config). Agents without those fall back to reading the screen.

### Idle agents sleep

An agent terminal (Claude Code, Codex, Grok or Pi) that finished its turn and
sits untouched is stopped after the time set in Settings, Sessions, **Let
idle agents sleep** (`agentHibernationMinutes`: any whole number of
minutes from 0, which is off, to 720; 30 by default, with Off, 15, 30, 60
and 120 as quick picks). This covers every pane except the one you are
typing in: panes in other workspaces, in other tabs, and panes beside yours
in a split.
Its output stays in the pane, a **Sleeping** chip marks it, and the hover
text on the rail's tab count says how many agents are asleep.

A sleeping pane fades its output behind a solid scrim (the wheel still
scrolls it, and its text can still be selected) and shows, centred on the
pane at any size, a moon above one pill: what the session was about, since
when it sleeps, how much memory the stop gave back, and **Resume**. The
title is the name you gave the session (`/rename`), else the title the
agent gave it, the note it posted on the rail, or your last message; the
last thing you asked is the pill's hover text. It is read once, when the
agent stops, and is never written to the log. A narrow pane drops parts of
the pill (they stay in its hover text), down to Resume alone. The memory
figure is what the pane's processes held when they were stopped (on Linux
their own memory, not files the system keeps cached); the log line has the
same figure.

Nothing comes back by itself, not even when you open its workspace: press
**Resume**, or Enter or any letter in the pane, and the agent resumes its
exact session in place (the key is not typed into the agent). Shift+click or
Shift+Enter on **Resume** does the same and pins the pane **Keep running**.
Opening its card in the Agents view resumes it too. If the resume fails,
the pill says why and offers it again.

**Sleep now**, the moon button in an agent pane's toolbar, puts that agent
to sleep at once: no idle time, even in the pane you are typing in, with
**Let idle agents sleep** off, or in a workspace set to Never. Every rule
below except the idle time and **Keep running** still holds. An agent Codara
reads only from its screen (no hook has reported from it yet) must also have
printed nothing for 5 seconds, since a frame of work can look like an idle
prompt. When a rule keeps the agent running, a line under the toolbar says
why for six seconds (for example "Its box may hold text you did not send.
Send it, or clear it with Ctrl+C, then try again."), and the button's hover
text says the same. After the sleep the keyboard focus moves to the card's
**Resume**. A pane pinned **Keep running** can be put to sleep this way
too, and is still pinned when it resumes.

Codara only lets an agent sleep when all of these hold, and keeps it running
whenever it cannot tell:

- the agent's turn ended, it is not waiting for an answer, and there is no
  text you typed but did not send (Esc, the arrows left and right and
  Backspace after your last message do not count as text, nor do keys that
  answer a dialog, and Ctrl+C at Claude's, Codex's or Pi's prompt empties
  the box);
- nothing is scheduled: a Claude Code `/loop` wake-up holds its pane until
  a little after the wake-up time (an hour at most), a repeating cron job
  until it is deleted (30 days at most, Claude Code's own limit for a
  repeating task, plus an hour for its last run), a one-time cron job until two
  minutes after it fires (a week at most, or 24 hours when its time cannot
  be read), and a dialog at startup (an MCP server approval) for up to 10
  minutes;
- nothing was typed into or printed by the pane for the whole idle time,
  and you did not open, click or scroll it in that time;
- its session can be resumed exactly as it is;
- nothing else runs in the pane: no dev server or other program you started,
  and no command the agent started after it launched (the MCP servers it
  starts in its first minute do not count, and Codara's own tools never do);
- the pane is not pinned with **Keep running** (the sun button in the pane's
  toolbar, shown on agent panes);
- no paired phone has the pane open (Remote Access).

A workspace can have its own time. Under **Idle agents per workspace**
(`agentHibernationWorkspaces`) each workspace follows the default, never
lets its agents sleep, or uses its own number of minutes; a workspace with
its own time lets its agents sleep even while the default is Off. The
workspace's menu in the sidebar has **Agents never sleep here** for the same
thing.

While the computer is low on memory, idle agents sleep sooner: after 10
minutes when less than 12% of its memory is available, and after 3 minutes
under 5%, whenever that is sooner than the workspace's time. Every other rule above
still has to hold, an agent never sleeps later because of it, and a
workspace set to Never is left alone. Turn off
**Shorter idle time when memory is low** (`agentHibernationSoonerWhenLow`, on by
default) to keep your setting's time whatever the memory.

Cora's worker panes and phone panes never sleep. A pane that is still asleep
when you quit comes back asleep, with its card, when **Resume running agent
sessions when Codara reopens** is on: nothing is launched for it until you
press Resume, while the agents that were running at quit resume as before.
With that setting off its session is not kept, like any other. If the window
reloads while an agent sleeps, its pane stays asleep, still shows what the
agent last printed, and resumes when you ask, whether or not that setting
is on. Sending a selection or a
screenshot to a sleeping agent is refused with a note to open its pane and
press Resume first, so nothing is pasted into a pane with no agent to read
it.

To see why an agent did or did not sleep, look for `[agent-hibernation]` in
`logs/main.log` (included in **Export diagnostics**). Each pane gets one line
when its answer changes: `is sleeping`, or `stays awake:` with the rule that
held it, such as how long ago it last printed or which other program runs in
it. Programs are named without their arguments. A change of memory level is
logged too (`memory ok -> low (9% available)`), and a sleep under pressure
names the level.

### The notification center

The bell in the title bar keeps every alert, including the ones you did not
see because you were watching, Do Not Disturb was on, or the source was
muted. Its badge counts the questions you have not seen yet that are still
waiting on you (a Cora run, a terminal agent or an automation that needs you),
leaving out muted sources and questions whose pane or run is gone. The
**Needs you** tab and the pinned section count exactly the same rows. When
there are none, a dot means there are other unread alerts; teammate pushes
and muted sources do not light it.

- **Needs you** sits on top: the unseen questions, each with its action on
  the card (**Reply in terminal**, **Open run**, **Open automation**). A
  blocked Cora run or automation shows its answer options as buttons and a
  reply field, so you can answer without leaving what you are doing. An
  answered card stays where it is, turns green and says "Answer sent" until
  you close the panel; it no longer counts toward the badge. A question you
  have read or muted is still open but no longer pinned: it stays in its day
  with a **Waiting** tag and a quiet button, and the header says how many
  (for example "Needs you 6 · 9 seen"). A question stops waiting once its
  source moves on: the agent resumes, the run continues, finishes, is
  stopped, cancelled or deleted, the automation stops, or the pane closes.
  It then reads **Resolved**, or **Pane closed** when
  its pane is gone, and leaves the unread count. A terminal prompt from
  before a restart no longer counts.
- Below it the history is grouped by day, or by workspace with the folder
  button. Repeats from one source fold into one row: a prompt between two
  finished turns does not restart the count, and the last three distinct
  messages stay on the row (a bot's row reads "52 pushes to main,
  feature/sync" with **3 earlier** to expand). The same alert from several
  panes stacks under one heading such as "Claude Code finished 7× in
  api-server", which counts finished turns; the control under it counts the
  rows it opens ("Show 3 panes · 1 unread"). Pull requests stack as "Pull
  requests #41, #42 in api-server"; pushes stack only when the same people
  pushed to the same repository.
- Filters: **All**, **Needs you** and **Unread**. The filter and grouping are
  remembered.
- Clicking a row opens its exact pane, run or automation and marks it read.
  If the pane was closed or the run is no longer available, the row says so
  and opening it lands on its workspace instead; rows of a removed workspace
  open nothing. Opening the pane, run or automation yourself also marks its
  alerts read, except the messages of an automation's Notify steps.
- Hover a row for **Mark read** or **Mark unread**, **Mute** and
  **Dismiss**; they take the place of the time while the pointer is there.
  The mute menu picks how long first (**1 hour** or **Until morning**, the
  next 08:00), then what: this pane, run, automation or repository;
  the agent everywhere (**Claude Code everywhere**, **All Cora runs**, **All
  automations**); or everything in the workspace. A source that can never
  notify again, such as a closed pane or a finished run, is not offered.
  Muted sources still land in the history, silently; the footer lists active
  mutes with **Unmute**. **Clear all** removes everything except the
  questions still waiting, and says how many it keeps. **Clear all** and
  **Dismiss** can be undone for a few seconds; removals made while the undo
  bar shows are undone together.
- Keys, with the list focused: Up and Down (or J and K), Home and End, Enter
  to open, R to toggle read, M to open the mute menu (arrows move in it,
  Enter picks, Tab leaves it), Delete to dismiss, Right and Left to show or
  hide earlier messages. Escape closes the menu, then leaves a reply field, then closes
  the panel and returns focus to the bell.

The history keeps 200 rows. When it is full the oldest read row goes first,
and an open question goes last, even once read. A question superseded by a
newer alert from the same source (the run failed, the pane asked again)
reads **Resolved**. Read rows are dropped after 7 days and any
row after 30 days; a question still waiting on you keeps the 30 days even
once read. It is saved in `notifications.json` and the mutes in
`notification-mutes.json` (see [on-your-machine.md](./on-your-machine.md)).

### The Agents view

The switch at the top of the rail's Workspaces section picks what the
section lists: **Workspaces**, your workspaces in your own order (the
default), or **Agents**, every agent of every workspace sorted by what it
needs from you. The history button beside it opens the session picker on this
workspace's past sessions (see
[agent-session-search.md](./agent-session-search.md)). Codara remembers
the choice when it restarts. While the
Workspaces list shows, the **Agents** side of the switch counts the agents
waiting on you. Creating or renaming a workspace or a folder switches back
to **Workspaces**, where you type its name.

The Agents view is an inbox, after T3 Code's thread list. Every agent sits
under one of four headings, in this order, each with its count; click one
to fold or open it (the folding is remembered):

- **Needs you**: a terminal agent waiting at a permission prompt or a
  question, one that stopped with an error, and Cora chats that asked you
  something or are paused. Its count is the switch's badge.
- **Working**: terminal agents in a turn and Cora chats that are planning,
  working or reviewing, including automation runs and board cards while they
  work.
- **Done**: terminal agents back at their prompt, and Cora chats that
  finished, failed or were cancelled in the last 12 hours.
- **Settled**: agents you put away, one line each, folded until you open
  it. One comes back by itself when it does something new: starts working,
  asks something, or finishes a turn you have not seen.

Each row has three lines: the workspace, with its icon in the workspace's
colour as the Workspaces list draws it (a workspace with no colour keeps a
grey icon), the title (your last prompt when
the agent's hooks report it, otherwise its tab, or a name you gave it), and
the branch with its pull request (#61 with ✓, ✕ or a dot for its checks).
When a finished agent has an open pull request the row adds its +/- line
counts. The agent's mark shows only when it is not Claude Code. The top
right says **Input**, **Failed**, **Done** or **Working** with how long it
has worked; a row you have seen shows its age instead and a dimmed title.
The question or the last message is the row's tooltip. A terminal agent
Codara stopped to save memory (see [Idle agents sleep](#idle-agents-sleep))
stays with the finished ones; opening it resumes it.

Point at a row, or reach it with the keyboard, and the top right turns into
**Settle**. When a workspace's pull request is merged, its finished agents
settle themselves. After a settle the bottom of the list says so with
**Ctrl+Z to undo** (⌘Z on a Mac) for a few seconds.

Right-click a row for **Open**, **Merge PR** (only while the pull request is
open and its checks pass), **Settle**, **Pin** (pinned rows stay on top of
their section), **Rename**, **Mark unread**, **Copy link** (the pull request's)
and **Delete** (closes a terminal agent's pane or deletes a Cora chat, after
you confirm). Merge PR reads GitHub again first. Into main, master or the
repository's default branch it shows the same confirmation as the Git panel;
into any other branch it squash-merges right away and settles the row.

Clicking a row, or Enter on it, switches to its workspace and opens its pane
or chat, where you answer it: a terminal agent's prompts are menus that take
keys, so Codara never pastes into them.

Keys: Left and Right move between **Workspaces** and **Agents**; in the
list, Up and Down (or Home and End) move between rows in the headings'
order, E settles the row in focus, the menu key or Shift+F10 opens its
menu, and Ctrl+Z (⌘Z) takes back the last settle.

### The Catch-up panel

The Catch-up panel is a section under the Explorer's file tree, on unless you
turn it off in **Settings, Sessions, Catch-up panel**. Like the other sections
it folds from its header, moves by dragging the header, and takes its height
from the line above it (arrow keys too, once focused); with nothing to show it
is one header line. For the agents of the workspace in view it lists:

- **Needs you**: what each session asks you. An ask stays until it is
  settled: a newer report that leaves it out does not close it. It goes when
  the agent writes `Withdrawn: <the ask>`, when you press its own **Got it**,
  when you end the session, or when you send that session a message: then
  it leaves at once, and comes back only if the agent's next report asks it
  again. A question asked again is one row that says how many times and
  since when.
- **Finished**: a short summary of the reports since you last pressed **Got
  it**, one line per subject with where it stands now ("7 reports from 1
  session, since 17:12" above them). A subject is the first pull request or
  issue a report names, else the bold phrase it opens with, else its session;
  the newest report about it gives the line, with "merged", "approved",
  "failed" or "waiting" when it says so, and "3 updates" when there were
  more. At most five lines: past that, "and N more" opens the rest. Open a
  line to read its newest report in full, with the older ones under
  **Earlier**, each of which opens the same way.
- **Running**: one quiet line for each thing a report says still runs, and,
  while an agent is mid-turn, one line with what it is doing and how long it
  has worked. For Claude Code that is the step its newest tool call says, in
  words ("Run the unit tests", "Reading cart.ts", "Agent: Review the
  summary"; a command's own description, never the command), with its status
  note quieter under it. Without a step it is the agent's note, else (a Cora
  chat) its own newest message, else "Working"; never your prompt and never
  the tab's title. A prompt it raises mid-turn shows under Needs you. These
  live lines change at most once a minute per agent; a line goes at once when
  its turn ends.

The header counts the open asks. Click a row (or press Enter or Space on it)
to open it in place: the whole text with its lists, code and links, the
report's **Verified** lines and where it came from. A link opens the way a
terminal link does. **Got it** at the foot marks what is listed as read:
finished items go, asks stay, greyed, until they are answered or replaced.

The panel lists the notes of the agent in the focused pane, named on the line
at its top. When other sessions ask you something, one quiet line says "2 asks
in other sessions": press it to list them, and press one to go to its pane.
With no agent in the focused pane (a shell, a file), every session is listed,
each row named, and opening a row also takes you to its pane.

Each ask and each Finished line has its own **Got it** and **Explain more**, at
the end of the row once it is open (press the row, or Enter on it, then Tab
past the note's links). A closed row has neither: pressing it only opens it,
and a double click on it never presses them. Got it takes that note
alone and tells the agent nothing. Explain more sends the agent one line that names the note by
kind and time and quotes it, `Explain more, simply, your ask from 12:05:
"..."` (or `your report from ...`), the same way as the CI line above: a
Claude Code session Codara started reads it as Codara Studio's message, any
other agent gets it typed with the '[From Codara Studio, not typed by you]'
opening, and an agent at work gets it when its turn ends. The row says "asked to explain" until the agent's next
report; a second press within a minute sends nothing. It is not sent while
the agent asks you something on screen, or while you are typing in its tab:
the row says why.

An agent can read its own notes and what you did with them
(`codara_catch_up_read`), for instance before it asks again.

**You asked** lists the questions you typed to a Claude Code session
yourself: a message you sent with Enter in its tab that has a question mark
ending a sentence (code and web addresses aside). It shows "waiting for the
answer" while the agent works, then the first lines of the agent's final
message; open it for your message in full and the answer drawn like a note.
A message you send before the answer joins the same row. When the reply only
asks you something back, that ask is under Needs you and the row goes. Esc
before the answer, a turn with no message or an ended session closes the row
with a line saying so. Its own Got it takes it off. Nothing is sent to the
agent for it, and the agent cannot read it. Codex sends no prompt text, so
its questions have no row.

It is read from each agent's own end-of-turn message (headings such as
**Changed**, **Still running** and **Need from you**, or a `Still waiting:`
line), with no model call. The reports change when a turn ends, or when you
answer or end a session; while your
pointer or the keyboard is in it, what came after waits behind "N newer ·
show". Claude Code and Codex panes take part. What it holds is kept in
`catch-up.json` in Codara's folder, so it is still there after a restart.

With the panel on, an agent whose last report still asks you something shows
as **Needs you** in the Agents tab and on its rail line, with that question,
instead of Done. It goes back to Done when you answer or a later report drops
the question.
Each Got it also leaves a small record of what you saw for the agent's session
to read (see [The Got it record](./on-your-machine.md#the-got-it-record)).

### Check first and missed runs

These two settings belong to each automation, not to the Settings dialog: open
the automation in the editor and select its trigger. The cron and interval
triggers show both; the folder, git, "Pull requests", "After automation" and
"Automation activity" triggers show only Check first. Manual and continuous triggers show
Check first only with a cadence loop, whose later passes it checks.

**Before each run** (the **Check first command**) takes an optional shell command. It runs in the
workspace folder before every pass that the trigger starts (and before every
pass of a cadence loop). Exit code 0 runs the pass. Any other exit code, a
timeout (1 to 600 seconds, 60 by default) or a command that cannot start skips
the pass: no agent starts and no tokens are spent, and the automation's
history shows a **skipped** row with the reason and the last lines the
command printed. The same skip again, with no pass in between, updates that
row and counts it ("skipped 12 times") instead of adding one, so a check that
often says "nothing to do" does not bury the real passes. **Run now** never
runs the check, and neither do the later passes of a loop that already started
(a cadence loop aside). **Test check** runs the command once,
right away, and says whether the pass would run. The command gets
`SPARK_AUTOMATION_ID` and `CODARA_AUTOMATION_PRECHECK=1`. It runs in your login
shell on macOS and Linux, and in Command Prompt on Windows, where a
**PowerShell** choice is also offered. A check on several lines runs them in
order and the last line's exit code decides. Command Prompt reads only one
line, so Codara joins the lines the way a batch file reads them: with `&`
between statements, a ( ) block and a `^` continuation kept whole, and `rem`
or `::` comment lines left out. A command is at most 4000 characters. Quitting
Codara stops a check that is still running, and that is not recorded as a
skip.

**If a run was missed** decides what happens to a scheduled time that passed
while Codara was closed or the computer was asleep. Codara checks when it
starts and when the computer wakes up, and never starts more than one pass to
catch up, however many times were missed.

- **Skip it** (the default) starts nothing and adds one **skipped** row that
  says how many times were missed.
- **Run once when back** starts one pass, marked **caught up** in the history,
  if the latest missed time is recent enough (12 hours by default, up to 7
  days). An older one is skipped and recorded the same way.

A scheduled time that passed less than 2 minutes before the computer woke up
is not missed: it runs as usual, and the earlier times of the same sleep are
not reported.

A paused or turned-off automation has no missed runs: turning one back on, or
changing its schedule, starts counting from that moment. Before this setting
existed, a cron trigger fired once, late, after the computer woke up; it now
follows the policy above, so an automation that should run after a sleep
needs **Run once when back**.

## The Capability Center

The Capability Center is where you decide what Cora, its workers and your
CLIs can use. Open it from the **Tools** button in the Cora composer, the
**Open Capability Center** button in Settings > Agents, the profile menu in
the composer (**New profile**), or the `capabilities.open` command (unbound
by default; bind it in Keybindings). It has six sections:

| Section | What lives there |
|---|---|
| Tools (MCP servers) | Your MCP servers, one row per name. **Cora** and **Workers** switch a server on for Cora and for Pi workers; the **Claude CLI**, **Codex CLI** and **Grok Build** columns show whether that CLI loads it, with **Add** to copy it there. Each row says what Cora and workers actually get, has **Test** (starts the server once and lists its tools), **Edit** and **Remove**. The built-in Codara Studio server sits on top with an on/off switch per CLI; switching it off removes Codara's entry from that CLI's config, and it stays off across restarts. |
| Skills | The skills agents can load, with a switch for Cora and workers and the same CLI columns. A skill imported from git says where it came from, shows **Update available** when its folder changed upstream, and has **Update** and **Roll back**. Skills from Claude Code plugins are listed below, read only. |
| Profiles | Separate Coras with their own instructions and memory: create one, edit its instructions (`PROFILE.md`), make it the default for new chats, or delete it. A new chat (including a board chat with no messages yet) picks its profile from the composer's profile menu; a started chat shows its profile as a chip that opens it here, and keeps it. |
| Memory | What Cora remembers for the profile you pick, globally and for this workspace. Global memory is the master switch: while it is off, workspace memory is off too and says so. **Open in editor** creates the file if nothing was remembered yet. |
| Worker models | Which models Cora may pick for its workers. Cora only uses a model whose provider has a signed-in account; the others are marked **Not signed in**. The last usable model cannot be switched off; an OpenRouter model only counts once its key is verified. |
| Behavior | Settings that apply to all workspaces. **Always verify edits with a worker** (`coraAlwaysVerifyEdits`, off by default): off, Cora makes small, low-risk edits (one to three files) herself and replies directly; on, every project change goes through a worker and a verifier on another provider. It applies the next time Cora starts in a chat. Then three worker and CLI switches: mention MCP servers in worker prompts (`agentMcpSyncEnabled`), mention skills in worker prompts (`agentSkillSyncEnabled`), and **Codara tools in other apps** (`studioToolsInOtherApps`, off by default), which also adds the `codara-studio` MCP server to your global Claude Code and Codex config so sessions outside Codara can use it; sessions Codara starts get it either way. |

Every switch applies as soon as you flip it; there is no Save step and
nothing to lose by closing. Forms you type into (a server you are adding or
editing, a new profile, profile instructions) ask before Escape, a click
outside or **Done** throws away what you typed.

**Add server** asks for the server once and where it should be available:
Cora, Pi workers, and which CLIs (Claude, Codex, Grok) for every workspace or
this one. You can paste what a README publishes instead of typing: an
`mcpServers` JSON block or one entry of it, a Codex `[mcp_servers.name]`
table, a `claude mcp add`, `claude mcp add-json` or `codex mcp add` command,
or a bare command line. **Test connection** starts the server before you save
and lists its tools. Values that look like secrets are masked until you
reveal them. Editing a server that several files define opens the copy Cora
uses and offers to update the other copies too. When the copies disagree, the
row carries a **copies differ** badge whose tooltip names the file Cora uses.

The tools the built-in server provides are listed in
[mcp-tools.md](./mcp-tools.md).

### Where your MCP servers live

The Capability Center reads and edits each CLI's own config file, so a server
you add is the same entry the CLI would write itself:

- **Every workspace** saves to your private user config: `~/.claude.json`,
  `~/.codex/config.toml` or Grok's `config.toml`. This is the default.
- **This workspace, Claude (private)** saves to your own `~/.claude.json`
  under this folder only, the way `claude mcp add` does in local scope.
  Servers other projects keep there are never listed or changed.
- **Project `.mcp.json`** and the project's `.codex/config.toml` are usually
  committed to git. A value that looks like a secret (a token, key or
  password, or an `Authorization` header) is refused there: write it as
  `${VAR}` and set `VAR` in your environment, or pick a private location.

Editing a Codex or Grok server rewrites only the command, arguments,
environment, URL and headers. Other keys such as `cwd`,
`startup_timeout_sec`, `enabled` or per-tool tables stay as you wrote them,
and the rest of the file is untouched. Codex headers are read from
`http_headers`, `env_http_headers` and `bearer_token_env_var`. Grok's
`config.toml` cannot carry request headers, so a server that needs them stays
in a Claude or Codex config.

**Sync Claude and Codex** first lists what it would copy and writes nothing
until you confirm. It keeps scope: the servers in your user `~/.codex/config.toml` are
copied to your user `~/.claude.json`, and the project's `.mcp.json` servers
to the project's `.codex/config.toml`. A Codex server turned off with
`enabled = false` is not copied, because Claude has no such switch. A secret
copied into a project file becomes a `${VAR}` placeholder and the sync
summary names the variable to set. **Add** in a CLI column adds the server
to your user config there; a name that already exists is left alone.

### What reaches Cora

Servers switched on for Cora or for Pi workers are handed to Pi when a
session starts, up to 16 per session. A direct chat (one Pi agent answering
each turn, no manager) uses the servers switched on for Cora; the Workers
switch is for the workers Cora's manager starts. An open Cora chat picks up servers you
add, change or remove on your next message, without a restart. A server that
signs in through Claude's OAuth login cannot be used from Cora; give it an
`Authorization` header instead.

### Skill origins and updates

**Add skill** can import a skill from a folder, a zip file or a git
repository. Codara remembers where each one came from (the address, branch or
tag, commit and folder in the repository) in its own folder, never inside the
skill, and the skill's row shows it. Copying a skill to the Claude or Codex
CLI with **Add** carries that record to the copy. A skill you remove outside
Codara and replace with another in the same folder loses its record, so the
new one is never updated from the old one's source.

For skills from git, Codara asks the repository whether it moved when the
Capability Center opens, at most every six hours (30 minutes after a failed
check), and when you click **Check for updates**. A check runs `git
ls-remote` and, only when the branch moved, reads that commit's folder
listing without downloading files, so a repository of many skills flags only
the skills whose folder changed. It uses no model and no tokens, and never
opens a sign-in window.

**Update** replaces the skill with the repository's version and keeps the
one it replaced; **Roll back** restores that version in one click. The skill
keeps its name, so its switch and the agents that know it are unaffected,
and new Cora chats and workers load the new version. A copy inside a CLI's
skill folder is changed only when you click one of these.

Skills that come with Claude Code plugins are listed under **From Claude
Code plugins**: the enabled plugins' skills for this workspace, with the
plugin, marketplace and version. Claude Code installs, updates and removes
them with `/plugin`; only the Claude CLI loads them.

Skills reach Cora too. Cora loads the skills kept in `.pi/skills`,
`.agents/skills`, the workspace's `.claude/skills` and `.codex/skills`, and
your user skill folders for Pi, Claude and Codex. A skill switched off here
is not loaded by new Cora sessions. Removing a skill moves its folder to the
trash.

## Clean up worktrees

Clean up worktrees lists every worktree of the repositories behind your
workspaces, so you can find the ones that only take up space and remove
several at once. Open it from the menu on a workspace's row in the rail (**Clean up
worktrees…**, which starts filtered to that workspace's repository) or
with the `worktrees.cleanup` command (unbound by default; bind it in
Keybindings). SSH workspaces are not listed.

Each row shows the branch, the folder, its size on disk, the last activity
(the newest of its last commit, checkout or index change), uncommitted
changes, how far it is ahead of or behind its upstream, whether it is merged
into the base branch (by a merge, a squash or rebase, or a merged pull
request), and its pull request when the GitHub CLI is signed in. Sizes are
measured in the background, one worktree at a time and for at most four
minutes per opening, and kept in `worktree-sizes.json` so the next opening
starts with them; **Measure sizes again** measures the rows shown again. The
search box matches branch, folder, repository, workspace and pull request;
**Merged**, **Stale for** (7 to 90 days without activity) and **Larger than**
narrow the list, and the column headers sort it. Rows keep their place
while sizes land, so nothing moves under the pointer; a dot on the sorted
column means newer sizes would change the order, and a click sorts again.

Removal goes through two steps. **Review removal** checks each picked
worktree again and shows what would be lost. These always stay, whatever you
confirm: the main checkout, a worktree in use (an open terminal, an active
Cora run, a running dev server, the agent that made it still open, a running
program, or Codara itself), a locked worktree (even when its folder is away),
one with another checkout inside it, and one that holds your home folder or
another tool's (such as `~/.claude`). A worktree with uncommitted work, or
with commits that are not merged, needs its own confirmation. **Delete branches that are merged** (on by
default) deletes a branch only when it is merged and not a long-lived one
like `main` or `develop`; a branch with commits that are not merged is never
deleted, and the last step lists it under **Branches kept for review**.
Before removing a worktree Codara saves its last commit, and its uncommitted
changes when they are small enough (ignored files never), under
`refs/codara/removed-worktrees/` for 30 days. Each removal checks again under
the repository lock and stops if anything changed since the review. A
workspace row for a removed worktree leaves the rail, and every removal is
logged to `logs/worktree-audit.jsonl`.

### Merged and missing worktrees in the rail

A worktree workspace whose branch is merged into its base shows **merged**
under its name. Hovering the row shows **Clean up**, which removes the
worktree, deletes the merged branch and drops the row in one click, with the
same checks and recovery ref as Clean up worktrees. Its own idle terminals
close with it; uncommitted work, a branch that is not merged, a running
program, an active Cora run or a dev server stop it, and the toast says why.
Having made a worktree is not using it: the tab of the agent that made it
(such as a coordinator chat in another workspace, open for days) holds it
only while that agent works inside it (its folder or shell is in the
worktree). Ignored files alone (local data, build output) are asked about,
not held. When an agent's tab does hold it, the line under the row names
that tab and its workspace, and for a tab still called after its agent
("Claude Code") the session's name and the tab's group.
A worktree with no commits of its own yet is not called merged, and the tab
of the agent that made it holds it, since that agent may be about to start.
After a week untouched, such an empty worktree offers **Clean up** too, even
with that tab open, and never goes on its own.

A merged worktree goes on its own, with a toast, once nothing is left in it or
using it. **Settings, Git, Worktrees, Remove merged worktrees on their own**
turns this off (on by default). All of these must hold: its folder is there and
registered with git, it is on a branch that is not long-lived, its work is
provably in a remote base (a merged pull request for that exact commit or a
later head of its branch, also when stacked on another merged pull request,
its commits in the base or the default branch, or its content in the base
with its last commit still on its remote branch), its branch has nothing its upstream lacks, no uncommitted
or untracked files, no lock, no open tab of that workspace, no terminal, Cora
run, dev server or running program in it, the tab of the agent that made it is
closed, works from another folder or has been quiet for 30 minutes, and nothing
has touched it for 30 minutes. Ignored files a fresh checkout cannot bring back
(`data/`, `.env.local`, not `node_modules/` or build output) are first copied to
`~/.codarastudio/worktree-archive/<date>/<repo>--<branch>/` and counted; a copy
that fails keeps the worktree. Archives older than 30 days go at startup. One
toast sums up each pass ("Removed 4 merged worktrees, 1.6 GB freed, data archived
for 30 days"); clicking it opens the archive. What could not be read counts as in use,
and on Linux a program with a file open inside it counts as running in it. A
worktree with a drive mounted inside it (rclone, sshfs, a bind mount) is kept.
Anything else stays in the merged group, one click from **Clean up**, and goes
on its own once what held it is gone. It never forces, and the last commit stays
recoverable under `refs/codara/removed-worktrees/` for 30 days. Windows offers
no process scan, so there it stays a click.

A workspace whose folder is gone is struck through and reads **Folder gone**.
Hovering it shows **×** (**Remove from rail** in its menu), which drops the
row and git's record of the worktree; for a worktree it deletes the branch
only when it is merged, and keeps one with unmerged commits.

When a worktree's folder is already gone and its branch is merged or gone
too, Codara cleans it up by itself (git's record, the merged branch and the row) and says so, at the rail's next
check (every 5 minutes, and when the window comes back to the front), even with the
tab of the agent that made it still open. It never does that while a
terminal, run or dev server of that workspace is open, when git could not read the branch, while the branch has
commits its upstream lacks, for a locked worktree, or when the folder above
it is gone too (a drive that may only be unmounted). Deleting a worktree
workspace with **Also delete the branch** no longer fails when the branch was
already deleted (by a merge on GitHub or an agent); a branch with unmerged
commits is kept and a note says so.
