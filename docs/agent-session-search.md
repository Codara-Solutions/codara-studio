# Agent session search

Codara keeps a local index of what you and your agents said in past Claude
Code, Codex, Grok, Pi, Antigravity and Cora sessions, so you can find a
conversation by its words and pick it up where it stopped. The code is in
`src/main/session-search/` (the index and its thread), the renderer side in
`src/renderer/src/components/session-search/`, and the types both share in
`src/shared/session-search.ts`.

## Starting a session

Choose **New session** in the tab strip or press Mod+Alt+N. An empty
workspace already shows this launcher. Pick **Chat** or **Terminal**, then
an agent or one of the workspace's three most recent sessions. Left and
Right select the view. Up and Down move through agents and recent sessions.
Enter opens the selection.
The session picker offers the same view choice. Studio remembers it for
the next launch. Remote workspaces open in Terminal.

Both views use the same local CLI process. Switch in the pane to see the
terminal or write the next message in Chat. Mod+L focuses Chat in an active
agent pane. The **Open shell** button starts a plain terminal.

With an empty draft, **Undo last turn** on an idle Codex conversation
returns the last message to Chat after Codex confirms the rewind. Edited
files stay as they are. **Rewind in Terminal** opens Claude Code’s own
rewind menu, where you choose what to restore. If Studio cannot verify
the selection, check the native prompt in Terminal before continuing.

**MCP & skills** in New session shows the tools available to each CLI.
Open **Legacy jobs** for the Pi manager and worker controls used by older
automations. A note pinned by an agent in Catch-up belongs to the current
session. **Copy text** copies the displayed text without executing it.

The **+** menu opens a **Terminal** or **Browser** tab. To read past Cora
conversations, open the arrow beside **Auto** and choose **Archived runs**.
The transcripts are read-only and available even if session search is off.
Their boards, whiteboards and worker history remain accessible.

## Accounts in local sessions

Choose **Settings > Accounts > Add account > Antigravity** for Google
sign-in instructions. The Google card shows the login on this computer and
the percentage used for each model group. **Refresh** checks both with the
Antigravity CLI. To switch, choose **Change Google account** from the
card's menu, run `agy logout` and `agy login` in a terminal, then refresh.

**Pi session account** applies the next time Studio starts or resumes Pi in
a local bash, zsh, sh or fish shell. Open panes keep their current login.

- **Pi settings and providers** keeps Pi's own credentials and extensions.
  Under **Pi providers**, choose **Show models** to ask a configured provider
  for its catalog. Filter the list or add missing models. Removing a provider
  changes the local configuration. Studio asks for confirmation and saves a
  private backup beside `models.json`. Separately stored keys stay in place.
- Choose a connected ChatGPT or SuperGrok subscription to use it without
  signing in again. Only accounts with a compatible Pi login appear here.
  Each pane gets a temporary copy of the access token. The refresh token stays
  in Studio. The session keeps its normal history directory. Close the pane
  and reopen the conversation if the temporary login expires. Use Pi's
  `/model` command to change models.

Commands you type yourself in a shell use that shell's settings. Windows and
SSH sessions use their own Pi login. Bundled Pi updates with Studio. The
**Update automatically** switch manages supported installations of Claude Code,
Codex and Grok while idle. Use `agy update` for Antigravity.

## Finding a session

Choose **Resume a session** or **View all** in **New session**, or press
Mod+Shift+H. The empty search box lists the most recent sessions.
Type to search. Each row shows the session's title
(the name you or the agent gave it, else its first prompt), the best
matching excerpt with your words highlighted, the agent, how many messages
it has and how long ago it was last used.

- **Workspace**, **Project** and **All** choose where to look: the current
  workspace's folder, every worktree of its repository (worktrees Codara
  removed included), or every session on this computer.
- **All agents** narrows the list to some agents.
- The refresh button reads new sessions now. Opening the view does the same
  when the index is more than a minute old.
- Up and Down move between the box and the rows; Enter in the box opens the
  first row.

Words match whole (the last one as the start of a word), so a typo used to
find nothing. When a search finds nothing, each word the index has never
seen is replaced by the indexed word one letter away (dropped, added,
changed or two swapped) that the most messages hold, and the search runs
again (when that word is not in the chosen folders, the next closest gets a
turn); the list then says **Showing results for deploy**. Words of one or
two letters and numbers are never replaced, and a search that finds
something is never changed. Only when the corrected words find nothing
together, or a word has no close match, does it fall back to sessions
holding any of the corrected words. The candidates come from the
index's own word list (FTS5's `fts5vocab`), so it works offline. The
`codara_session_search` tool does the same and its result names each
replaced word.

You can also search from the jump palette: type anything and pick **Search
agent sessions for "..."**. The session picker opens on that text, searching
every session.

Opening a result resumes the session in the chosen view, with the agent's
own resume command (`claude --resume <id>`, `codex resume <id>`,
`grok --resume <id>`, `pi --session <id>`), in the workspace whose folder
the session ran in. When no workspace has that folder, the deepest workspace
holding it is used, and when none does, the folder is added as a new
workspace. A session already running in a pane is gone to instead, because
two agents on one transcript would corrupt it. Cora rows are described below.

When a session's folder is no longer on the computer, it cannot be resumed:
the row says **folder gone**, and clicking it opens its transcript, read
only. The **...** menu on each row also has **View transcript**, **Copy
session id** and **Reveal transcript** (shows the transcript file in your
file manager).

## The session picker

Mod+Shift+H opens the session picker. Select a session to see its agent,
model, folder, branch, length and the end of its conversation.

Choosing an agent in a terminal pane's **+** menu
opens the same picker, showing that agent's sessions under a **New session**
row. **Open Pi agent sessions...** and its Claude, Codex and Grok siblings
are the same picker as commands you can bind. Enter starts a new session;
press Down to pick an earlier one, and Enter resumes it. The agent starts
without the picker when session search is off, when Settings leaves that agent
out, and on a remote workspace, since the index only holds this computer's
sessions.

One box searches session names, what you typed and what the agent replied.
Each result says which of those matched (**Name**, **You** or the agent's
name), with the matching words highlighted. With the box empty, sessions are
grouped as Pinned, Today, Yesterday, This week and Older.

| Key | Does |
|---|---|
| Up, Down, Page Up, Page Down | Move through the list |
| Enter | Resume, or go to its tab if it is running, or read it if its folder is gone |
| Alt+Enter | Fork: a new session from this one's history (Claude, Codex, Grok, Pi) |
| F2 | Rename; Enter saves, Escape cancels |
| Escape | Clears the box, then closes |

**Split here** resumes the session in a new pane beside the focused one, when
its folder belongs to the workspace on screen. The **...** menu pins, renames,
copies the id, reveals the transcript and deletes. Delete asks first. For
Claude, Codex and Grok sessions not running in a pane it removes the same files
as Settings, Sessions. A session that list does not have (an archived Codex
session, one in another account's home) says it can't be deleted from here
before asking anything. Cora runs have their own rule, below.

### Continue in another agent

The **...** menu of a Claude, Codex, Grok or Pi session whose folder is still
here also offers **Continue in Claude**, **Continue in Codex**, **Continue in
Grok** and **Continue in Pi** (every agent but its own). Antigravity rows have
only a title and a preview, and Cora runs are not terminal sessions, so they
offer none. The conversation goes to the other agent's provider only on that
click.

Codara writes a handoff note from what the index holds: the session's title,
folder and branch, what you and the agent said in order, and the path of the
original transcript so the new agent can read more. Tool calls and their
output are not carried; the files they changed are on disk. The note keeps the
first thing you said and the latest messages, up to 60,000 characters (8,000
per message), and says how many messages it left out. Strings shaped like
credentials are replaced with `[redacted]` (the credential rules of the
diagnostics export, `redactCredentials` in `src/main/diagnostics/redact.ts`).

The note is a file of Codara's own, `session-handoffs/<id>.md` in the Codara
home (folder 0700, file 0600), never anything in the agents' homes or
transcripts. Notes older than a week are removed when the next one is written.

A new tab opens in the session's folder with the other agent. Its first
prompt (the CLI's own prompt argument after `--`) tells it to read the note
and wait for you. Only the note's path
is on the command line, never its text. Continue in Pi refuses a Command
Prompt shell (Pi's line is typed in single quotes), and every target refuses
WSL, which cannot open the note's Windows path.

### Cora rows

A Cora row is a run in Codara's `runs/` folder, and the picker reads the run
when the row is selected, so its detail says what it is under **Kind**:

| Kind | What it is | Enter |
|---|---|---|
| Archived chat | A read-only chat transcript | **Open transcript**, or **Go to its tab** when a tab shows it |
| Loom pass | One pass of a Loom (`automationId`, run directly by one worker) | **Open pass in Automations**: the Loom, with that pass open in its history and its run peeked |
| Automation run | A pass of an older managed automation | **Open run in Automations** |
| Workflow run | A run a workflow script drove | **Open run in Automations**, on its Workflows view |

A pass its Loom no longer lists (the Loom was deleted, or **Remove** took the
pass out of its history) has nowhere else to be shown: the button reads
**View**, and Enter opens its transcript in the picker, read only, with a line
saying why. So does a run whose folder is already gone. **Whole transcript**
works for every Cora row.

The **...** menu offers **Delete...** for a Cora run that is finished, that
no Loom still uses, and that no tab shows. These have no Delete, and the
detail says why:

- a run that is working: planning, running, reviewing, or stopped with a
  worker still going;
- a run a Loom holds as its current run. Unless a Loom isolates its passes,
  every pass of a cycle runs in the same run, which reads as finished between
  passes, and a paused Loom or one waiting on your answer keeps it too.
  Deleting it would stop the Loom, so stop the Loom first. When the Looms
  cannot be listed, Delete is not offered either;
- a run open in a tab: its chat, its Runs tab or its workers' tab.

The confirm says what goes: "Deletes this run and its saved output from this
computer, including memories saved from it", then that its Loom and its other
passes stay. When several passes of a Loom ran in this one run, it says
"Deletes these N passes". The picker reads the run again just before
deleting, and main checks the same rule once more in the run's own queue
(`deleteRun(runId, { refuseLive: true })`), so a pass that starts in the
meantime is refused, not cut off. A refusal says why in the status line.

Delete is the run store's own delete (`orchestration:deleteRun`, the one the
chat list and Settings, All runs use without that check; the handler only
takes ids of the run store's own `run-...` shape). It removes the run's folder
(`run.json`, its event log, prompts, worker logs and saved output), the run's
own checkpoint refs in its repository, its outcome record and quotes in
learned memory, and the throwaway sandbox worktrees its own workers used. It
refuses, and changes nothing, while one of those worktrees holds changes not
confirmed merged back. It never touches the Loom or automation (its settings
and history stay as they are), other runs or passes, your own worktrees, or
other runs' checkpoints. The row leaves the list at once and the index on the
pass the delete starts.

### Names and pins

A name is yours, not the agent's: it is stored in `session-labels.json` in the
Codara home, never written to a transcript, and the index reads it from there,
so it survives deleting or rebuilding the index. It shows wherever the session's
title does: the picker, the rail, the transcript view, Settings, the phone and a
tab opened by resuming it. Tabs already open keep their current title. Both the
name and the session's own title find the session. **Use original** clears the
name. Renaming a Cora chat renames the chat itself, with no separate name.

## What is indexed

Codara only reads the transcripts the CLIs already write, and never changes
them:

| Agent | Folder read |
|---|---|
| Claude Code | `~/.claude/projects/` (or `CLAUDE_CONFIG_DIR`), and Codara's own Claude account slot |
| Codex | `~/.codex/sessions/` and `~/.codex/archived_sessions/` (or `CODEX_HOME`) |
| Grok | `~/.grok/sessions/` (or `GROK_HOME`) |
| Pi | `~/.pi/agent/sessions/` |
| Antigravity | one table, `conversation_summaries`, of `~/.gemini/antigravity-cli/conversation_summaries.db`, opened read only |
| Cora | the chats in Codara's own `runs/` folder |

Antigravity is the exception: Codara reads none of its transcripts. From
agy's own summary of each top-level conversation it keeps the title, the
preview and the first workspace folder, so an Antigravity session is found
by its title and preview only. Resuming one types
`agy --conversation <id>` into a new tab. A conversation agy is working in
right now (agy marks it not fully idle) is not resumed a second time: its
row says "Open in Antigravity" and Enter only tells you it is open in
another Antigravity tab. When the database is missing or its table has
another shape, the picker offers only a new session.

From each session it keeps the text of your messages and the agents'
replies, the title, the first prompt, the folder, the git branch when the
transcript records one (Claude Code always, Codex in newer sessions), the
agent, the model, the number of messages and when it started and was last used. It leaves out tool
calls and their output, reasoning, images, the context the CLIs inject
around a prompt, subagent threads, Codex exec runs, and any line longer than
1 MB. A folder reached through a link is read once, by its real path, and
copies of the same transcript in two homes count once.

The index is a SQLite file, `session-index/sessions.sqlite` in the Codara
home (mode 0600, in a folder only you can open, see
[on-your-machine.md](./on-your-machine.md)). With **Keep sessions the agent
removed** off, the default, it is a cache: deleting it loses nothing but the
time to build it again. With that setting on it is not only a cache any
more, see below.

## Sessions the agent removed

Agent tools delete old transcripts on their own: Claude Code removes a
session 30 days after its last use unless you change its
`cleanupPeriodDays` setting. A pass drops a session whose transcript is
gone, so that work could no longer be found.

**Keep sessions the agent removed** (off by default) changes that. When a
pass finds that every file of a session is gone, from a folder it could
read, the session stays in the index as a **kept copy**: the messages, title
and facts the index already held, nothing more (no transcript file is
copied, and subagent threads were never indexed). A kept copy:

- is found by search like any other session, by you and by the
  `codara_session_search` tool, whose result then carries a `kept` note;
- says **Kept copy** on its row, and choosing it opens its text to read. It
  cannot be resumed, forked, split, revealed or deleted, because there is no
  transcript left;
- turns back into a normal session if its transcript comes back.

Sessions the index still holds when you turn the setting on are kept too,
even if their files were deleted before (a pass with the setting off has
already dropped those it saw gone). A session in several files (Codex
segments) is kept once its last file is gone; a file removed before that
takes its part of the text with it, as before. A pass drops nothing from a
folder Codara could not read this time. A Rebuild with the setting on cannot
tell such a folder from a deleted one, so it keeps those sessions as kept
copies until their transcripts can be read again. The live sessions of an agent you take out of
**Agents to include** leave the index; its kept copies stay, unsearched,
until you forget them. A session you delete in Codara leaves the index at
once and is never kept: keeping is only for transcripts an agent tool
removed on its own.

Because nothing on disk can build them again, the index now holds the only
copy of that text, and it is treated that way. **Rebuild index** and a new
index format carry kept copies into the new file, and with the setting on
also the sessions whose files are already gone but no pass has marked yet. Only you remove them:
**Forget kept copy...** in a row's **...** menu removes one, **Forget kept
sessions** in Settings removes all, and both rewrite the file so the text is
not left anywhere in it. Turning the setting off asks whether to forget the
kept copies now or keep them until you forget them; **Delete index** says
how many will be lost before it runs. An index file too damaged for SQLite
to open loses them.

## How it stays out of the way

- It runs on its own thread with a capped heap, never on the main thread,
  and at the lowest scheduling priority on Linux.
- Transcripts are read in small chunks and only the prose is kept, so memory
  never holds a whole transcript. Each file remembers how far it was read;
  later passes read only what was appended, and a pass that is cut short
  continues where it stopped.
- Automatic passes work in short slices with rests between them, and wait
  while the computer is on battery or busy. The first build starts ten
  seconds after launch; after that, a pass runs a minute after launch and
  every ten minutes. A pass you start (opening the view, refresh) runs at
  once.
- The thread stops after three idle minutes.

On one developer machine (239 transcript files, 892 MB, giving 155 sessions
and 11,225 messages), the first build took 6.9 s at background pace (2.3 s
of CPU) and 2.6 s when started by hand, the measuring process peaked at
124 MB (47 MB before it started), the index came to 10 MB, searches
answered in 0 to 3 ms, and a pass with nothing new took 10 ms.
`scripts/profile-session-index.cjs` measures this on any computer without
touching its transcripts.

## The first build

The first time Codara finds agent sessions, it shows **Indexing your agent
sessions** with the build's progress ("172 of 172 sessions · 46K messages
searchable"). **Continue in background** closes it and lets the build go on
gently. It is shown once.

## Settings

Settings, Sessions, **Agent session search**:

- **Search agent sessions** turns indexing on or off. Off stops indexing and
  keeps the index until you delete it.
- **Agents to include**: sessions of agents left out are taken out of the
  index.
- **What agents can search**: what the `codara_session_search` tool may read
  (below).
- **Keep sessions the agent removed**, off by default (above). When the
  index holds kept copies, the row shows how many and the size of their
  text, with **Forget kept sessions**, also while search is off.
- **Session index** shows how many sessions and messages it holds and its
  size on disk. **Rebuild index** reads everything again and carries kept
  copies over.
- **Delete session index**, the last row: **Delete index**, clicked twice,
  removes the file and turns search off, so it is not rebuilt. With kept
  copies, the row and the second click say how many are lost with it.

## For agents

Agents Codara starts (terminal agents and Cora) get a read-only
`codara_session_search` tool in the `codara-studio` MCP server (see
[mcp-tools.md](./mcp-tools.md)). It searches the project of the workspace the
agent runs in, unless you chose **Every session** under **What agents can
search**, and answers with titles, session ids and excerpts of at most 240
characters. An agent never picks the workspace itself, and an imported pull
request's run cannot use it.
