# Design decisions

Look-and-feel decisions for Codara Studio, with the references behind them and
the rules they imply. Start here before changing how something looks, and add
a section when a new decision is made. Tokens live in
`src/renderer/src/styles.css`; reuse them rather than adding one-off colors.

A list that can grow shows a summary by subject first: one line per thing it
is about, where that stands now, and how many updates are behind it. The
details open on a press, in place (the Catch-up panel's Finished is the model).

## Reporting consent

One question, "When an agent finds a problem in Studio", with three choices:
Never send, Ask me every time, Send automatically. Ask is the default, and
continuing setup without answering keeps it. Draw it as radio rows
(`RadioRows`), so what each choice does is readable before choosing. No
choice refers to another, and one line says what a report holds. Welcome and
Settings > Privacy share the words and the preference. Feedback an agent
writes is always reviewed, so it has a note and no control.

## Workspace menu and delegated tabs

The compact text menu follows the terminal pane menu. Keep rename, icon,
pin and status together. Separate workspace actions and deletion with rules.
Omit trailing dots. Bulk cleanup stays in the command palette. Mark a tab
containing a delegated session with a small Subagent label beside its title.
The label follows the pane and leaves ordinary shells alone.

## Capability Center

Matrix, selected 23 December 2026. Borrow the compact tabs from the session
picker. Keep the dialog as wide as Settings, with one column per agent in
the same order for servers and skills. Show installed tools with a check,
available tools with a plus, and keep row actions behind a disclosure.
When the columns no longer fit, repeat the agent names beside the controls.

## Workspace views

The tab strip + opens workspace views as tabs. A terminal's + splits that
pane to the right. Move a view by dragging its menu entry, tab or pane grip
onto Catch-up. Remember only explicit drops per workspace. Closing the
docked view restores Catch-up. Keep the header free of a second picker.
Keep Add pane to one screen: Terminal, Browser and Catch-up, then the
installed agents in a compact grid with the same marks and Chat or Terminal
preference as Home and New session. Every choice splits the pane to the right. Keep command strings
out of the menu and keep the selected destination through the choice.
Board uses layout A (2026-12-20), inspired by Tern Kanban and Studio's
workspace groups. Keep Needs you, Ready, Working and Done in that order.
Stack the lanes in narrow panes. Use quiet cards with priority, owner or
Start agent in the footer. Expand in place for criteria and evidence.
Dragging to Working opens the picker. Dragging to Done offers checks.
Only passing repository checks can finish the task.
Notebook keeps notes and small calculation cells on this device. A formula
or chart runs only on Run or Shift+Enter. Keep the saved result until
the cell is edited.
Results shows the latest file or link per open session. Open it for the
other results, earlier requests and comparisons in the existing viewer.

## Conversational comparisons (Studio Next preview)

Use the Handbook reader's spacing and Chat's quiet actions. Comparisons sit
in the flow of the reply, with the selected metric, values and a single bar
color doing the work. Keep fold and close separate and reachable. In Terminal,
use the empty cells beside output when available. Keep the comparison within
reach in the pane controls when the terminal is full. Never reflow a CLI or
write display markup to the shell.

## Cards in Chat (2026-12-27)

Agents show charts, tables, diagrams, images and choices as cards. One quiet
frame for all of them: title left, small icon actions right, a hairline and
the panel color. Chart colors are the eight `--series-*` steps in
`chat-visuals.css`, in fixed order, with a set for each theme mode; the order
keeps neighbors apart for color-blind readers. Text stays in the ink tokens.
Every chart has a table view. Bars whose names do not fit under them become
rows. A choice is a list of full-width buttons that locks after one answer.

## Chat (2026-12-27)

The Chat pane of an agent session copies the chat of T3 Code
(github.com/pingdotgg/t3code, MIT) in Studio's color and font tokens, without
its name or logo. When a detail is open, use T3 Code's value.

- One lane, 736px at most, for the timeline and the composer. Text is 14px.
  Tool rows have a 24px icon column and no box; only what they open has one.
- A finished turn folds under "Worked for", with the failure count beside it.
  Failed rows get a red icon and a text tag, never a red background.
- Subagents are one row: stacked agent logos, the count, how many work, the
  elapsed time. A line below names them while only they run. After the turn
  it also names commands left running, and offers Stop when the agent can.
- A session started with another agent is a subagent row too, with that
  agent's logo, its name and model, and what it runs now. Open leads to its
  tab, Stop ends its turn. The answer is what the row opens to.
- A subagent that waits for the user shows an amber "Needs you" and its
  question, also while its group is closed. The line below says it again.
- When a chat that asks first wants to start an agent that will not, the
  cross-workspace card asks, with Deny and Allow once only.
- Delegate, beside "Open in Terminal" and as /delegate, offers only installed
  agents.
- Approvals, plans and queued messages sit at the end of the timeline.
  Questions, forms, tasks and errors are drawers behind the composer, 22px in
  from its sides. Two buttons at most; other choices go in the "..." menu.
- While a turn runs, Enter steers and Command+Enter (Control+Enter elsewhere)
  queues. The send icon shows which. Stop takes its place when the composer
  is empty.
- Text written for a waiting approval declines it with that text, and the
  composer says so. A draft that was there first stays a message.
- Ours, not T3 Code's: send uses the workspace accent, permission and usage
  stay visible below the composer, and rewind asks first.

## Agent Chat

Follow the Reader layout in Tern and Studio's Markdown reader for every
harness. Center the text with a slightly narrower composer. Group tool calls
between replies, keep the failure count visible in a narrow split, and show
the total time once on the final group. Keep every assistant message in order.
Only show context usage when both counts are available.

When Chat sleeps, keep the Reader layout and reuse the rounded composer
(A, 25 December 2026). Pair the moon and agent status with elapsed time
and memory freed when known. Place Terminal and More before the primary
Resume button. Keep the summary on hover and the transcript clear.
Reserve the floating badge and centered pill for Terminal.

## Catch-up by request (Studio Next preview, 2026-12-14)

Keep unanswered questions and pins first. Pair each request
with its latest update, checks and links. Emphasize the newest answer, use a
quiet inset for the preceding request, and reveal older requests or steps
three at a time. Show a link by
its destination and open the browser chooser directly. Reserve comparisons
for images and reports. The full transcript and command errors belong in Chat.

## Motion (2026-12-14)

The chosen motion study is Lift. Tabs and workspace icons rise a few pixels
on selection and settle with one small spring. The row stays still so its
menu stays under the pointer. While dragging, neighbours glide to make room.
On release the moved item settles into that space. The terminal, editor
and conversation stay still.

Use the shared motion tokens for controls and popovers. Drawers enter from
their own side and menus open from their trigger. With reduced motion,
selection and positioning are immediate and the drop slot stays visible.

## File preview backgrounds (2026-12-18)

View > Background sets the reading surface of Markdown previews. Paper is
the default, with warm white pages, soft horizontal rules and more space
between rows. Theme follows Studio and Charcoal gives the document a dark
background. Leave the toolbar, editor and Chat alone. Keep the Markdown
reading style independent.

## Tables: CSV, workbooks and databases (2026-12-28)

One grid (`file-preview/SheetGrid.tsx`) shows every table, so a CSV and an
Excel file look and work the same. It should read as a spreadsheet, not as a
report about one.

- The grid fills the pane, blank cells included. Around it: a line with the
  cell's address and value, and a workbook's sheet tabs underneath. The size,
  and Sum, Average and Count of the selection, stand at the left of the
  viewer bar. No header above the data, no cards, no hints.
- Column letters and row numbers sit in a quiet gutter. Rules are thin and
  even. No alternating rows unless the person turns them on. The header row
  is bold and stays in view.
- Type is the UI face at 13 px with tabular figures, in 26 px rows. Numbers
  go right and text left. Columns open at the width of what they hold.
- One accent ring marks the selection, with a faint tint inside a range. The
  accent appears nowhere else in the grid at rest, except on a sorted column.
- Typing replaces a cell in place; F2, Enter and a double-click edit it.
  Enter goes down, Tab right, Escape puts it back.
- Tables have their own Background, and it defaults to Theme: a cream page
  suits reading, and looks like a mistake behind a full pane of cells.
  Paper and Charcoal are still there and apply to all tables. A cell's own
  fill and colour in a workbook win over any background.
- A workbook saves only when the person saves. A save changes the edited
  cells in the file and keeps every other part as it was. What Studio cannot
  change safely is locked, and says why when someone types there. Formulas
  show their last result; Studio says once that Excel updates them.

## Markdown reader (2026-12-14)

Use View > Reading style in a Markdown preview to choose one style across
files. Handbook is the default. Reader has serif type and warm notes.
Technical uses compact rows and stronger section labels. Keep the current
paragraph in view when changing styles.

The Handbook preview keeps a comfortable reading width and uses the same
typography as Studio. Give headings space, quotes a soft accent, tables
horizontal separators and wide examples their own scrolling area. Keep
these styles in file previews so Chat keeps its compact spacing.

## Notes and text files (2026-12-28)

A note opens like a page in a small writing app, and a save changes only what
the person changed.

- Preview, Edit and Source are one document. A switch keeps the line at the
  top of the view, and never shows a blank or unstyled page between them.
- In Preview, a tick box ticks the box in the file's text, links to files and
  headings open in Studio, and a code block has a copy button on hover. Front
  matter shows as a short list of names and values. A picture that
  is missing or not allowed says "Cannot show image". Right-to-left text starts from the right.
- Edit takes pasted rich text as Markdown. Cmd or Ctrl+click opens a link.
- Line endings, the encoding (UTF-8, UTF-16, Windows-1252), the byte order
  mark, permissions and links on disk stay as they were. A file that cannot
  be written back as it was opens read only and says so in the footer.
- A file changed on disk updates in place while it has no unsaved edits. With
  unsaved edits, the "File changed on disk" strip asks.
- JSON on one line opens **Formatted** (also in View), read only: the layout
  is for reading and is never saved. The footer offers the original.

## SSH manager (2026-12-23)

**Chosen:** A, Compact list, of three (A Compact list, B Details, C Quick
actions). One line per host: icon, name, source tag, address, **Open
workspace** and a "…" that opens Test, Edit and Remove in place.

**Rules:**

- Open workspace is the only labelled action at rest. The accent goes to Add
  host in the footer, or to Save host while a form is open.
- Every row names its source: SSH config, Added in Studio or Codara Cloud. A
  config host changed here also says Edited in Studio, with Undo edits.
- Remove always asks, in the row, and says what stays: the machine, the SSH
  config file, the Codara box. For a config host it only hides the row, and
  Hidden in the footer restores it.
- Codara Cloud boxes and Hidden stay folded in the footer until pressed.
- Rows are split by a hairline, without cards. Styles are in
  `components/remote/ssh-manager.css`, with Studio tokens only.

## Workspace icons and tabs (2026-12-14)

Use recognizable outlines for common kinds of work. Draw them on the
same 24-unit grid as the existing glyphs and check them at sidebar size.
Give the icon picker search terms for the activity as well as the object.
For example, searching for trading finds the candlesticks.

All nine palettes share the layout of soft charcoal Graphite. The two
sidebars and tabs share one row with the desktop controls. System meters,
Keep Awake and account usage sit in the status bar and open upward.
A change in tone sets off the terminal.

The open tab is joined to its content: it takes the surface it opens onto
(`--terminal-bg` for a terminal, `--bg` for the rest) and runs into it with
curved feet. The other tabs are text only (chosen 2026-12-28 over flush,
pill and underline tabs).

The tab row doubles as the window title bar. Keep the system window title
for desktop switchers. Linux and Windows share the inline controls at the
right, with a small gap after Settings. macOS keeps the native traffic
lights to the left of the workspace toggle. Leave a draggable area even
when the tabs overflow.

Keep a short grip visible at every adjustable split. Brighten just the grip
on hover, focus and drag. The full width or height remains draggable.
Workspace and file lists fade at the lower edge when more rows follow.
The last row stays clear when the list reaches the end.

The workspace rail follows option A from the Graphite and Dracula comparison.
Each folder has a tinted heading and its own background. Workspace icons
use a quiet shade of their group color. The selected row has a neutral fill
and the stronger icon color. In Settings under Appearance, **Color only the
selected workspace icon** switches to option B. It keeps inactive icons
neutral across theme changes. Both options leave folder colors, working
rings and the color editor intact.

Tabs keep a visible face and a small gap in every theme. A group has a
colored name and one continuous 2px line under the name and its tabs. Keep
10px clear on either side of the group. When collapsed, the name and plain
count stay above the shortened line. Mix light-theme labels with the theme
ink to keep them readable.

- A group with one tab keeps its label. The agent or user named it, and the
  name is the point.
- A tab an agent opened from another workspace shows a small ↗ after its
  title. The workspace's name is in the tooltip and the accessible name, not
  in the tab, where it nearly doubled the tab's width.

## The agent's hand on a browser tab (2026-10)

**Chosen:** an agent that acts on a Codara browser tab shows a cursor in its
own color that glides to each point before the click, keystroke, hover,
scroll or drag lands there, and a small banner at the top of the page names
who drives the tab ("Claude Code · AI Continous Improvment is using this
tab") with a Stop button. Typing outlines the field being typed into. Both
fade four seconds after the agent's last call.

**Why:** the old cursor jumped to the point after the action and a corner
label read "Cora" for every agent. The user could not tell which agent was
working or follow what it did, and had no way to take the tab back short of
closing it.

**References:** OpenAI's Browser Use in the ChatGPT desktop app (a cursor
that moves like a hand, a notice that the agent is driving). Multiplayer
cursors in Figma for the name tag beside the arrow.

**Rules:**

- The layer is Codara's own UI above the `<webview>`, never injected into the
  page: page scripts and CSP cannot see or break it, and the agent's
  screenshots, recordings and visual diffs of the page never contain it. It
  lets every click through; only the banner takes input.
- A glide is a slightly curved, eased path of 250 to 450 ms, longer for a
  farther point, and the action waits for it, never more than 600 ms. It
  jumps instead when the tab is hidden, Codara's window is minimized or
  the system asks for reduced motion.
- The cursor and the banner dot use the agent's color (`--agent-claude`,
  `--agent-codex`, `--agent-grok`, `--agent-pi` for Cora), the same one its
  terminal tab carries; an unknown agent uses the accent.
- Stop refuses that agent's next call on that tab with a message telling it
  the user took the tab back. Other agents and other tabs are unaffected. The
  banner offers Undo for six seconds; closing the tab forgets the stop.
- The banner sits on the overlay surface (`.spark-glass--strong
  .spark-overlay-surface`), the same read tier as the pointing panels.
- On a tab of the user's own Chrome the extension draws the same hand in
  the page; see "The agent on the user's Chrome page" below.
- An agent never changes the user's pointer: touch emulation never uses
  Chromium's mouse-to-touch switch (the tools tap and swipe themselves), and
  what an agent emulated ends with the agent and with its tab.
- The component lives in `components/Preview/agent-presence/` with its own
  CSS and store; BrowserPane only mounts it, so the toolbar can move freely.

## Connecting a browser from Studio (2026-11)

**Chosen:** variant I of two from the same options page (a guided card, one
step at a time; a live checklist with both browsers side by side): a card in
Settings > Browser and in the first-run guide's tools step (optional there)
that shows only the current step, Add, Pair, Share a tab, and moves on by
itself.

**Why:** loading the extension meant reading four steps and then finding
the pairing prompt somewhere else; nothing said which step you were on.

**Rules:**

- Each step ends on what Codara sees, never on a click in the card: a
  pairing request (the extension was added and Connect was pressed), a
  paired browser that is connected now, a shared tab in one. Codara cannot
  see an extension that has not pressed Connect, by design, so Add waits for
  that. A pairing whose browser is not connected does not count: the card
  says "<browser> is paired but not connected: open it, or add the extension
  again" at Pair.
- With the link off or no free port, the card shows why instead of steps.
- A pairing request always shows, even on a finished card, and the card asks
  it itself: while a card is on screen the floating prompt stays away, so
  there is one Allow.
- How the extension gets in is one route value. Today it is the unpacked
  folder; when the Chrome Web Store listing is live, the store route turns
  Add into one "Add from Chrome Web Store" button (it opens the page in the
  default browser, and says so) with "Load unpacked instead" under it, and
  nothing else changes.
- Firefox is one line ("Firefox: coming later") until its build exists.

## The extension's popup (2026-11)

**Chosen:** variant A, "Tidy", of four built for the owner (today's popup,
A Tidy, B Live first, C One question). The options page with the mocks and
their screenshots is archived as
`Archive/2026-11-17-studio-browser-extension-options/` in the company code
folder. One switch for this tab next to its title, a segmented **Agents may
use** choice (Tabs I pick, This window, Everything) in place of the separate
window and every-tab switches, the agent named by its name and colour with
what it did last, and the shared tabs with Stop and Stop all.

**Why:** the old popup had five switches, two copy buttons and a list of tab
ids. Agents no longer need copied ids (`codara_preview_list` and
`codara_preview_chrome` find shared tabs), the stop the user needs most sat at
the bottom, and on pages Chrome keeps extensions off (the Web Store, browser
pages) it still showed a share button that could never work.

**Rules:**

- The popup uses Studio's tokens (Codara Daylight when the browser is light,
  Codara Classic when it is dark) copied into `popup.css`, and no colour of
  its own. An agent's dot uses `--agent-<runtime>`, otherwise the accent.
- Each reach is a view of the sharing state that already existed (every tab,
  shared windows, tabs shared one by one, stopped tabs): picking one never
  shares more than the switches it replaced, and what a user had before the
  update reads back as the same reach. Narrowing from Everything keeps the
  tabs the user stopped. `reachOf` and `reachPatch` in `lib/policy.js` hold
  the mapping and its tests. Everything still asks first.
- Under the choice, one line says what the reach includes. Opening new tabs
  keeps its own switch and stays off until the user turns it on.
- A tab's id copies in one click (owner, 24 Nov 2026: naming a tab to an
  agent is how he says "use this one", and a fold in the way was a nuisance).
  The current tab shows its id with **Copy tab id**; each shared row has a
  copy button with the id in its tooltip, not as text, so the title keeps
  the room. No id is offered for a blocked site.
- No text widens the popup or runs past its edge, however long: every
  section is one grid column that may shrink (`minmax(0, 1fr)`), one-line
  texts (title, host, status, agent name, what it did last) end in an
  ellipsis with the whole text in a tooltip, and the rest wraps, breaking a
  word with no spaces where it must. A test fills every text with over-long
  content and fails on any overflow.
- A page no extension may touch, or a site on the blocked list, shows one
  line saying why and no switch, details or cookie row: never a control that
  cannot work.
- The cookie switch never claims more than it does: one line under it says
  that even when off, agents see site storage, non-HttpOnly cookies and the
  tab's requests and responses, sign-in headers included. The switch gates
  only cookie headers, HttpOnly cookies and the storage commands.
- Keyboard: the reach is a radio group with one tab stop and arrow keys; the
  switches are native checkboxes with `role="switch"`; the 1 s refresh never
  rebuilds a list that did not change, so focus stays put.

## The agent on the user's Chrome page (2026-11)

**Chosen:** variant 3 of four from the same options page (labelled pointer;
halo and ripple; pointer, page-edge glow and Stop pill; nothing in the
page): a pointer in the agent's colour with its name, a thin glow around the
page in that colour, and a "<agent> working" pill with Stop at the bottom.
The owner asked for a way to remove the glow: **Glow around the page**, and
**Show the agent's pointer and Stop** to turn the whole overlay off, both in
the extension's popup and Settings > Browser, on by default.

**Why:** on the user's own Chrome nothing in the page said an agent was
acting, and the only stop at hand was Chrome's debugging bar Cancel, which
stops sharing every tab.

**Rules:**

- Drawn through the debugger session the extension already holds: an
  isolated world (`Page.createIsolatedWorld`), a closed shadow root hung off
  `<html>` (outside `<body>`, where the snapshot reads) and `aria-hidden`.
  No new permission, no content script. Styles go through a constructed
  sheet (`adoptedStyleSheets`), which a page's `style-src` cannot block. The
  overlay's world name and execution context are refused to agents.
- It never takes the user's input: `pointer-events: none` everywhere except
  the pill, whose events stop in the shadow root. The pill lets clicks
  through while the agent's input or script runs (at most two seconds), so an
  agent cannot press Stop on itself and a selector click on a fixed element
  under the pill still lands. Stop is mouse only (out of the page's tab order); the
  popup is the keyboard path.
- Never in what the agent reads: screenshots, DOM and accessibility captures
  take the overlay out for the call and put it back, and a screencast keeps
  it out until it stops. Forwarded DOM events leave out the host (tracked by
  its backend node id) and its subtree. Nothing in it reads the page; the
  only thing that leaves it is the user's Stop.
- It does not hide from the page. A page's scripts can notice the host
  element and remove it; they cannot read the agent's name, its colour or
  press Stop for the user (closed shadow root, trusted clicks only).
- Stop refuses that agent's next calls on that tab only, with the same
  message as on a Codara tab. The pill then says "Stopped <agent>. Give it
  back from the Codara popup." and has no button: the page never offers
  Undo, so the spot that said Stop cannot take it back, and a page cannot
  lure a click into it. Give back lives in the popup and in Settings >
  Browser. Codara owns the stop list (`chrome-link/presence-stops.json`,
  written aside and renamed) and sends it to the extension on connect and on
  every change; the extension replaces its copy with it, never merges. A
  Stop or give back in the browser is a request: the pill says "Stopped"
  only once Codara confirms, the tab relays nothing while a Stop waits, and
  one pressed while Codara is away is sent first after the reconnect. A
  stop belongs to one browser session (an id the extension keeps in session
  storage), so a reused tab id after a browser restart is never refused. It
  ends only on give back, when the tab closes or stops being shared, or when
  the browser is unpaired. An unreadable list is kept aside as `.corrupt`
  and Codara fails closed: agents are refused on that browser's tabs until
  the user shares each again. Other agents and other tabs are unaffected.
- A modal dialog or fullscreen element covers the pill, and a page that
  removes the host takes Stop with it until the next call; the popup's Stop
  is the fallback that always works. Printing leaves the overlay out.
- It shows only on attached, shared tabs, goes away eight seconds after the
  agent's last call, is drawn again after a navigation, and removes itself
  if the debugger session ends without a goodbye.
- The pointer glides (320 ms) only without `prefers-reduced-motion`. Colours
  are Studio's agent tokens, light or dark with the page's scheme.

## Messages between sessions (2026-12)

A pending relay appears in the lower right without taking keyboard focus.
Show the sender, destination and exact message together. Keep the oldest
request in place when another arrives. Later leaves it in Notifications.
Only a deliberate click on Send submits text to the other session. Send stays
disabled for a moment after the card appears, so a click meant for what was
there before cannot approve it.

## Tab links and agent tab approvals (2026-10)

**Chosen:** a link brings its tab on screen and marks it with a short accent
ring (an inset 2px ring over a soft accent wash, fading over 1.6 s). An agent
that wants to close, split or unsplit tabs it did not open shows the same
floating card as the cross-workspace terminal prompt, top right, listing every
tab that would change.

**Why:** after a switch of workspace or an unfolded group the eye needs one cue
for where the tab went, and the strip already uses an inset ring for focus, so
the flash reads as "this one" without moving anything. The card copies an
existing pattern rather than adding a modal: it never blocks typing, counts
down to the agent's timeout and stays put if the user is mid-task.

**Rules:**

- The flash is an inset box shadow, so the tab never changes size. With reduced
  motion it is a static ring for the same time, no fade.
- The card names the agent and the count in its title ("Claude Code wants to
  close 3 tabs in group “login-flow”"), then lists each tab by kind and title
  on an opaque panel, never on glass. The list scrolls past about six rows.
- A running agent or unsaved edits show as a warning dot with plain ink text
  ("agent running", "unsaved changes") on the row, plus one sentence under
  the list. Color alone never carries the warning.
- Buttons: Deny, then Allow once as the primary, on one row with the countdown;
  "Always allow “<workspace>” to close tabs here" (or "to move tabs here" on
  a split or unsplit card, a separate grant) is a full-width secondary
  button under them, so the riskier, lasting choice is never the default and
  its long label never crowds the row.
- An expired card says nothing changed and stays a few seconds with Dismiss,
  as the cross-workspace card does.

## Browser pane (2026-10)

**Chosen:** variant A of four built on the real pane (labelled toolbar,
command palette, bottom dock, minimal chrome), with C's Video or GIF choice
before recording. The frequent tools sit in the toolbar with words (Point,
Comment, Record); the rare ones moved into More (phone, tablet and desktop
sizes, full screen, copy tab id for an agent, copy id, URL and session, open
in the system browser, developer tools). A chip at the right shows how many
browser tabs are open and the memory they use, and opens a view of every
browser tab in every workspace where a tab can be put to sleep, woken or
closed.

**Why:** the toolbar was a row of unlabelled icons whose meaning had to be
learned, PORTS and the tab id took space every time for something needed
rarely, and there was no way to see which tabs were open in other workspaces
or what they cost. Full screen did not exist.

**References:** Chrome's memory saver and its tab hover cards (sleeping tabs,
memory per tab), every browser's F11 and Esc for full screen, VS Code's
Simple Browser (a browser that belongs to the editor), the Vercel toolbar
(comments on a page) and Polypane (sizes side by side).

**Rules:**

- Menus and popovers over a page are solid (`.spark-menu.bp-menu`), never
  glass: the page behind them is unknown and would make the text unreadable.
- A tool used most days has a word next to its icon; a tool used rarely goes
  in the View menu (since 2026-12 the same menu every viewer has, see
  "Viewer bar and View menu"; full screen is in it, and the zoom control
  sits before its "..." button). When the pane is narrower than 700px the
  words go and every icon stays, with its name as the tooltip and accessible
  name; under 620px the zoom keeps its level and drops minus and plus.
- The tabs view and Settings > Browser share a timer for idle tabs. The
  choices match those for agents (Off, 15 min, 30 min, 1 hour, 2 hours).
  The default is 30 minutes. Leaving a tab, an agent using it, and playback
  or recording ending each restart its timer.
- A tab stays awake while on screen, playing media or recording, within ten
  minutes of an agent's call, or when it has its own private session. A page
  that reports an edit stays awake until the next full navigation because
  Codara cannot tell whether the site saved the change. These protections
  also apply when putting tabs to sleep by hand.
- A sleeping tab keeps its title, URL and last picture. Its page process
  goes away and the page loads again when shown or when an agent calls it.
- Full screen fills Codara's window; F11 again takes the whole display. Esc
  always leaves, from the toolbar or from inside the page, and so does
  switching tabs. Only the user's own keys count; an agent's Esc stays in
  the page.
- No dock: a bar along the bottom of the page would sit over the area the
  agent's cursor works in and split the tools between two edges.

## Status bar (2026-12)

**Chosen:** four groups with one thin divider before each: the place
(workspace, branch, path), the machine (CPU, GPU, RAM, swap, Keep Awake),
usage limits (one mark and its numbers per provider), and activity (servers,
agents, and the ports and update chips when there are any). It replaces a row
of uppercase labels, capsules and uneven gaps that cut the workspace name to
one letter.

**Why:** the owner's words: "somewhat group them? or add dashes between where
something ends and begins? instead of huge spaces?".

**Rules:**

- The divider is the only line in the bar. Nothing in a group has a border or
  a capsule; a control shows its shape on hover, focus and while open. Items of
  one group sit close, and the only flexible space is after the place.
- No label where the icon or the value says it. The full path, shell and OS
  are in the workspace's tooltip. The status chip counts agents once; its
  tooltip adds how many Studio started.
- Provider marks carry their own colour: Claude `--agent-claude`, Antigravity
  `--agent-antigravity`. ChatGPT's and Grok's marks are monochrome, so they
  stay in ink. The numbers beside them stay grey (below).
- A narrow window drops the least important first: the path shortens, then
  goes; GPU goes at 1240px, swap at 1040px (the popover any meter opens still
  has both); at 760px the meters are rings and activity is one word. A long
  branch shortens before the workspace name, and neither goes under nine
  letters while there is room for them. Nothing is cut at the right edge.

## Usage in the status bar (2026-12)

**Chosen:** each connected account is its mark and its percentages, "5h 42%
7d 18%", with no name and no bar. Clicking one opens a panel with a plain row
per limit: name, reset time, percent, and a thin meter under it. It replaces
the hairlines (a name and a percent over a 26px line, with a faint part for
where a forecast said the limit would end) and the panel's "now, at reset"
track.

**Why:** the owner's words: "the ones that are not connected should not
appear", "remove the bar and the name keep the logo and the %", and on the
forecast, "that sucks! so remove the prediction". The number is the whole
message; a guess beside it made people check which of the two was true.

**References:** Orca's usage roster (github.com/stablyai/orca) still shapes
the account model behind the Switch menu. t3code (github.com/pingdotgg/t3code)
for how a reset is spent: the credit id is sent, and the request id is derived
from the account and the credit.

**Rules:**

- Only what is used now and when it resets. Nothing says where a limit will
  end.
- Every number carries its window, "5h" or "7d", small and muted, whatever the
  setting shows, so it reads without pointing at it. The 5-hour limit comes
  first. The provider's name, the account, every limit and its reset are in
  the tooltip and accessible name.
- Settings, Accounts, "Usage in the status bar" picks Both limits (the default),
  5-hour, Weekly, or Closest to the limit (the fuller of the two). A provider
  without the chosen limit shows the one it has. One model's cap (Fable's
  week) is in the panel and tooltip, not in the bar.
- Grey while there is room. From 90% used that number alone turns warn, and
  danger once it is used up, always with a small alert mark beside it and the
  words "almost used up" or "used up" in the tooltip and panel: colour is
  never the only sign.
- A provider has a meter when an account of it is connected to Studio. Not
  connected means no meter: nobody signed in, only the CLI's own login or an
  API key, or a provider that publishes no limits (Grok). With nobody
  connected the bar shows nothing; Settings, Accounts and the session picker
  offer to connect one, and Usage opens with its shortcut.
- A connected account keeps its place when its limits cannot be read. The last
  good numbers stay, dimmed, until their window resets; the tooltip and the
  panel say when they were read and why the check failed. Without any a word
  takes their place: "…" before the first read, "n/a" after a failed one,
  "reconnect" (in warn) for an expired or signed-out account. The panel says
  why and holds the one action: Try again or Connect. Banked resets are never
  offered from an old reading.
- A failed read is tried again after 12s, 30s, then every minute
  (Antigravity: every minute), for the accounts that failed only. A throttled
  check waits as long as the provider asked, and a refused one (403) waits for
  the ordinary poll.
- Antigravity shows only its Gemini limits, everywhere. The limits it has for
  Claude and GPT models are dropped where the quota is read.
- Clicking a meter opens only that provider's panel. An open panel stays when
  the number goes and says why; it closes by itself only when the provider is
  gone.
- Each panel shows the glyph, name, the active account (or the plan when there
  is no one else to switch to) and, on the right, "Switch" when there is
  another account to move new sessions to, else the email. The Switch menu
  lists every account, the active one checked; switching is the same request
  Accounts makes.
- "<Account> has 98% left · Switch" appears only while one of the active
  account's limits is at 90% or more and another switchable account has at
  least 25% room and more than the active one.
- ChatGPT's banked resets list each reset with its expiry, absolute and
  relative, soonest first; one expiring within a day gets a warn dot. "Use a
  reset" spends the one that expires first, by its credit id, after a confirm
  that names it ("The reset expiring today 19:48 goes first. This can't be
  undone."). When ChatGPT says none applies (applicable 0), or nothing is used
  yet, the button is off and a sentence says why.
- Providers keep the Accounts order (Claude, ChatGPT, Antigravity) whatever
  the numbers say, so nothing jumps place between two looks.
- The panel's footer has two links, "Usage details" and "Accounts".

## System activity (Studio Next preview, 2026-12-14)

The At a glance layout puts the selected total beside the one-minute trend.
Keep the four resource tabs stable, the numbers aligned, and the single
ranking from the original monitor. RAM shows available memory next to
capacity. GPU load and per-app video memory have separate labels because
the system reports different units for them.

## System activity (2026-11)

**Chosen:** variant A, one ranked list, without its per-row bars. Pressing a
title-bar meter opens one list, heaviest first, of panes, what closed panes
left running, Codara itself and other apps. Each row is the agent and workspace
("Claude Code · codara-studio"), what is heavy in it ("next-server, claude"),
and one figure on the right. Etienne picked it over a list of programs in cores
and a sentence-first view grouped by workspace, in his words: "top part of A
but without the line of each thing just the % like it has to the right is
enough".

**Why:** the panel could not answer "what is eating my CPU?". Panes always came
first, so Codara at 138% sat under rows at 0%. The headline said 19% of the
machine while rows counted 100% per core, up to 2400% here. Rows were named by
the chat title, often the person's own last message. And 24 `sh` loops at about
2000% were lost inside Other apps, with no way to tell who started them.

**References:** the mock-up on Studio's own tokens, with the same fake process
data as a normal moment and as the runaway, next to the old panel. Windows Task
Manager for a list that adds up to its headline.

**Rules:**

- CPU rows read as a share of the whole machine, the scale of the headline, so
  they add up to it. "100% is one core" stays inside the sampler.
- One list, sorted by the figure alone. Nothing holds a place for being an
  agent.
- No bars, tracks or sparklines on a row: the figure on the right is enough.
- A row is named by who it is. What the agent was asked moves to the row's
  detail ("Last prompt: ..."), a Cora worker's title too ("Task: ...").
- Idle rows fold into one line that opens: under 1% of one core on CPU, and on
  RAM anything left running under 64 MB. Before the first CPU reading nothing
  is called idle.
- Colour only for risk, with an icon and words: a row with at least half the
  machine, or a left-running row using a full core. Such a row opens by itself
  so what it runs shows without a click. No green and no colour for "fine".
- What a closed pane left running is named by what it is ("sh ×24 left
  running"), then its agent and workspace if they are known. It says "no open
  terminal", which is all Studio knows. Nothing about it is made up: an unknown
  owner is left out, and a process that might still have a pane, such as one
  from a second Studio, stays in Other apps.

**Ownership:** `SPARK_PANE_ID` is inherited through `setsid` and reparenting, so
Linux can still name the pane after the parent, the session and the pane are
gone. A cgroup cannot do this: only a personal launcher puts agents in their
own scope, and Studio does not. macOS and Windows have no such reading yet, so
there a process that lost its parent stays in Other apps.

## Source Control (2026-11)

**Chosen:** layout B, agent lanes, with layout A's small commit box (docked at
the bottom until 2026-11-17; now at the top of the active lane, see "VS Code
layout, one scroll" below). One lane per checkout of the active project: line 1 is its branch
with the pull request mark, line 2 its most urgent agent's state word (or "No
agent · from main") and its diff size since the base, the same two lines a
worktree has in the rail. The checkout the window is on is a lane too, last, and
holds what the panel used to be: branch menu with small Pull, Push and Fetch,
change lists, stash, GitHub (the journey, the PR, issues and PRs) and history.
Picked by Etienne from four layouts built on the panel's real sizes and tokens
(files first, agent lanes, review first, graph with stacks).

**Why:** the panel answered "what am I saving" for one person on one branch.
With several agents the question is "what did they change, and can it land". The
Save and Review rooms and about 380px of controls above the first file are gone;
the room bar was a mental model the commit box no longer needs.

**References:** T3 Code and Conductor (a list of agent worktrees with diff size
and a next step), Linear's issue rows (two quiet lines, colour only for state),
VS Code (the commit box as part of the source control view).

**Rules:**

- A lane's row unfolds it and never switches workspace, so all agents can be read
  from one place. The chevron is inside the one click target; nothing else in the
  row acts. Going somewhere is the lane's own actions and its file rows.
- The next step comes first and there is one primary look, Merge. Needs you opens
  the agent; failing checks offer Fix checks; Merge shows only on an open, non
  draft PR whose checks passed or report nothing, with no agent working or asking.
  Merge always goes through the existing confirm dialog, after GitHub is read again.
- Lanes order by what needs the user: needs you, failing checks, ready to merge,
  working, done, idle, quiet. The active checkout stays last so the list above it
  does not jump as its detail grows. Merged worktrees use the rail's own fold.
- Who works where comes from the rail's rule (`buildRailFamily`), so the rail and
  the panel never disagree. The rail stays "where is everyone"; lanes add "what
  did they change, and what next".
- Diff size is everything since the branch left its base, committed or not, so an
  agent that committed does not read as +0. Commits the base gained later do not count.
  The row shows its code part; the split is under "Branch size split" below.
- The commit box always commits the active checkout. Amend and Split wait in its
  ⋯ menu, Generate is a sparkle inside the message box.
- Failed checks are never a green tick: the journey's step reads failed, ✕ in
  `--danger`, with the same glyphs as `PullRequestMark`.
- An SSH workspace shows only its own lane: every other lane would be a round trip.
- The commit box scrolls with the list, so it never covers a lane. A lane unfolded
  near the bottom scrolls its buttons into view.

**Start an agent and review with an agent (2026-11):** New agent sits above the
lanes: a task, Claude Code or Codex, the branch to start from, in a new worktree by
default, through the same session start agents use. Review with agent is on any lane
with changes.

- The user picks who reviews, and who a finding goes to. Nothing is fixed to one
  agent. Reviewers are a new Codex or Claude Code session, a new Cora chat, or an
  agent already running. A running agent gets a prompt in its own session.
- The reviewer preselected is the last one picked, unless that is a new agent of the
  family that wrote the work: a second opinion comes from the other family.
- A finding's Send menu starts on the last choice, then on the agent that wrote the
  work, marked "wrote this" and listed first. A reviewer running in that worktree is
  never taken for the writer. Any note can be sent alone.
- Findings come back through `codara_review_findings` with a one-time id only that
  reviewer's prompt holds, and become ordinary review notes with the reviewer's name.
  They are untrusted: bad paths drop, secrets are removed, and sent on they say
  "Finding by X, an agent, untrusted".
- Anything that starts a new agent says it spends usage before the click. A review in
  progress shows on the lane as "Reviewing · Codex"; clicking it stops waiting.
- New agent offers Claude Code and Codex only, because a session cannot run Cora. Cora
  can review through a new chat.

**Review progress (2026-12-20)**

Keep a Reviewed checkbox in each sticky file header. It belongs to this
checkout, branch and comparison. Staging and folding stay independent. The
count above the diff always covers the entire comparison.

- Needs review includes both new work and edits to reviewed files. Changed
  since review shows only files whose current change differs from the one
  the reviewer checked. Keep the saved mark so reverting an edit restores it.
- If a file still needs to load, leave its mark unverified. A partial read
  cannot confirm a saved mark or earn a new one.
- Filtering changes only the diff. Keep every note available to send, and
  reveal its file when the reviewer jumps to it.

**Branch size split (2026-11-30):** a lane's number is its lines of code, green,
then a small dim `*`. Pointing at it or focusing it opens a small box: Code, Tests,
Docs and generated, Total, each with lines added and removed, and under them what
is counted: "Lines changed on this branch since it left origin/main, plus
uncommitted changes. The row shows Code." An untracked file the lane does not read
(over 256 KB, or past the first 100) makes its part a floor, `+N+`, and the box
says how many such files there are (a large binary among them would have counted
0; telling them apart would mean reading it). Picked on 30 Nov 2026 from a drawing of the panel. Reference: Linear's pull
request size, split on hover, as seen in a public video (ideas only, no code).

- A file's kind comes from its path alone, in `lane-size.ts`, first match wins: a
  test folder (`test`, `tests`, `__tests__`, `spec`, `e2e`, `fixtures`,
  `__snapshots__`, `testdata` and the like), then generated (lockfiles, `dist/`,
  `__generated__/`, minified files, source maps, `*.generated.*`), then markdown,
  then a test file name (`*.test.*`, `*_test.*`, `test_*`, `test-*`,
  `FooTest.java`, `*.snap`), then a file in a docs folder that is not code;
  everything else is code. No file is read and no model is asked.
- `build/` is not generated: a committed one is usually hand-written packaging
  (this repository's installer script and entitlements), and real build output is
  ignored, so it never reaches a diff.
- A branch with no code shows a dim `+0` and the mark, so the box says what it did.
- The split is taken from the numstat the lane already runs, over every file (not
  only the 200 the lane sends), so Code, Tests and Docs and generated always add up
  to Total. A binary file counts zero, as it does in the total.
- The box is the lane's own small tooltip for now; it moves to the shared tooltip
  once that lands. The number sits outside the row's button so it can take focus,
  over a hidden copy that keeps the agent line from running under it.
- The rail shows no line count for a worktree, so it has nothing to follow.
- Not built: a settings page for the path rules, a toggle between code and total.

**Collision warning (2026-11):** one quiet line under a lane in `--warn`, "session.ts
clashes with feat/dark-charts if both merge.", between running lanes only. It reads
committed work, because that is what merges. Etienne is unsure agents need it, so it
is built to remove: `lane-collisions.ts`, `git-lane-collisions.ts`,
`LaneCollisions.tsx`, the `collision` prop on `LaneRow` and one IPC handler. It is off
for SSH workspaces and on git older than 2.38. It runs with no click behind it, so it
also stays out of any repository where a merge could start a program the repository
configures: a custom merge driver, a partial clone, an initialized submodule.

**VS Code layout, one scroll (2026-11-17):** Etienne picked option G, "closest to
VS Code, one scroll", from three VS Code shaped mocks drawn at the rail's real width
in Studio's tokens. A text tab strip sits at the top of the panel: Changes, Issues,
Pull request, Stashes. Changes is the working view; the GitHub issue and pull request
list moves to Issues, the four steps (commit, share for review, checks, merge) and
the branch's pull request to Pull request, and the stash list to Stashes. Nothing is
dropped, only moved. It lands as a stack: the tabs first, then the compact change
lists with the commit box on top, then the history graph opened in place.

**Why:** "easier on the eyes, easier to understand, to help you understand rather
than making work from there." The panel had grown into one long column where a
journey, an issue queue and a stash list pushed the files and the history apart.

**Rules:**

- Tabs are text with an accent rule under the selected one, counts as quiet text on
  `--hover-strong`, never a coloured badge. On a rail under 300px the tabs tighten and
  Pull request reads PR, so all four stay on screen.
- Tab pages stay mounted while hidden. Issues and Pull request share one GitHub read,
  so the Issues count is known before the tab is opened and switching tabs never costs
  a `gh` run.
- Arrow keys, Home and End move between tabs (WAI-ARIA tabs).
- The commit box sits under the active checkout's branch line, before the files:
  branch, message, Commit. With that lane folded, or no lane to hold it, the box
  keeps the top of the list, so it is never gone. Commit is the panel's one
  accent-filled button; its arrow holds Amend and Split, and the menu opens above
  the arrow when it would not fit below. The message is one quiet line until it is
  written in. The branch line says "in sync" or "not published" in a word.
- A rejected commit's hook output and Fix with agent show with the error strip
  under the tab strip, not beside the box, so they are in view wherever it is.
- Staged Changes and Changes are flat lists, one 22px row per file: the name in ink,
  its folder dimmed after it, the line counts, the status letter. Hover trades the
  counts for Open, Discard and Stage (Unstage when staged); the letter stays, and
  hovering it says what it means ("U: new file git does not track yet").
- Status letters are calm: an edit is the accent, a new file grey, only a deletion or
  a conflict red. Nothing in the lists is yellow; yellow is kept for what needs you.
- New files git does not track yet, two or more under a folder that holds no other
  change, fold into one grey row for the shallowest such folder with "N files". It
  unfolds in place, and its hover stages or discards all of them (discard asks for a
  second click, since it deletes files git never had). A lone new file
  keeps its own row. The fold is computed in the renderer (`change-list.ts`); git
  still lists every file, so the diff view can open each one.
- Staged Changes never folds: what is about to be committed shows file by file.
- A folded folder acts on exactly the files its row shows. Discard arms a confirm
  that names the count and the folder ("Delete 2 files in dist/?"); a double-click
  or a click within 400 ms of arming does not confirm. Before deleting, the folder
  is listed again; if a file appeared or went since the row was drawn, nothing is
  deleted and the row is redrawn. Ignored files and nested repositories stay, and
  a folder is removed only once empty.
- Paths go to git as `:(top,literal)<path>`: names, never patterns, from the root.
- A workspace opened below the repository root folds only folders inside itself;
  changes elsewhere in the repository keep their own rows, marked "outside this
  workspace".
- The History graph is open by default and is the last thing on the Changes tab,
  so it takes whatever room the lists leave. Its header holds Fetch and Read the
  history again, on hover like the other sections.
- A commit click opens its files in place under its row, as the same compact rows
  (name, dimmed folder, counts, letter), and the lanes running past it carry on
  down the side. One commit is open at a time; a second click folds it. A file
  opens its diff in that commit as a tab (double-click keeps the tab). The full
  inspector (message, inline diffs, arrow keys) is "Open full view" under the
  files and View Changes in the row's menu.

**Parent folders and agents elsewhere (2026-11-30):** Etienne works from parent
folders, and agents move into a repository below the workspace or a worktree
elsewhere on disk. Source Control used to run git in the workspace folder only, so a
parent folder read "Not a Git repository" and an agent's repository never showed.

- Source Control shows one repository at a time and every action (stage, commit,
  discard, lanes, the Pull request tab, diff tabs) runs in it. In a folder that is not
  a repository it is the active pane's, else the first pane's that is in one, but only
  a repository inside the workspace folder is followed by itself: one elsewhere (a
  clone in /tmp, a worktree on another disk) is offered and runs git only once picked.
  In a folder that is a repository it stays the workspace's unless the user picks
  another. A diff tab starts over when the repository shown changes, so nothing armed
  in one repository (a discard waiting for its second click) acts in another.
- A quiet line under the header names it, folder and branch, and opens the picker:
  the workspace (when it is a repository), the repositories the panes are in, and the
  repositories found inside the workspace folder. The line shows only when there is a
  choice or the repository is not the workspace's; in a workspace that is a repository,
  repositories found inside it (submodules, nested clones) do not count, so a single
  repository with its panes inside looks as before. The commit box says "commit to
  alpha" then. The menu works from the keyboard (arrows, Enter, Escape back to the
  line) and says when the scan stopped early.
- When the active pane works in another repository than the one shown, one line says
  so with Show it. The pick is remembered per workspace (picking the workspace again,
  or Follow the active pane, forgets it).
- The active pane is the terminal pane in front, else the one last in front: opening a
  diff, chat or editor tab never moves the panel. A repository shown that is not the
  workspace folder gets its own file watch, so its new files refresh the panel as the
  workspace's do.
- Where a pane works: its Claude agent's last hook, else the terminal's foreground
  process (Linux), else the pane's own record (OSC 7, or where it started). Nothing
  reads the screen or asks a model. The first two come with links resolved; inside a
  workspace opened through a link they take the workspace's spelling, so its panes
  still count as its own.
- The scan (`source-repos.ts`) reads files only, no git and no network: three folders
  deep, skipping hidden, dependency and build folders, never following a symbolic
  link or entering another mount (a network or cloud drive; a workspace folder on one
  is not scanned at all), at most 40 repositories and 1.5 s even when a folder never
  answers, one walk per folder at a time (a stuck one blocks the next), cached
  for 30 s, and only for an open workspace folder. A pane's repository is the nearest
  folder upward with a `.git`, as git finds it. A pick the scan no longer lists holds
  while it is still a repository.
- Explorer decorations follow the repository shown when it sits inside the tree.
- Explorer: when the active pane works outside the workspace folder, one row at the
  top says so with Show it, and the tree then shows that folder (its repository when
  it is in one) with Back to the workspace. Main finds the folder from the pane and
  allows reading it for this run only; the renderer never names a folder to allow.
  The row only names a folder main knows (an agent's hook or the foreground process),
  the one it then opens: main grants only when the folder the row named is its own
  choice, and otherwise answers with that choice, which the row names before it opens. Main never opens the disk root, a folder holding the home
  folder or the Codara home, or anything inside the Codara home but a worktree; a
  refused folder is not offered again. Where the file system ignores case (macOS,
  Windows), the refusals ignore it too. A parent folder's tree lists its folders as any folder does (in a fixture with two
  repositories it always did; the empty tree reported was not reproduced).

## Worktrees in the rail (2026-10)

**Chosen:** variant A, a tree, with variant B's folded merged group. A
project's worktrees hang under its row on a thin tree line. Each worktree row
has no tile: line 1 is its branch with the pull request mark right-aligned
(#42 with ✕, ✓ or a dot for its checks), line 2 is its most urgent agent's
state dot and word, its age and " · note", or "No agent · from main". The
project row keeps its tile and name and rolls everything up in one line ("1
needs you · 5 working"). Merged worktrees fold into one "▸ N merged · Clean up"
line at the bottom. Picked from four variants built on the real rail (tree,
dense branch list, agent threads, lifecycle pockets); Etienne chose A with B's
fold.

**Why:** worktree rows used to sit flat in the rail, indented 14px, each as
tall as a project, so a busy repository pushed everything else off screen and
nothing said which agent worked where. The summary under a row toggled a list
instead of opening the row, so a click on the most visible text did the
unexpected thing.

**References:** VS Code's explorer and Linear's sidebar (a thin tree line, the
child row lighter than its parent), GitHub's PR list for the check glyphs.

**Rules:**

- Clicking anywhere on a row opens that row. Nothing inside a row toggles.
  Folding has its own 14px chevron at the row's left edge; rows with nothing
  under them keep the gutter empty so every tile lines up.
- An agent shows on one row, the one it works in: its pane's workspace, or
  the worktree it created when its chat stays in the project, no other agent
  runs inside it and it is not merged (otherwise the creator was a
  coordinator and stays on the project). A creator of several such
  worktrees shows on the newest. The project's own agents (a coordinator)
  list at the top of the tree; clicking one opens its tab.
- A background agent (a coordinator's subagent in another workspace's
  repository, which has no pane there) shows on the worktree it made with
  codara_worktree_create and `workspace`, or wrote a note on with
  codara_workspace_status and `worktree`. The row gains one muted line above
  the state line, "Claude subagent · from <workspace> › <its tab>" (runtime name, tab only when known), since the rail is
  too narrow for both on one line; the state line is unchanged. It stays
  until the branch merges or the worktree goes. It is not counted at the
  right edge: its coordinator's pane already is, in its own workspace.
- A worktree git lists that Codara did not make (plain `git worktree add`)
  is listed under its project as "External worktree", no tile, with the note
  an agent left on it. Clicking it opens it as one of the project's worktrees.
- Order under a project: needs you, working, done, idle, no agent; rail order
  among equals. A sleeping agent counts as idle ("Sleeping agents in the
  rail"). Merged worktrees always go last, in their fold, folded by
  default and faded (52%) when opened.
- Colour only for state: the dot always, the state word only for needs you
  (danger, semibold) and working (info). Everything else is muted ink. No new
  tokens: `--rule` for the tree line, the existing agent state tones.
- A worktree stays attached to its project (asked for on 2026-12-03: "if we
  close that little triangle the worktrees should hide as well, and we
  shouldn't let a random workspace be put in between them"). Three rules:
  - Fold: closing the project's chevron hides everything under it, its own
    agent lines and all its worktrees with their agent lines and merged
    fold. Opening it brings them back as they were; the merged fold keeps
    its own state. Folded, the project row still says what works and waits
    under it (its roll-up line, the working ring, `aria-busy`).
  - Nothing in between: a project's worktrees sit right under it, and no
    other workspace goes between the project and its worktrees or between
    two of them. A drop aimed anywhere below the middle of the project's
    own row lands after its last worktree, and the drop slot shows there. A
    project moves with its worktrees, into and out of folders too; a
    worktree row cannot be dragged on its own. An order saved by an older
    build with a workspace in between is put right on load (only the order
    changes; it is written with the next save).
  - Connected: worktree rows are children of the project, on its tree line,
    lighter and without a tile, never drawn like a project.
- The project is the workspace whose folder is the worktree's repository or,
  when none is, the nearest workspace whose folder holds it (a workspace
  that is a folder of repositories: an agent there records the repository
  below it as the source). Until 2026-12-03 only the first counted, so such
  worktrees were top-level rows with their own tile.
- A worktree whose project is not in the rail stays a top-level row, indented
  as before. So does a workspace opened by hand on a worktree's folder:
  nothing in the saved state says it is one.
- Two projects on one folder: the worktree hangs under the one higher in the
  rail as the user sees it.
- Shortcuts that go by rail position (workspace N, Ctrl+Shift+Tab across
  workspaces) count as before: each top-level entry in the saved top-level
  order, a worktree at its own entry right after its project, a folder's
  members in list order; a project's fold does not change them.
- Clean up on the fold removes one merged worktree at once; for more, it
  first shows the explorer's confirm with their names.
- Clean up never ends silently (2026-10-25: Etienne pressed it on a worktree
  holding only `test-results/` and saw nothing). Its answer shows next to the
  button that asked, not only in a toast: the rows go (with a toast), the same
  confirm asks "<name> holds .env. Remove anyway?" for ignored files a fresh
  checkout won't bring back, or a short line under the fold or row says what
  holds it back. That line starts with what to do ("Close the tab “x” in Repo
  first: …"), is muted ink with a warn dot (danger for a failure), wraps to
  at most three lines, and goes on ×, on the next Clean up, or once the
  worktree leaves the rail. Test and build output never counts as something
  a worktree holds.

## Tab counts in the rail (2026-11)

**Chosen:** the number at a row's right edge counts tabs, not agents: "3"
muted while none of the workspace's three tabs runs, "1/3" in its accent
while one does, in the same place, colours and type as the agent number it
replaces. Nested worktree rows get the same number for their own tabs, and
none at all while they have no tab open. Asked for on 2026-11-20: "x
running / x opened", "it should be about tabs".

**Why:** the agent number did not say which workspaces hold open tabs, and a
worktree row said nothing about its tabs, so the rail could not show where
work is open.

**Rules:**

- A tab is one the tab bar shows for that workspace: terminals, agent tabs,
  browsers, editors, diffs, Cora chats. Worker and Runs tabs (they live in
  the chat panel) and docked tabs (inside their host's grid) are not.
- A tab runs while a Cora chat's run is live, or a terminal has, in any
  pane, an agent working (mid-turn, in the background, quiet or starting) or
  a shell running a command (shell integration's OSC 133/633 C, until D).
  An agent pane follows its agent only: its shell is busy for as long as the
  CLI is open. Browsers and editors never run.
- Each row counts its own workspace's tabs; a project does not add its
  worktrees' tabs. The tooltip and accessible name say it in words: "1 of 3
  tabs running", "3 tabs open", plus ", 1 agent sleeping" while an agent of
  the row sleeps.
- A workspace shows a number once its tabs are live: opened since the app
  started, or holding an agent session restored at launch. Others show none.
- A folded project still says an agent works in one of its worktrees: the
  row stays busy (`aria-busy`) and its tile keeps the working ring.

## Row actions on hover in the rail (2026-11)

**Chosen:** a rail row's "…" shows only on the row under the pointer, the
row holding keyboard focus and the row whose menu is open. Every other row
hides it, the selected workspace too. Picked on 2026-11-30 from a drawing
on the real rail: "the '…' on each row only shows on the row under your
mouse".

**Why:** every folder header, workspace and worktree row drew its "…" all
the time, about fifteen on one screen, a column of dots that said nothing.

**References:** Linear's sidebar, as seen in a public video (a row's "…"
appears when you point at it or reach it with the keyboard). Ideas only;
none of its code.

**Rules:**

- Hidden with opacity, never `display: none` or `visibility: hidden`: the
  button keeps its 18px slot, so nothing shifts when it appears, and it stays
  in the Tab order and the accessibility tree.
- Shown on `:hover` of its row, on a `:focus-visible` inside the row (not
  `:focus-within`: a mouse click that leaves focus on a row must not pin it),
  while its menu or the status or icon picker it opens is open
  (`aria-expanded`, `data-pinned`), and while renaming, where it is the Done
  check.
- Counts and badges at a row's right edge ("2", "1/3") stay visible always.
- On a device with no hover (`@media (hover: none)`) it is always visible.
  The fade is 100 ms; with reduced motion there is none.
- One class pair carries the rule: `.spark-rail-row` on the row,
  `.spark-rail-row-more` on its "…" (`styles.css`).
  `scripts/test-rail-row-actions.cjs` checks each state from the computed
  style.

## One home for agent counts (2026-10)

Superseded on 2026-11-20 by "Tab counts in the rail": the number counts
tabs. The first rule's family census now drives the project's busy state
and working ring, not a number; the rules about the line under the name
still hold.

**Chosen:** B, number only. The number at a workspace row's right edge is the
one place the rail counts agents: a muted "3" while they are idle, "1/3" in
the workspace's accent while one works, unchanged. The line under the name
speaks only when something needs the user or finished: "needs you" (danger,
semibold), "ready", "in inbox", "done" or "done today". It never says "N
working" or "N agents idle", so an idle workspace is a one-line row. Picked
from the 2026-10-27 rail mock-up (A to D); Etienne chose B.

**Why:** a row said its agent count twice, once in the line ("1 agent idle",
"2 working · 1 idle") and once in the number beside it. One home for agent
counts; the line under a workspace speaks only when something needs you or
finished.

**Rules:**

- A project's number counts its whole family: its own agents plus every
  worktree's (merged ones too), working and sleeping alike, so a folded
  project still shows that agents work inside it. Its tooltip and accessible
  name say how many of them are in worktrees ("1 of 3 agents working, 2 in
  worktrees"), counting the agents shown on worktree rows. The row is busy
  (`aria-busy`) while any agent of the family works.
- Tasks of the workspace's list that are still running are not agents. When
  they show on the line they read as tasks ("1 task running"), muted and
  last, never as "working".
- The line's tooltip and accessible name say who needs you and why and give
  the task list. They never tally agents: the number does, from its own
  census, and two counts could disagree.
- "Working" in the number means what the agent lines call working: mid-turn,
  in the background, quiet ("No output") or starting. A quiet agent mid-turn
  never reads as idle.
- The rail variant lives in `summarizeWorkspace(..., { variant: "rail" })`;
  other callers keep the full line.
- Worktree rows under a project keep their own agent line (state dot and
  word): it names one agent, it is not a count.

## Agents tab (2026-12-18)

**Icons only.** The Workspaces
folders set the background and spacing for each status. Group sessions
by workspace within Needs you, Working, Done and Settled. Settled starts
folded.

**Credit** the design, its words and its behaviour come from T3 Code
(github.com/pingdotgg/t3code, MIT, by Theo / Ping Labs). The code is Codara's
own; the header of `AgentInboxList.tsx` names the source too.

**Why:** the old view drew every agent as a card with a coloured edge, a
harness mark, a workspace tile in its colour, a status phrase and often a
reply box, so five agents filled the rail and finished work never left.
T3 Code's rule is that every agent is either working or out of the way:
settle what is done, and a merged pull request settles itself.

**References:** T3 Code's sidebar (`SidebarThreadRow`, its collapsible
section headers and the undo notice in the footer).

**Rules:**

- Each workspace heading uses the same glyph and tint as Workspaces.
  Keep the name neutral. Respect the selected-icon-only setting.
  Group by ID so workspaces with the same name stay separate. Show the branch for
  repeated names when it is available. The first session in the
  previous order determines each group's place. Pins lead their group.
  The arrow keys follow the displayed order and skip headings.
- Use 14px status titles with a small count beside each title and a
  chevron on the right. Leave an 8px gap between rounded groups.
  Working has a blue dot and Needs you uses amber when occupied.
- Put titles first. The accessible name and title tooltip include the
  agent and workspace. Needs you and
  Working have a second line for the current question or activity when
  available. Keep Failed explicit and a moon beside the age of a sleeping
  session.
- Done uses one 32px line per session. Unread titles have stronger ink.
  Keep the report and branch in the tooltip and the pull request diff
  on its number. A pin occupies the indent so titles stay aligned.
- Hover or keyboard focus replaces the age with a check to settle the
  session. E settles the focused row.
- A settled agent comes back when it does something new (starts working,
  asks, or finishes a turn the user has not seen).
- A merged pull request settles its workspace's finished agents once. Undo,
  or new work after the merge, keeps the agent in view for that merge.
  Pinned, working and waiting agents are never auto-settled.
- Undo is one quiet line in the footer ("Settled, Ctrl+Z to undo") for eight
  seconds; Ctrl+Z (⌘Z) works while focus is in the list.
- The right-click menu is T3 Code's, trimmed: Open, Merge PR (our one
  addition, only while the pull request is open with passing checks),
  Settle, Pin as (and Unpin on a pinned row), Rename, Mark unread, Copy
  link, Delete. Delete's confirmation and Pin as's number grid replace the
  list in place (see "Pinned sessions have numbers").
- Merge PR re-reads GitHub first. Into main, master or the repository's
  default branch it opens the Git panel's merge confirmation; into any other
  base it squash-merges on the click, pinned to the head commit, and settles
  the row.
- Rows do not answer questions in place: opening the row goes to the agent.
  The question is the row's tooltip.
- Every row sits under a heading, and each heading's count is its rows:
  Needs you, Working, Done, Settled, in that order (`AGENT_INBOX_SECTIONS`
  in `src/shared/agent-inbox.ts`; the list, its arrow keys and the counts
  all follow it). T3 Code leaves
  what needs you and what finished as an unlabelled list above shelves pinned
  to the bottom; in use that list read as rows with no section (2026-11), so
  it became the Needs you and Done sections, open by default. Needs you's
  count is the switch's badge.
- Main agents only (2026-11, option A of four): a background subagent whose
  starting session is on the tab is no row of its own but a branch icon
  and count beside the age (a `--info` dot while one works,
  `--warn` while one waits). The chip opens one muted line per subagent in
  place: title and time, the branch on hover. An orphan (its session
  closed) stays a normal row; every count is main agents only. A subagent
  waiting on the user lifts its parent into Needs you (its count and the
  tab's badge). Under a settled parent it is its own Needs you
  row instead, so the parent can be put away while it waits. A settled row
  is one line with no chip; a subagent that starts or shows new work brings
  its settled parent back. Etienne: "I
  mostly want to see the main agents only, not the sub agents".

**Order, no snooze, coloured icons (2026-11-23).** The owner asked: "this
should show Needs you / Working / Done / Snoozed / Settled ... and what is
even snoozed? we can delete that no? from anywhere... also the logos to the
left should have the colour of their workspace like the workspace does!"

- Order: Needs you, Working, Done, Settled. What is still running sits
  right under what waits on the user; finished work follows.
- Snooze is removed everywhere: the Snoozed section, the hover clock, the
  menu's Snooze › with its presets, the wake-early rule and its timer. Nobody
  used it, and an agent that is put to sleep is now its own state (a
  sleeping terminal agent stays with the finished ones and resumes when
  opened), so a second, timed kind of "asleep" only confused. Saved
  preferences that still hold a `snoozed` map load as before; the map is
  ignored and gone on the next save, and a card that was snoozed shows in
  its normal section again.

## Merged worktrees leave on their own (2026-11)

**Chosen:** removal, not hiding. Etienne: "once they are merged they should
disappear from here, because it clutters the workspace". The merged fold already
hid them and they still took a line and the disk, so a worktree whose work is
provably merged now goes by itself, with a toast that says so. **Settings, Git,
Worktrees, Remove merged worktrees on their own** turns it off (on by default).

**Rules it implies:**

- Two tiers. What passes every rule goes on its own; everything else stays in
  the merged fold, one click from Clean up, and goes on its own once what held
  it is gone. Nothing new is drawn for the second tier.
- Unattended means fail closed: what could not be read counts as in use, and
  only a removal nobody needs to confirm may run. Dirty, untracked, ignored
  files worth keeping, unpushed, locked, in use or merged only locally all stay.
  It never forces, and the last commit stays recoverable for 30 days.
- Matching content is not enough on its own: the branch's last commit must still
  be on its remote branch. A squash merge whose remote branch was deleted goes on
  the merged pull request instead; without that lookup it stays in the fold.
- The window is asked again at the last moment, under the repository lock, and
  anything but a clear "not held" keeps the worktree.
- A row with a tab stays, whatever the tab holds. Main cannot see an editor
  buffer or a draft, so the rail decides this one.
- An empty worktree (nothing ever committed) is never removed on its own. After
  a week untouched with no agent, its row offers Clean up on hover, with a
  tooltip that says nothing was committed there.
- Ignored data never holds merged work back (2026-11-06, "4 merged · Clean up"
  sat for days on `data/` folders): it is copied to the archive
  (`~/.codarastudio/worktree-archive/<date>/<repo>--<branch>/`, 30 days) and
  counted before anything is deleted. The maker's tab holds merged work only
  while its shell is inside and it was active in the last 30 minutes. Clean up
  is left for what needs a human: unmerged and stale, dirty or detached.
- The fold's count is what its Clean up acts on (2026-11-12, "cleanup is
  still not working": "3 merged" held the worktree Studio itself ran from,
  which no press can take). That worktree stays among the active rows and says
  "Codara runs from here". Every press leaves a line in the worktree audit log,
  also when it only asked or was turned down.
- One toast per pass, not one per worktree: "Removed 4 merged worktrees" with
  "1.6 GB freed, data archived for 30 days (click to open it)". The existing
  local toast, success tone; a click opens the archive folder. No dialog.

## Starting an agent session (2026-12)

The New session dialog uses the Resume surface and typography. Agent buttons sit above a search
across conversation titles and messages. The scope starts at Workspace, with
Project and All alongside it. Auto opens the automation list directly.

The tab strip's plus menu has four groups and no headings: Home, then
Terminal and Browser, then Board, Notebook, Results and Catch-up, then Usage.
A thin line separates them; a group's name is for screen readers only.

Chat starts under the tabs. Prompts sit on the right and replies use the open
page. Keep work and its results with the reply. Put reports and links ahead
of missing paths, which share one disclosure. A draft warning never repeats
the terminal screen.

Keep Terminal, Delegate and More pane actions in the Chat composer. When
there are subagents, show a task in place of Delegate, with its status and
the number of other tasks. Prioritize a request for input over work in
progress. Open the list to inspect a task or delegate another one. Terminal
keeps its floating controls and visible status at the top of the pane.
The deeper sidebar variant of Dracula keeps the blue-purple center. Use the
workspace accent for selections and reserve status colors for information.

## Home (2026-12)

What a workspace shows with no tab open, and a tab of its own from the plus
menu. One question, one message box, widgets below.

- The title names the workspace. The message box is the Chat composer itself,
  so what works in a chat works here. One quiet row under it: checkout and
  branch on the left, permission mode on the right.
- The page keeps the plain background of the other tabs, with nothing drawn
  behind the message box or the cards. Nothing on the page moves by itself.
- A card has an icon and a title at the top left, one short fact at the top
  right, one large number, then the picture.
- Pictures are light panels from `home/lights.tsx`: a grid of small round
  lights, always faintly there, that the data turns on. The top light of a
  column is full and those below dim towards the bottom. What came before the
  last reset of a limit is dimmer. An activity day is one light. No square
  pixels anywhere: it must not look like a video game. New pictures use the
  same helper and theme tokens.
- One library lists every widget for all of Studio, by name, with a live
  picture of the one under the pointer. Each project picks from it: its own
  widgets, order and sizes. A worktree shows, and edits, the page of the project
  it came from. A page never changed shows the default: activity across the
  top, the connected limits, usage. The user can make any page their own
  default. It reaches only the pages they never changed.
- Limits show what was recorded and stop at NOW. No forecast, no "lasts until",
  no sum across accounts, and only limits the account reports. The next reset
  time is a fact and may be shown.
- Handles, sizes and remove buttons exist only while editing. Every move works
  with the arrow keys too. A card is dragged by any part of it that is not a
  control. It follows the pointer, a dashed place shows where it will land, and
  the others glide out of the way. Escape puts it back.
- A widget that fails says so in its own card. Widgets read only while the page
  is visible, and one that needs a service asks for it first.
- The user's agent makes more widgets, asked in any chat or terminal or with
  Create widget in the library, which starts a chat beside Home. Studio draws
  the card and its name; the page inside gets the theme's colors and the look
  above as its guide. They are kept by name in the one library, and a change
  shows on every page that has the widget. A new one also joins the page of the
  project it was asked from. Only the user deletes one, after a second press.

## Session picker (2026-11)

**Chosen:** B, "Browser". A list beside the end of the highlighted conversation,
in the read-tier glass dialog. Etienne picked B from four variants on one
comparison page (A a quick switcher palette, B the browser, C a Recent section
and flyouts in the + menu, D a full History tab), and added: "make it so we can
rename them, search by name and what was said by us or the agent".

**References:** Studio's own jump palette for the keyboard and focus behaviour;
the transcript dialog for the surface; the Cora chat for the shape of a
conversation (your words in a bubble, the reply without one).

**Rules it implies:**

- Color marks state only: the selected row, a matched word, the primary action,
  the destructive one. Agent marks keep their brand colors; nothing else in the
  list is tinted.
- A result always says what matched: **Name**, **You** or the agent's name. A
  highlighted word with no label does not answer the question.
- The search box keeps the keyboard. Rows are chosen with `aria-activedescendant`,
  so typing never needs a click back into the box.
- The end of the conversation shows first, pinned to the bottom of the pane: it
  is what tells you whether this is the session you meant.
- New session starts the selected agent directly. Selecting a recent
  conversation resumes it. View all opens the full picker. The pane's split
  controls stay local to the tab.
- Antigravity keeps no transcript Codara reads. Its rows come from agy's own
  summary table, read only: a title, a preview and a folder. The box says it
  searches titles and previews, and a row offers no transcript, fork or delete.
  A conversation agy marks as not fully idle is worked on by an agy elsewhere:
  its row says "Open in Antigravity" and Enter only says so, never starting a
  second agy on it.
- The picker is the one place for past sessions. The rail's Sessions tab is gone:
  a small history button beside the Workspaces and Agents switch opens the picker
  on the current workspace, and that opening does not change the remembered
  scope. A session row has nowhere else to live in the rail, so naming stays here.
- A session running in a pane offers **Go to its tab**, never a second resume.
- A name lives outside the index and outside the transcripts. The transcripts
  belong to the CLIs, and the index is rebuilt from them, so neither may be a
  name's only home.
- The index stopped being only a cache on 30 Nov 2026. Agent tools delete old
  transcripts on their own (Claude Code after 30 days), and the decision was
  that their text should stay findable. **Keep sessions the agent removed** is off
  by default, because a public app must not hold on to text its user's tool
  deleted unless the user asks. With it on, a session whose files are all gone
  stays as a kept copy, and the index is that text's only home. So: Rebuild
  and a schema change carry kept copies into the new file, nothing but the
  user removes them (Forget on a row, Forget kept sessions, Delete index,
  which says first how many it loses), and turning the setting off asks
  whether to forget them or keep them until told.
- A kept copy says **Kept copy** in words on its row and in the detail, never
  by color alone, and offers only what still exists: reading its text,
  renaming, pinning and Forget. Resume, fork, split, reveal and delete are not
  offered, because there is no transcript behind it.

## Input in Chat and Terminal (2026-12-14)

Both views use the same agent session. In Terminal, the CLI owns its prompt,
including typing, paste, history, queueing and Escape. Chat keeps its own
unsent text, selection and pictures across view switches. Sending from Chat
checks the foreground session and protects any input already in Terminal.

## Cora chat (2026-11)

**Chosen:** B, "T3 in Studio colours". The chat takes T3 Code's shape and keeps
Studio's warm tokens, so it follows every theme. Etienne picked B from four
variants on one made-up conversation, each in dark and light with a replay of
a message going out and a reply streaming back (A straight T3 in its own greys,
B T3 in Studio colours, C compact at split-pane size, D T3 with every step left
open on a thin trail).

**References:** T3 Code's `TimelineUserMessageRow`, `TimelineAssistantRows`,
`WorkLog`, `TimelineWorkGroupRows`, the fold rules in `MessagesTimeline.logic`,
and its published desktop screenshot.

**Credit:** the design and the fold rules come from T3 Code
(github.com/pingdotgg/t3code, MIT, by Theo / Ping Labs). The code is Codara's
own; the header of `turn-fold.ts` names the source too.

**Rules**

- The reply has no bubble and no name. The user's message is a `--panel-2`
  bubble, 16px radius, no border, at most 80% wide.
- Reply text is 14px at 1.625 line height.
- A finished turn folds behind "Worked for 42s" and opens with one click. The
  fold hides tool calls and the narration between them, never the answer, an
  error or a failed tool call.
- Only a completed turn folds. A failed or stopped turn stays open, every slice
  of it: that is when the steps matter. A turn still running does not fold
  either, even the part before a question it asked.
- Find opens whatever it lands in, a fold or a long message. An opened fold
  stays open when the list scrolls it away and back.
- A user message past 600 characters or 8 lines collapses to 176px with a fade
  behind "Show full message".
- Tool rows are one 24px line with a plain mark per kind of tool. Running and
  failed calls keep the status icon.
- Colour means state. The only other colour is the workspace accent, on send,
  stop and the working dot.
- An error row is a soft 8% `--danger` tint with no border, so it reads as part
  of the conversation.
- Send and stop are one 32px round button in the same place. Starters are pills
  showing a title, with the description in the tooltip.
- A code block in the chat is one bordered surface with its bar always showing.

**Where it differs from T3 on purpose:** the composer stays docked at the bottom
of a new chat, because centring it would make it jump on the first send. It
keeps Studio's own control order. Worker rows stay separate timeline items. The
composer uses `--panel`, so in the light themes it stays warm rather than near
white.

## Cora worker view (2026-11)

**Chosen:** A, "Go inside". Clicking a worker in Cora swaps the whole
conversation for that worker's own chat, the way Claude Code shows a subagent.
Etienne picked A on 2026-11-17 ("I like A") from four mock-ups of the same
chat: A go inside, B a side list of workers beside Main, C Main and the worker
side by side, D the worker's steps expanded in place under its row. What he
asked for: see what message a worker got and what it does, in a view that
replaces the main agent's and looks the same.

**References:** Claude Code's subagent view; the Cora chat above, whose rows
the worker view reuses.

**Rules it implies:**

- A worker's view reuses the chat's own components: its steps are drawn by the
  same rows as Cora's turns and fold the same way (only a worker that finished
  well folds, and failures stay in sight). Its brief and the messages sent to
  it are user bubbles and never fold. A worker never gets a renderer of its
  own.
- The terminal is a fallback behind a menu ("Raw terminal output", for output
  the chat can't draw), never a primary button in Cora's chat. It opens one
  level deeper inside the worker view, never in another tab: Back (named
  after the worker) or Esc returns to the worker's chat, and the next one to
  Main. It is the worker's output read back, refreshed every 2 s while it
  runs; it takes no input. The live pane stays in the run's terminal tab, and
  the board, Runs and terminal agents outside the chat keep their terminals.
- Main stays mounted underneath while you are inside a worker, so Back or Esc
  returns to exactly where you were, and focus goes back to the row you opened.
- One slim bar says where you are: Main, the worker, its model, its state and
  its time. It is a navigation landmark; the arrows step through the chat's
  workers. Esc leaves only when nothing inside the view (a menu, a popover)
  wants it first.
- A worker row in a step card is one button. "Open" shows on hover and focus,
  not all the time.
- A running worker's composer steers that worker only and says so. A finished
  worker takes no messages: a follow-up goes through Cora.
- Another worker ending while you are inside changes a status in the bar. It is
  never a toast.
- Colour means state, as in the chat: running, done and failed use the status
  tokens; nothing else in the bar is tinted.

## Direct chats (2026-11)

**Chosen:** a direct chat (one Pi worker does each turn, no manager) reads as
one plain chat with Pi. Etienne asked for it on 2026-11-22: Cora should be "a
UI interface of PI basically! made better but light weight".

**Rules it implies:**

- Each turn is drawn as Cora's own turn under the message it answers, with the
  same rows and fold as a managed turn ("Working for Ns", then "Worked for
  Ns"). No step card, no "Step N", no generated title or goal, no worker row.
- One quiet line under the turn keeps the facts: model, changed files with
  +/- (each opens its diff), and Details, which goes inside the worker for its
  brief, report and raw output.
- A stopped or failed turn stays open and says so ("Stopped after 4s"); the
  turn Stop interrupts reads "Stopped" with no live dot, never "Failed". A
  worker that asks a question is not a failure: its turn stays open and reads
  "Waiting for your answer", never red.
- Inside a turn only the user's messages are bubbles; Studio's own word to
  the worker is a quiet "Codara:" note.
- The direct worker is not an agent beside Cora: no agents rail, no worker
  count under the composer. A Loom run is direct too but keeps both.
- A chat the manager took over keeps its earlier turns as they were, still
  not listed as agents; the rail appears with the manager's first worker.
- A turn reads "Waiting for your answer" only while its question is open.
  A turn of many files lists five and a "+N more" toggle.
- A message sent mid-turn queues. Send now stops the turn and starts the next
  one with every queued message, each sent once; without it, the queue goes
  on its own when the turn ends. A control that can only fail is not offered.
- A turn is named after its message, wherever a name shows (Runs, the worker
  bar).
- The chat's changed files share one diff tab, the shared preview slot.
  Only pinning it (a double-click, or docking it in a split) or turning it
  into a commit diff makes it the user's; the chat then opens one new tab
  beside it and shares that one.

## Cora agents rail (2026-11)

**Chosen:** option 2, "Collapsible agents rail". Etienne picked it on
2026-11-17 ("the number 2") after asking to "see the sub agents listed that are
running in cora". He chose it from three mock-ups of the same chat: 1 an agents
chip in the header, 2 the rail, 3 a line of running workers above the composer.
It is a 32 px strip on the chat's left edge, with Cora on top and one mark per
worker. It folds open into the full list over the chat.

**Why:** every worker's state shows at once, in Main and inside a worker,
without opening anything. A mark carries no name, so hover and the list say the
rest.

**Rules it implies:**

- The strip shows only when the chat has workers, and it never grows: it is
  32 px in every pane. The opened list and the tooltips float over the chat and
  never push it aside.
- A mark's shape carries the state, not only its colour: the chat's own
  activity icons (spinner running, check done, the failed glyph failed, hollow
  queued). The worker you are in, or Main, is the filled mark with a bar at
  the edge.
- Hover or keyboard focus shows the name, model, state, time and current step,
  or the reason for a failed worker. Hover never moves focus. A click goes
  inside the worker, and Cora's mark goes back to Main.
- The list is grouped by step, like the step card. Running rows add the step
  they are on, failed rows add their reason, and Main's row reads "waiting on
  N".
- Past eight workers, the running ones come first, then "+N", which opens the
  list. The worker you are in always keeps its mark.
- The strip is one tab stop. Up and down move between marks, Enter goes
  inside, right opens the list, and Esc folds it and stops there, so it never
  also leaves the worker.
- The count of workers lives on the rail only: the composer drops its "N
  workers running" line while the rail shows.
- What a worker is doing now comes from a short summary the main process keeps
  for each live worker and pushes when it changes. The rail never reads a
  worker's feed.

## New automation (Studio Next preview, 2026-12)

Keep the prompt and its model in one composer. Show next runs under the
schedule and estimated spend under the limits. Both stay in the same reading
column on a narrow screen. A Pi model is identified by its provider and ID.
The picker searches both, including when two providers use the same name.

## Automations (2026-11)

**Chosen:** variant A, inbox and run history, from four variants built with the
real tokens and sample content (A inbox, B the day on a timeline, C cards and
templates, D a When, do, then builder). Etienne picked A for the page and D's
builder for the New automation screen, which comes in a later change. The rail
has shelves in the order Needs you, Failed, Running, Scheduled, Paused. The
page opens on one plain sentence, then the last result, the bar of recent runs
with the month so far, the runs, how it runs, and the details.

**Why:** the old page answered "how is this wired?" when the reader asked "did
it work, and what did it do?". A row said `cron 0 2 * * 1-5 · once` and `armed`;
the page led with the flow, and the outcome sat in a card that spoke in passes
and iterations. A failed automation looked like any other.

**References:** the Agents tab's inbox in this repo (shelves, rows with no box,
a status word at the end of the row, the word giving way to an action on hover)
and GitHub Actions' row of recent results for the bar of ticks.

**Rules:**

- Colour is for state only: danger for needs you and failed, info for running.
  A run that went fine is a neutral tick, not a green one, so a failure stands
  out in a row of them. Tone text mixes in ink to read at 4.5:1 on every theme.
- Plain words on this page: run, not pass or iteration. Paused and Turn on, not
  armed. A schedule is a phrase ("Every weekday at 02:00"); the raw expression
  stays in Details, and a cron shape the phrase cannot read shows the expression
  rather than a guess.
- In the sentence, only the model, the folder and money are strong: they are
  what a reader checks first.
- A switched-off automation sits on Paused even if its last run failed: it has
  been looked at. A question outranks the switch and stays on Needs you.
- Month totals come from the kept history, which holds the last 50 runs. When
  that cannot cover the whole month the numbers carry a `+` and a tooltip that
  says so. Never show a floor as if it were the total.
- Spending limits sit with the other caps in the Loop panel, with one line under
  them saying the worst case for a month in euros. That line is danger only when
  nothing bounds the spend, so it stays quiet once a limit is set. An automation
  held back by a limit sits on Needs you, because it stopped doing its job and
  will not say so again.
- The forecast says "about" and says limits are checked between runs. Never show a
  ceiling firmer than the engine enforces.
- New automation opens on a sentence (When, Do, Stop, Then) with what will happen
  beside it, from variant D. It only ever makes one worker, so it maps one way, and
  anything else is the flow editor's: "Open in flow editor" carries the sentence
  over. Edit always opens the flow editor. Every choice is a plain native select,
  so a keyboard and a screen reader work without new widgets.
- The sentence starts with a 2 euro budget filled in, and no monthly cap. Clearing the
  budget is one keystroke, and the cost line turns red when nothing bounds the spend.
- Money is euros first with the dollars in small, muted print beside it
  ("≈€1.72 $2.00"), picked by Etienne. Spend and caps stay stored in USD; a cap is
  typed in euros, stored at the day's rate, and the dollars sit under the field.
  The rate is the ECB daily reference rate (src/main/fx-rate.ts: one request a
  day, cached in Studio's home, then the last cached rate, then a built-in
  constant), and the tooltip on the dollars names it. "≈" shows on amounts that are
  converted, except in a line that already says "about" or "est.".
- Delete sits at the bottom of Details, well away from Run now.
- "Fix with Cora" fills a new chat's message box and sends nothing. The user
  reads it first.
- Narrow window: the rail gives up width first (264px), then the run rows drop
  their stop badge. The dot and the summary still carry the result.
- Pull request triggers read as a sentence too ("When CI fails on a pull request
  into main") and use the existing check and field controls. Trouble reaching
  GitHub, or a pull request at its daily limit, is a "not started" row in Runs,
  not a new surface.
- An automation on its own branch says so in the sentence. The result card points
  to the draft pull request when there is one, and otherwise says in one line
  where the work is. The switch is in the Loop panel, off by default.

## Notification sounds (2026-11)

**Chosen:** one chime per state. Needs you and done stay as they were; failed
is new (two soft notes falling a fifth, as loud as done), so a failure no
longer sounds like a question or a success. Every failure kind plays failed
(`notifySoundKind`, enforced at publish). Native notifications are always
silent, so the Sound setting is the only switch for sound.

## Notification links (2026-11)

**Chosen** A notification about a pull request, push or CI result offers
the same menu as a terminal web link (`TerminalLinkMenu`). Notifications
also have a shortcut. Ctrl or Cmd+press uses `linkOpenTarget` directly.
Turning off **Ask where notification links open** (`terminalLinkMenu`)
applies that shortcut to a plain press or Enter on a notification row.

**Why:** the owner wanted to press a pull request or a push and see it,
choosing the browser the way he does for a terminal link, "or whatever my
setting in codara studio is".

**Rejected:** a second menu or a new setting for notifications.

**Rules:**

- The producer sets `url` on the event when it knows the page; publish and
  the history load keep only http and https (`notificationLink`). A row
  without one goes to its pane, run or workspace as before.
- A row that folds events with different links opens the event's `foldUrl`
  (pushes: the repository's activity page), else its newest event's page.
  In a stack each row opens its own.
- A row with a link shows a 10px external-link mark beside its time and an
  Open link tool among its hover tools. Neither changes the row's height.
- Opening the page reads the row and closes the panel; Copy link leaves
  both. Escape closes only the menu and gives the row its focus back.

## Notification center clears itself (2026-12)

**Chosen:** the list the bell opens holds only what still matters now. A row
that has done its job leaves on its own, without a click, for a **History**
section folded at the bottom of All ("History 12", Show). Nothing is deleted
there: History keeps rows as long as the age limits always did (a week once
read, a month at most), so a mis-click can be found again. Mark unread
brings back a row that left only because it was opened or marked read; a row
that left by age, was answered or settled, or lost its target offers no read
toggle, since it would change nothing.

**Why:** the owner (2026-12-09): "things dont disappear on their own once they
have passed or the user open and accepted something ... it should be like
smart". The center was a log: a row opened or answered was only marked read
and stayed in its day for a week.

**Rejected:** deleting a row the moment it is read (no way back from a
mis-click); a model call to judge relevance (the events already say when a
row is over); a stored "left" flag (the rule is derived on every read, so a
file written by an older build reads the same and nothing new is persisted).

**Leave rules** (`isCurrent` in `src/shared/notify-center.ts`). A row leaves
the main list when:

- **(a) it was opened:** the row was pressed, its page opened, or its pane,
  run or automation page came into view (`isTargetViewed`).
- **(b) it was answered, or its source moved on:** a reply, an approval given
  or refused, a setup run or stopped, an agent or run that resumed
  (`settleSource`, `settleJob`).
- **(c) a newer event from the same source replaced it:** it folds into the
  newer row (`insertEntry`).
- **(d) what it points at is gone:** pane closed, run deleted, workspace or
  worktree removed (its rows end, `endWorkspaces`), pull request merged or
  closed (its CI and "opened" rows end, `endSource`).
- **(e) it is a notice a day old:** finished work, a push, a pull request
  opened, green checks, a loom's own message or a phone answer that nobody
  opened, 24 hours after it arrived (`NOTICE_MAX_AGE_MS`).

**Rules it implies:**

- An open question stays until (b), (c) or (d), seen or not, however old: it
  is still waiting, and a row that vanished would make it look handled. Seen,
  it sits in its day with the Waiting tag, as before.
- A failure nobody opened never leaves by age. Past a week it sits under an
  open Older, not a folded one.
- The badge, the quiet dot and the Unread count look at the main list only.
- History is in All only, stacked like a day, 20 rows before "Show N more",
  and folds again each time the panel opens. Its rows keep their tags
  (Resolved, Pane closed).
- An empty main list is one calm line, "Nothing needs you", with History
  folded under it. With no rows at all, the first-run empty state stays.
- Mark read on a row in the main list moves it to History; focus goes to the
  row that took its place. Clear all and Dismiss still delete, with Undo.
- Until the workspace list has arrived at startup, no target counts as gone,
  so the list does not drop into History for a moment.
- With the panel closed, the bell wakes once (never sooner than a minute)
  when the next unread notice turns 24 h old, so its dot drops on time.

## Feedback (2026-11)

**Chosen:** Send feedback sits top centered over the light palette scrim on
a solid surface (`.fb-solid`, the pairing QR card's recipe: panel colour,
rule border, a deep shadow), never glass, so text behind never shows
through with or without blur; the agent cards use the same surface. The
app's own segmented control, inputs and buttons; no new tokens.

**Rules:**

- Kind (Bug, Idea, Other), the message with a live count against 4,000, and
  an optional email. One plain line above the buttons says exactly what is
  sent, with the real version and platform filled in.
- A stray click on the scrim never drops the text; Escape, Cancel and Done
  close it. An error keeps the text and says what to do next in one sentence
  in the danger color; the sent state replaces the form with one line and
  Done.
- When an agent calls `codara_feedback_send`, the question is the tab
  approval's floating card (`chrome-pairing`) on the solid surface: who asks and from which
  workspace, the exact text as plain text on an opaque panel that scrolls
  past 180 px, a countdown, Don't send and Send. A problem report uses the
  same card and says where to stop the questions. An expired card says nothing
  was sent and stays 8 seconds.
- An admin's delete uses the same card: the item's kind, sender, date,
  status and text, then Keep and Delete (`is-danger`). The admin token is
  one password field in About, Feedback with Save and Remove; the window
  only ever shows whether a token is set and where from.

## Agent tool updates (2026-11)

**Chosen:** no new tokens or components. The worker picker's Claude, Codex
and Grok rows carry one small `spark-badge` at the right; Settings ›
Accounts › Agent tools has the switch and one `SettingRow` per tool, with
the existing `InlineMessage` for anything that happened.

**Rules:**

- Picker marks: Update (accent; updates on click when Codara can, else opens
  Agent tools with the command), Updating or Restoring (muted, no action),
  Waiting (muted), Rolled back (warn), Update failed (danger). Pi always
  shows Pinned and its version, never a button. No mark when up to date.
- A mark is its own button beside the row's button, never inside it.
- A Settings row: the name with an Update available or Pinned badge, then
  the version and how it was installed, then one status line. A tool Codara
  cannot update (Homebrew, WinGet, a folder that needs administrator rights)
  shows the exact command in `st-callout__code`, no button.
- Messages are one sentence that says what happened and what is true now
  ("Claude Code 2.1.328 failed its version check, so Codara put 2.1.327
  back."), warn for a roll back, danger only when the tool may be broken.

## Sleeping agent panes (2026-11)

**Chosen (2026-11-23):** a sleeping agent pane reads as asleep at a glance;
its output is secondary. The output is faded right back by a solid scrim of
the pane's own background (`--bg` at 84%, no blur, no glass). Centred on the
pane at any size (CSS centring on the pane box, so splits and resizing follow
on their own) sits a stack: a round moon badge (46 px, `--panel-2`, `--rule`,
the moon in `--accent-text`, which keeps its contrast on light themes) above one pill (fully rounded, `--panel-2`, `--rule`,
`--lift-hi`) holding the session's title in semibold, then in `--ink-dim`
"· asleep 2 h · freed 412 MB", then the primary **Resume**, pill-shaped. The
calm top-left **Sleeping** chip stays. The pane comes back only when the user
asks (Resume, Enter or a letter in the pane, the Agents view card), never just
by being shown.

The owner, 2026-11-23, on the card docked at the bottom: "instead of this we
can put something nicer in the middle of the terminal no matter what size it
is we calculate the middle!" Between mock-ups: "mix between quiet screen and
sleeping pill", then "1 but can you make the moon be above in the middle?"

**Why sleeping waits for the user:** the first version woke a sleeping pane as
soon as it was on screen, the way a sleeping browser tab reloads. That fits a
tab, which costs little to wake. An agent costs a 200 to 500 MB process and
seconds of start-up, and opening a workspace with ten sleeping agents started
ten at once: the memory spike the feature exists to avoid.

**References:** Chrome's memory saver, macOS App Nap, and the browser pane's
own sleeping tab card (`bp-asleep`).

**Rules:**

- The scrim takes no pointer events: the wheel still scrolls the output under
  it, and its text can still be selected and copied.
- One visible action, Resume. Resume and keep running has no button of its
  own: Shift+click or Shift+Enter on Resume, named in its tooltip ("Resume.
  Shift+click: resume and never let it sleep on its own"; Sleep now still
  works on it). The toolbar's Keep running sun still pins it after a resume.
- The last request is the pill's tooltip, not a second line.
- Narrow panes drop from the right, measured on the pane's own box: the
  memory freed (under 380 px), then how long it sleeps (under 300 px); a long
  title ellipsizes (isolated, so a right-to-left title does not reorder the
  pill). Under 260 px the pill holds only Resume, the title moves to the
  pill's tooltip, and the moon stays above. What a narrow pill drops is on
  its tooltip.
- Short panes (under 140 px high) drop the moon, and the pill keeps clear of
  the Sleeping chip in the top-left corner.
- Waking: the button reads "Resuming…" and is disabled. A failed resume shows
  "Could not resume: <reason>" in place of the title (the danger colour
  halfway to `--ink`, weight 500: 4.5:1 or better on the pill in every
  theme), and the button reads "Try again". The tooltip always has the full
  reason, the title and the last request; under 260 px a small `--danger` dot
  stands in for the words, and the reason is in the tooltip and the label.
- The waking key is swallowed, never typed into the shell that comes up.

**Sleep now (2026-11-23):** the pane toolbar has a moon button, **Sleep now**,
just left of the sun (Keep running). The owner asked for it on 2026-11-23:
"we should add an icon here to manually make them go to sleep! and making
them go to sleep should save memory! not use more!" It stops the pane's agent
at once and the pane shows its card, as the idle timer would.

- Only on a pane holding a resumable session of an agent that can sleep
  (Claude, Codex, Grok, Pi) and not asleep already; never on a Cora worker or
  a phone pane.
- No idle clock, no idle-time setting and no Keep running pin: the user
  asked. Every other refusal stands (working, waiting for an answer, unsent
  text in the box, another program in the terminal, open on the phone,
  remote). An agent read from its screen alone must have printed nothing for
  5 seconds ("It printed something a moment ago. Try again in a few
  seconds."): a working frame the patterns miss looks idle.
- A refusal is never silent: one solid line under the toolbar for six
  seconds, one complete plain sentence with no fixed prefix and a way out
  where there is one ("Its box may hold text you did not send. Send it, or
  clear it with Ctrl+C, then try again."; never a reason code), the same words on the button's
  tooltip, and an always-mounted status region for screen readers. Same
  surface as the card (`--panel-2`, `--rule`).
- After a sleep the focus moves to the card's Resume (the button it came from
  is gone); a held Enter's key repeats do not press it.
- A pane pinned Keep running can be put to sleep by hand; the pin stays, so
  once resumed it is never put to sleep by the timer.
- Same 20 px `spark-icon-btn` as the sun, `aria-label="Sleep now"`, reachable
  with Tab like every toolbar button. Not in the Agents view menu yet: that
  menu has no sleep entries to sit beside.

## Sleeping agents in the rail (2026-12)

**Chosen:** sleeping is a state of one agent, so the moon goes on that
agent's own line: the line under its workspace or worktree row, and its row
in the rail's Agents view. The owner, 2026-12-02: "when a session is
sleeping we should show to the left in the workspaces a little moon ... but
what if there is two agents and only one of them is sleeping? what do we
show then?"

**Asleep wins (2026-12-02, later the same day).** The first version kept
"needs you" on a sleeper whose last report asked something, so the rail read
"1 needs you" and the agent's line "needs you · 2h 41m" in red while its pane
said "asleep 5 h". The owner: "when a terminal si sleeping I dont want to see
needs you...". A sleeping agent cannot answer or act until the user wakes it,
so red on the rail for it is a call to act on something that is not running;
the question itself is not lost, the Catch-up panel lists it.

**Rules:**

- The moon is the sleeping pane's own (`MoonIcon`), in idle's dimmed tone
  (`--muted-2`), where the state mark would be. Its tooltip and spoken label:
  "Asleep to save memory. Open it to wake it." The line says "asleep" and
  how long it has slept, in place of "idle · Stopped to save memory…"; a note
  the agent left itself still shows.
- Asleep wins: a sleeping agent's line shows the moon and "asleep" whatever
  its last report said (a question left open, a finished turn not opened yet,
  nothing). It never shows needs you's red mark, word or colour, nor done's
  check. `agentLineMark` and `agentRailState` in `src/shared/agent-status.ts`
  hold the rule; everything in the rail derives from them.
- A workspace, worktree or project row never counts a sleeper: no "1 needs
  you", no "1 done", no red dot because of it. It shows the moon while every
  agent in it sleeps, otherwise what its most urgent awake agent says (needs
  you, working, done, idle). In the rail's order a sleeper sits with the idle
  agents, after the awake ones. A project row folded or open reads its whole
  family, so a collapsed workspace follows the same rule.
- On a project row the moon sits in the line under the name, as "asleep",
  after anything an awake agent or a task needs or finished. It never counts
  agents.
- In the Agents view a sleeper is a quiet row with the moon before its time,
  never "Input", and sits with the finished rows, not under Needs you; the
  Agents switch's needs-you badge does not count it. Its card keeps the open
  question as its message.
- The Catch-up panel does not change: the question stays listed there until
  the user answers or takes it off. Chimes, notifications and toasts do not
  change either.
- Waking it (opening it, Resume, Enter in its pane) brings its real state
  back: a question still open needs you again, timed from when it asked.
- One source: the pane's hibernation in the renderer's layout, which the
  board's card already carries (`sleeping`). An agent's line keeps its own
  state; the rail reads it through one rule in `agent-status.ts`
  (`agentLineMark`, `agentRailState`). Source Control's lanes keep their
  words and their order, by each agent's own state (`buildRailFamily` with
  order `own-state`): a lane whose sleeper still has a question open leads
  with it and holds Merge back. One thing does change there: while the agent
  sleeps, its time is how long it has slept (the line's one time, which the
  rail's moon needs), not how long its question has waited; lanes that tie
  on urgency are ordered by that time.
- A merged pull request does not settle a sleeper whose question is still
  open in the Agents view (`settlesOnMerge`), although it sits with the
  finished ones while it sleeps: the question is there when it wakes.

## Session names in the Agents list (2026-12)

**Chosen:** a row in the rail's Agents list says which session it is and
what it is up to. The owner, 2026-12-03: "we need a better way to go trought
here like I have no idea which one I which here". Before, the bold line of an
awake agent was the first words of the last prompt, cut off, or the tab's
default name ("terminals"), and the line under it only the branch. This is
part 2 of 3: numbered pins and the shortcut, and the lanes look, are their
own changes; this one only changes which text a row shows.

**The name** (the bold line) is the first of these that exists:

1. the user's rename of the row (Rename in the row's menu);
2. the name of a tab that holds this agent alone, when it is not a default
   name (a session started with a title gets its tab named after it);
3. the user's rename inside the agent program (Claude Code's `/rename`,
   Pi's session name);
4. the title the program gave the conversation (Claude Code's generated
   title, Codex's thread title when its session record has one);
5. the agent's own rail note (`codara_workspace_status`);
6. the latest prompt, then a named tab shared with other agents, then the
   tab's title or the agent's name: what the row showed before.

A tab's default name ("terminals", "split", "zsh", "Claude Code") is used
only when nothing above exists. Grok and Antigravity give their
conversations a title too, but Studio learns which conversation a pane holds
only when it sleeps; awake, their rows use the note and the prompt.

- **No flicker.** A held name gives way only to a source as good or better:
  a newer title from the same source replaces it, a worse one never does (a
  cleared note leaves its text; a new prompt does not replace the program's
  title). A new session in the pane starts over, and so does a new
  conversation in the same agent (`/clear`, `/resume`); a tab's name is let
  go once the tab no longer names it (renamed, or a second agent joined it).
- **The right conversation** (`agent-pane-conversation.ts`). A pane's
  session record counts only for the agent now in it: not one that ended
  or predates it, not a `claude -p` the agent runs inside its turn (Claude
  changes conversation only on `/clear` or `/resume`, between turns), not
  the previous Pi's session that Pi's tracker marks live again until the new
  Pi has its own. When unsure, the row has no program title.
- A note written before the agent now in the pane started, or before its
  `/clear` or `/resume`, belongs to an earlier conversation and is ignored. A
  note that is the name is not said again on the line under it.
- **One name everywhere.** The jump palette lists the agent as "Claude Code
  · <name>", the same name and rename; the rail's agent lines pass it on as
  the task.

**The line under the name** says what the session waits for or does, from
what Studio already knows; nothing calls a model:

- Needs you: "Asks:" in Input's colour (`--warn`), then the question it asked
  (also the row's tooltip, as before).
- Working: "Working:" in Working's colour (`--info`), then its rail note, else
  the step or tool it reports.
- Done, failed or asleep: the last thing it reported, plain. A sleeper's open
  question is said plain too: asleep wins. Since the state lanes
  (2026-12-03) the "Asks:" and "Working:" words are gone from the line (the
  lane's heading says it), and a row in Done is one line: the report is its
  tooltip.
- Nothing known: the branch, as before; the tooltip names the branch whenever
  the line shows something else.
- Long text is cut on a word with an ellipsis at the end; its start is never
  cut.

**Reading titles cheaply.** Main reads only a transcript's title records
(`readTranscriptTitles`, the sleep card's parsers, a bounded head and tail
the first time), once per conversation, then only the bytes appended since,
and only when the agent moves (a turn starts or ends, it asks, a session
starts). The activity the view reads hands out what is cached. Nothing is
logged.

## Pinned sessions have numbers (2026-12)

The owner, 2026-12-03, about the rail's Agents list: "can we make it so I
can choose what session alt 1, alt 2, etc... opens please! a nice way to
select this this one is the third so it opens alt 3 something like that...
like if I have them liked or pinned idk". Of the mock-ups he picked, for
giving numbers, the right-click menu's Pin as with a 3 by 3 grid ("I think I
like this"), and the same day, after seeing it: "ok but also pin as works in
the worksapce no?"

**Chosen:** a pin is a number from 1 to 9, and Alt+N (Ctrl+N on macOS)
opens what holds N. One set of nine numbers, shared by sessions and
workspaces. Numbers instead of a pinned shelf or a strip of slots: the
number is the shortcut, so it shows where the eye already is (the row) and
needs no new place in the rail.

**Rules:**

- At most nine pins in all, each number held once, by a session or a
  workspace (`pins` in `src/shared/agent-inbox.ts`, under "session:",
  "pane:", "run:", "worktree:" or "workspace:" keys).
- The menu's Pin becomes Pin as; its grid replaces the menu's list in place,
  as Delete's confirmation does (no second floating panel, which a rail at
  the window's edge has no room for). A free number is plain. A taken one
  shows a short bar under it in its holder's workspace colour (muted when
  the workspace has none) and the holder's name as its tooltip; choosing it
  swaps: the holder takes the chooser's old number, or loses its pin when
  the chooser had none. A holder whose pane is closed gives the number up;
  one waiting in the saved layout of a workspace not opened since Studio
  started is not closed: it is shown, and it swaps. So does a Cora chat or
  a worktree's background agent that is not a row on the board.
  The chooser's own number is outlined. "Taken numbers swap" sits under the
  grid. A pinned row also gets Unpin.
- Keyboard in the grid: the arrows walk it (Up from the top row reaches
  back), Home and End, Enter, or the digit itself from anywhere in it. It
  opens on the row's own number, else the first free one.
- A pinned row shows its number as a small key cap in its workspace tile's
  place: `--panel-3` face, `--rule-strong` edge, mono digit in `--ink` (the
  lanes' raised cap, 2026-12-03; it was `--rule` and `--ink-dim`).
  The tile's colour tints only the cap's bottom edge, never a fill. Its
  tooltip names the real chord ("Alt+3 opens it", "⌃3 opens it" on macOS),
  and on a one-line row the workspace after it,
  or only "Pinned as 3" when the user gave those keys to something else.
- A workspace row in the Workspaces view has the same Pin as (and Unpin) in
  its menu, the same grid in place of the list, and the same key cap right
  after its name (after the branch on a worktree row): the name gives way,
  never the tab count or the hover actions, and the tile keeps the
  workspace's identity.
  There the cap is the quiet shared one (`--rule` edge, `--ink-dim` digit,
  15px); the raised cap is the Agents lanes' own.
- Pinned rows lead their own section, by number; nothing else moves.
- A session's number belongs to its conversation: the runtime and session id
  Studio holds for the pane (`agentSession`: Claude's forced id, Codex's
  discovered one, Pi's and Antigravity's tracked ones), kept as
  "session:<runtime>:<id>". A resume in a new pane or a wake keeps the
  number. A pane whose conversation Studio does not know (a plain shell, a
  Codex id not found yet) keeps it on "pane:<id>", and it moves onto the
  conversation once that is known. Cora chats and background agents keep
  their run or worktree key.
- Alt+N works from anywhere, the rail hidden or not: a session opens as a
  click on its row does (workspace, tab, pane focused), but a sleeping one
  shows its sleeping card and stays asleep; a workspace is selected as a
  click on its row does; one waiting in a workspace not opened yet opens
  that workspace on its pane. A number nobody holds switches to the
  workspace at that place in the rail, as these keys did before pins had
  numbers, so nobody's habit breaks on the day pins arrive; with no
  workspace there either it changes nothing and says how to give one. A
  number whose holder has closed says so. Like the workspace jump, it is
  off while a dialog is open and, outside macOS, while a full-screen
  terminal program has the keys.
- Jumping to workspace 1 to 9 by position stays, on the same keys with
  Shift (Alt+Shift+N; Ctrl+Shift+N on macOS). The reasons are in
  `workspace-jump-chords.ts`: Cmd+Shift+3/4/5 are macOS screenshots,
  Ctrl+Alt is AltGr on Windows, Alt+Shift alone switches the keyboard
  layout on release only. Someone who had bound that command keeps their
  keys; everyone else moves. Someone who had unbound it wanted nothing on
  those keys, so Alt+N starts unbound for them.
- Pins from before numbers (a time per pane) convert once: the nine most
  recent stay, numbered 1, 2, 3 and so on in the order they were pinned;
  older ones are unpinned (old pins outlived their panes, so the oldest are
  the likeliest dead). The numbers are saved as soon as they are made, so
  a later load never numbers them again.
- Undo of a settle never touches pins, so a number can never come back to
  two holders.

## Closing a working agent (2026-11)

**Chosen:** closing a terminal tab or pane whose agent is working asks first,
in a small centered dialog on a solid surface (`--panel`, `--rule`, a deep
shadow; the explorer's and the rail's confirm layout, no glass): "Close Claude
in api? It is still working and its work will stop." with Cancel and Close
(`spark-btn is-danger`). The owner asked for it on 2026-11-23, after Ctrl+W
closed an agent mid-turn without a word.

**Rules:**

- Working is what the tab chip, the Agents view and the rail's running count
  already read (`terminalAgentPlacement` over the pane's worker, then main's
  working flag): mid-turn, in the background, quiet, plus waiting for the
  user's answer ("It is waiting for your answer and its work will stop.").
  Idle, finished, starting and sleeping agents, plain shells and every other
  tab close at once, as before.
- Cancel has the focus; Escape and a click on the scrim cancel; Enter on a
  focused Close confirms; Tab stays on the two buttons.
- Every user close gesture asks: the shortcut, the tab's ×, middle click,
  Close other tabs, closing a split pane, closing a tab group and deleting a
  workspace. A bulk close asks once: "Close 2 working agents?" with one line
  per agent.
- Closes that are not the user's gesture never ask: an agent's `codara_tab`
  or `codara_terminal_close`, worktree removal, a shell that exits. Quit keeps
  its own native prompt for live work.
- No "don't ask again" and no setting.

## Worktree clean-up dialogs (2026-11)

**Chosen:** the agent's "Remove worktrees?", Clean up worktrees and the rail's
Clean up confirm sit on the solid reading surface (`.fb-solid`: `--panel`,
`--rule`, a deep shadow), never glass. The owner found the approval dialog
unreadable over a busy terminal ("why is it so transparent!"): even the read
tier of glass let the text behind show through.

Agent requests open in a compact panel at the top right. Leave the terminal
active. Minimize keeps the selection, and Escape only minimizes when focus
is inside the panel. On confirmation, fold the panel into a progress chip
immediately. Keep the result available until the user dismisses it.

**Rules:**

- A dialog that asks what to delete is read word by word over live
  terminals, so nothing behind it shows through, with glass on or off.
- A dialog focused by script keeps its shadow, not the focus ring; its
  controls show their own (`test-dialog-glass-surface.cjs`).

## Tooltips with shortcuts (2026-11-30)

**Chosen:** one shared tooltip for icon buttons: the control's name and, when
the control runs a command of the shortcuts registry, that command's keys as
small key caps ("Resume a session" Ctrl Shift H). Picked by the owner on 30
Nov 2026 from a drawing on the real window. It starts on the rail header, the
title bar and the tab strip.

**Why:** Studio has over 60 commands with shortcuts, but its icon buttons
carried a native title with a name only, so the keys were only found in the
shortcuts list. Naming them where the pointer already is teaches them.

**References:** Linear's desktop app as seen in a public video (ideas only:
the wait on the first tooltip, the instant ones after it, the keys beside the
name).

**Rules:**

- One system: a control opts in with `useTip(label, commandId)`
  (`components/tooltip/Tooltip.tsx`), which sets an empty `title` in place
  of its own and blocks an ancestor's (a tab's title behind its ×), so two
  tooltips never show. A plain name without keys uses the same tooltip.
- The keys come from the binding table by command id, with the user's
  rebinding and the platform's labels (Ctrl and Shift on Linux and Windows,
  the Mac symbols on macOS). No component types key text. An unbound command
  shows the name alone.
- The first tooltip waits 500 ms. While one is up, or within 300 ms of one
  going away, the next control shows at once; after that pause the wait
  applies again (`tooltip-timing.ts`, `test-tooltip-shortcuts.cjs`).
- It shows on hover and on keyboard focus, and goes on leave, a press or
  any key but a lone modifier (Escape included), a scroll under it, the
  window losing focus and its control leaving the page. It never takes a
  click (`pointer-events: none`) and stays inside the window: under the
  control, above it when the window ends first.
- It is decoration: the control keeps its `aria-label`, and
  `aria-keyshortcuts` carries the keys where a command has them.
- Motion is the app's `spark-fade-in` at `--motion-fast`, none with reduced
  motion. The surface is `--panel-2` with `--rule-strong`, and the caps are
  the app's `.spark-kbd`, smaller.

## Catch-up panel (2026-12)

**Studio Next, 13 Dec 2026**

Catch-up opens a brief for the focused session under Explorer. Where the
session stands comes first (27 Dec 2026, "Status first" below), with Your
move right under its name. The most recent request and progress follow,
with the newer section first. Expand either heading for earlier entries.
Checks from a structured report travel with that report. Counts show what
arrived between visits. Press a line to find its source in Chat or Terminal.
The status strip stays in view and Turn details opens the earlier thread.

A long turn can include several instructions and progress reports. Waiting for
the final answer hid that work. The brief reads the same local conversation as
Chat, follows native undo and keeps up to 40 short extracts. It consumes no
model tokens and never promotes progress to an open question. Where a harness
supplies only reports, those reports and the session pin still work.

Chat signals revisions as it reads. A visible working terminal checks every
six seconds. On focus, a sparse 4 MiB transcript tail can expand once to
24 MiB. Subsequent reads reuse the cached history as the file grows.
Turn the panel off under Settings, Sessions to stop recording.

**Earlier design decisions**

- The earlier three-group list (Needs you, You asked, Finished, Running, from
  30 Nov 2026 to 9 Dec 2026): it read as a report about the agents, not as
  the conversation with this one, and the same answer showed in two groups.
- Tab chips or a session picker, and a line about asks in other tabs: the
  panel is the tab in focus, nothing else.
- Buttons (Got it, Explain more, "N newer · show", Go to session) and a reply
  box: answering happens in the terminal, and a button beside a line was
  pressed when the line was meant to be read.
- Hover explanations: what a line says is on the line.
- Earlier, on 30 Nov 2026: a card over the pane, a list in the Agents tab, a
  bar or a line above the input, a tab of its own, and a list across all
  workspaces.

**Rules:**

- Status first (27 Dec 2026: the panel said what was said, "Resuming." under
  "resume!", not where things stood). On top, the session's name and state
  (Working, Needs you, Done, Answered, Failed, Asleep; the age ticks), then
  Your move, then up to three rows (`catch-up-status.ts`). **Now**, only while
  it works: the newer of its rail note from this stretch of work and the task
  its own list has in progress, else its live step. **Needs you**: what a
  blocked note says, else what the newest answer told the user to do ("Run it
  in your own terminal", "Tienes que reiniciar la app"), until they write
  again. What they may do ("if you want") is not it. **Left**: the
  open tasks of its own list (`src/main/pane-plan.ts` reads Claude Code's,
  Codex's and Grok's from the transcript), else its note's "left:" part, else
  a Left or Pendiente heading in its last report. A note, list or report from
  before the user's latest task does not count. With no source the row is
  absent: nothing is guessed. Nor does a row say that there is nothing (28 Dec
  2026: "Nothing right now" and "Nothing running" took lines from what there
  was to read); only a screen reader hears it.
- The heading is the name given to the agent (a rename in Studio or in the
  program), else the newest request that names a task with its other parts
  under it, else the tab's or the program's title, else the agent. A program
  titles a session once, from its first messages, and a tab opened by
  resuming a session keeps that title, so after days both name the wrong work:
  they come second, beside the agent and folder (28 Dec 2026). A request that only
  says go on ("resume!", "sigue") opens no entry of its own in the brief: what
  follows belongs to the request before it.
- Enough to read (user, 28 Dec 2026: "there is so little to read", everything
  cut short with half the panel empty). No line in the brief is cut with an
  ellipsis: it wraps, and what does not fit folds after a whole sentence or
  item and opens in place ("Show 4 more"). A panel at least 420px high shows
  more before it folds. The rules are in `src/shared/catch-up-brief.ts`.
  - A request reads from its start, past a greeting or a bare "yes". A later
    question never replaces it. Its numbered parts, list items or paragraphs
    follow, as typed, without "[Image #2]".
  - A message is its opening statement, then the points after it: its list
    items and the first sentences of its paragraphs. Courtesies ("Good
    question.", "Thanks, that's clear feedback, and you're right:") are
    dropped from the front. Test counts and other checks go under it, and
    lead only when they are all the message says or what was asked for.
  - While it works, the last few messages of the turn show with their points.
    An older request keeps one line for itself and one for its outcome.
- Filler (`src/shared/catch-up-filler.ts`, English and Spanish) is never a
  headline: the last useful update stays until a better one comes. A sentence
  is filler only when all of it is, so "Yes." and "It failed." always show.
- Pull requests of the session share one row, each with its state from the
  watcher the rail uses (`pullRequestWatchStore.ts`), whatever workspace it
  watches it for. One it saw merged is remembered after its worktree goes. A
  state it does not know is not shown, and the panel asks GitHub nothing.
- Up to three images of a turn show as previews, then "+N"; they open the
  Results drawer. They are read through `resultFile`, which only reads the
  session's own local files. Reports are still read on a press only.
- Turn details uses the agent's final report and the user's prompts (`src/shared/catch-up.ts`,
  `src/shared/catch-up-asked.ts`, `catch-up-thread.ts` in the panel's folder).
  The parser reads bold headings Changed, Verified, Still running and Need
  from you with numbered or bulleted items, other words for the same blocks
  (Summary, Open questions, In progress) and single `Still waiting:` lines. A
  message with no such block gives its first sentence as its result, and a
  closing question as an ask.
- Scope follows the focused session, including split panes and a switch
  between terminal and chat. Outside a session, **All sessions** shows one
  line per open session with news in this workspace. Open asks come first,
  followed by running work. Press a row to go to its session. With nothing
  to show, the panel collapses to its header.
- A session can pin one short decision, blocker, next step or snippet.
  Copy puts the displayed literal on the clipboard, or the note itself
  if there is no separate literal. Dismiss removes only that pin.
- In Turn details, every keyboard prompt in the pane opens an
  exchange (no line Studio typed, no session message, no slash command or
  shell line). Prompts sent before the answer are one question, drawn as one
  bubble with their paragraphs kept: Esc or Ctrl+C in between stops nothing
  in the panel, so there is no "Stopped" row. The turn's final message is the
  one answer, on the left, with a state label (Done, Answered, Working, Asked
  you, Failed) and its first sentence in bold as the verdict, then the rest
  of its opening paragraph and what follows (lists, tables, code) as
  Markdown, clamped to about six lines. An answer that opens with a section
  title ("**Changed**", "## Summary") takes its first line under that title
  as the verdict. Links in it open through the terminal's link menu and
  routing.
- A later end-of-turn message no prompt started (a wake-up after background
  work) adds an update to the newest answer (its first sentence), never a
  second bubble; at most five are kept. One that says nothing new (no result,
  or only that work started or goes on) only raises the "N quiet updates"
  count on the bottom line. With no exchange yet, a wake-up starts one with no
  prompt. Labels: Asked you while an ask from the newest answer is open,
  Failed when its newest line says something failed (not "no test failed"),
  Working while the agent works on the newest exchange (a working line that
  began before the answer came is that answer's turn, held by the rail, and
  does not count) or its newest line only says work goes on, Done when it
  says something was done (merged, released, fixed, renamed, ...), else
  Answered.
- Your move: one card per open ask, the question first, then the rest of the
  ask's own words, its options (at most four, then "+N more") and the agent's
  pick, and "asked 3 times since 2h ago" when asked again. A prompt the agent
  shows in its pane (a permission, a choice, trusting a folder) is a card
  too, for as long as it is up: it goes the moment the agent takes the
  answer and works again, ends its turn or its pane closes, not a minute
  later, and an alert for it he has not seen keeps the rail's needs you but
  not the card (9 Dec 2026: a trust question answered at once stayed a card,
  counted in the header, while the agent answered prompts). Cards share one
  scroll with the other entries. They come first in the brief and follow
  the newest exchange in Turn details. The header counts open questions.
- An ask stays open until it is settled (9 Dec 2026: agents reprinted every
  open ask in every message, 3.4 times per ask, because a report that left
  one out closed it). A report adds its asks and never closes one by leaving
  it out; a question asked again is one card. An ask closes when the agent
  writes `Withdrawn: <ask>` or `Answered: <ask>`, or
  when he writes in the pane. Only another wording of an ask is that ask. At
  most 20 asks per pane. The answer leaves its asks out: they are cards.
- Only what matters (owner, 3 Dec 2026): filler before an ask ("Still
  waiting:") is cut; a "Still waiting" line that repeats open asks adds no
  card; a line under Need from you that says nothing is needed is no ask; a
  message that says nothing came of the turn is no result.
- In the brief and in Turn details, when the user returns to the tab after more than 10
  minutes out of focus (another pane in front, or the window without focus),
  a box says "While you were away · 14 min" with at most five
  lines: the headlines the thread and the cards already show (an ask's
  question, an answer's or an update's first sentence) and results the agent
  named mid-turn, each with its mark (✓, ! or ?), an ask first, then a
  failure, then the newest. Only what came while he was away; nothing when
  nothing came. It is open by itself, and once closed it stays closed for
  that absence.
- New since you looked: one line, "New since you looked", before the first
  answer or update that came after he last had this tab in front
  (inside an older answer when only its updates are new). His own
  prompts are not news. It replaces Got it: nothing is marked by hand. When
  he last looked is saved per session in localStorage when the pane leaves the
  front or the window loses focus; never looked, no line. When what came is
  taller than the thread, it opens at that line instead of the bottom.
- A click, Enter or Space on a prompt, answer, update or ask looks for the
  full excerpt in the focused pane. A unique match in terminal scrollback
  gets one direct jump and a brief highlight. A visible line lights up in
  place. Chat uses the loaded messages, including folded updates.
- Full-screen agents keep their own history. Catch-up reads the visible
  screen and never sends wheel reports or keys to the program. If the
  words are missing or ambiguous, the pane stays where it is and the
  panel offers a history search. Links open separately and selecting text
  never triggers a jump.
- The bottom line: what still runs in this tab, the agent's live line with
  how long it has worked, else the one thing its last report says still
  runs, else "N things running in this tab", else nothing. Left out while
  the brief's own rows already say it.
- A thread stays still while the pointer or keyboard is in it. Switching
  sessions changes the panel immediately, even during a selection. One agent's
  live line changes at most once a minute (`throttleCatchUpLive`); a prompt
  in its pane shows and goes at once.
- A warm card marks Your move. Updates share one label and a neutral edge.
  A failure turns its own edge red. A copyable pin names the agent.
- Studio stores up to 20 exchanges and 40 brief extracts per session in `<codara home>/catch-up.json`.
  Closing a pane hides its entries. Resuming the same agent and session ID
  in this workspace restores recent exchanges, open asks and the pin.
  The previous process's activity ends with it. An unknown session ID,
  including Antigravity's `--continue`, cannot restore another pane's entries.
- On, a finished agent whose last report leaves a question open counts as
  Needs you in the Agents tab and on the rail, with that question as its
  line (`openQuestions` in `buildAgentBoard`), unless Codara put it to sleep.
- It is a section of the side panels like Workspaces, Source Control and
  Explorer: the header folds it, dragging the header moves it, and the line
  above it sets its height (at least 96px open, never leaving an open
  neighbour under 140px), saved with the panel layout.

## Soft depth, edge to edge (2026-11)

The December workspace and tab decision above supersedes the earlier rules
for the window edges, workspace rail and tab surfaces.

**Chosen:** the shapes and depth of "Soft depth" (look C of five, A to E,
rendered on a real window with made-up projects on 2026-11-30), without its
empty space, and with today's colours. Rounder corners; folders, the Source
Control lanes, settings cards and dialogs as soft surfaces; the focused pane
drawn with a half-strength outline and no glow; the active tab raised by a
soft drop. The neutral palette of look B became a theme of its own,
Graphite (Settings, Appearance, Theme, Dark). Of three variants for the
rail and Source Control (Raised, Soft outline, Tint), the owner picked
Raised: a group is a surface one step lighter than the panel with a very
soft shadow and no outline.

**Why:** soft depth was the favourite, but as drawn it set every area on a
darker backdrop with gaps, more padding and bigger text, which "adds a lot of
dead black space". What it did well was show at a glance which things belong
together. Look A's point, the same colours as today, was liked too, so the
workspace colours stay the default and the neutral palette is a choice.

**Rejected:**

- The darker backdrop, the gaps between areas, the 104 and 106 percent
  scaling, the extra padding and the bigger text of the soft depth draft.
- Groups darker than the panel. The first build sank folders and lanes
  toward black: "the colours are way to dark, it doesnt go well with this
  colour way".
- A card per lane: "to many small stuff are grouped together in the source
  control".
- The fin. On Raised, the checkout's accent stripe ran down the left edge of
  the lanes surface and bent around its rounded bottom corner, where the
  checkout is the last row: "I like b1 but I hate how this looks, like it
  make a fin looking thing there".
- A second theme system (a look switch beside the theme): Graphite is one
  more entry in the existing theme list.

**Rules:**

- No room is added. The window shows the same number of rail rows and of
  terminal rows and columns as before at the same size;
  `tests/e2e/look-soft-depth.spec.ts` measures both and fails on any loss.
  A seam that used to be a line keeps its 1px as a transparent border, so
  nothing moves.
- A group is lighter than the panel, never darker: `--group-surface` mixes
  the panel toward the ink on dark palettes and toward white on light ones,
  never toward black. Its edge is `--group-shadow`, a very soft drop; no
  outline. Inside a group on a dark palette the faintest grey,
  `--muted-2`, takes a lighter value so it clears 4.5:1.
- Few surfaces in a panel, not one per row. Source Control has two at most:
  one holding every lane as plain rows with `--group-hair` hairlines between
  them, one holding the branch line, the message box and the commit button
  (`.scm-own-commit`). Changes, History and the repository line stay flat on
  the panel. Each lane paints its own slice of the lanes surface, 4px in
  from the panel's edges so the text keeps its place; the first slice rounds
  the top and the last the bottom.
- A marker never bends around a corner. A status marker on a card (a
  toast's status, a failed automation result) is a short straight bar with
  round ends, inset from the edge and from the top and bottom: `.edge-mark`
  with `--mark-color`, `--mark-inset`, `--mark-width` and `--mark-left`. No
  inset left stripe on anything with rounded corners, in any row position.
- The current row in a list is shown by a tint, not a bar. This checkout's
  lane in Source Control gets `--accent-soft` 2px inside its row
  (`.lane-row.is-own::after`), the way the rail shows its selected row. The
  owner rejected the bar there on 30 Nov 2026 ("this looks weird tho", the
  bar squeezed between the edge and the chevron) and picked the tinted row
  from three rendered options (tinted row, edge line, tag only).
  Its hover, press and focus ring are drawn on that tint, not on the row's
  box around it: on 1 Dec 2026 a square focus ring around the rounded tint
  read as two boxes ("the outline doesnt match the thingy").
- The tokens: `--group-surface`, `--group-shadow`, `--group-hair`,
  `--group-veil` (the same step on a see-through surface: the session
  picker's list), `--raise-shadow` (the active tab), `--pane-focus-edge`,
  `--radius-dialog` (Settings, the session picker), `--st-card-shadow`
  (settings cards), `--mark-*`. Reuse them; do not add one-off fills.
- Graphite takes its cues from [Linear's desktop refresh](https://linear.app/now/behind-the-latest-design-refresh).
  It keeps both sidebars and the tab strip at the same size. A quiet
  shared surface and a tinted heading distinguish each workspace group.
  Source Control sits directly on the rail. A brighter neutral fill marks
  the selected workspace and active tab. A fine line connects grouped tabs.
  Indigo is the fixed `--theme-accent`. Folder icons, the working ring
  and the colour editor retain their workspace colours. Menus and
  dialogs keep their glass treatment.
  The Chrome-style strip uses a continuous background, short separators
  and a selected tab with curved feet. Keep close controls visible and
  hover tips text-only. Use one uninterrupted line per group, even as the
  selected tab lifts. Search includes folded tabs in this workspace.
  The terminal uses soft charcoal for both its text grid and gutters. Chat uses a darker
  canvas, with a brighter prompt and composer like the Codex desktop app.
- No text loses contrast against what it had. The pictures spec in the same
  file (run with `LOOK_SHOTS`) writes the close-ups, the hover and press
  states and a contrast list per set to compare.

## Room around text (2026-12)

**Chosen:** text keeps a fixed minimum of room from the inner edge of the
surface it sits on. 8px in rows, lanes, panels, menus, popovers and dialogs;
4px across inside chips, badges and key caps (their text box must stay
inside them top to bottom). Text that does not fit ends in an ellipsis; it
is never cut by an edge.

**Why:** the owner, on the Source Control lanes on 3 Dec 2026: "there is
something I see that in a lot of the design we like get too close to the
edge... I know I have seen this in other places". The lanes' "this checkout"
sat 2px from its tint and "no PR", the pull request mark, the size and the
file letters 4px from the surface. The numbers come from what the design
already does: measured over the main surfaces in both themes at the side
panels' smallest and default widths, rows keep 8px or more on the left
everywhere (most 10 to 16px), and chips keep 3 to 4px at the least, most 6px
or more. Only the lanes fell under them.

**Rules:**

- The edge is the surface's inside: inside its border and padding, and for a
  tint or band drawn by a `::before` or `::after`, inside that. A control
  that only shows its box on hover counts, since the box appears around the
  text.
- A count or badge on the right keeps its place; the room comes from the
  row's own padding, the same on every row of a list so the right column
  stays in line (the lanes use 10px: 8px inside this checkout's tint, which
  sits 2px in).
- In a flex row, whatever may run long gets `min-width: 0` and an ellipsis;
  a badge that gives way does too, after the text beside it.
- A single digit centred in a small round marker (the pull request steps) is
  a mark, like an icon, and needs no room.
- `tests/e2e/text-edge-insets.spec.ts` measures every visible text on the
  main surfaces, menus, palettes and Settings pages and fails on text closer
  than this or cut. It runs in CI (Linux, the E2E smoke step of
  `.github/workflows/ci-linux.yml`), so a pull request that brings text too
  close fails there. The three allowed cases (the Agents list and the
  Workspace rail while other branches rework them, and the step digits) are
  the `ALLOWED` list at the top of the spec, each with its reason.
  `TEXT_EDGE_SHOTS` and `TEXT_EDGE_REPORT` write the pictures and every gap.

## Jupyter file tabs (2026-12)

Follow [VS Code notebooks](https://code.visualstudio.com/docs/datascience/jupyter-notebooks)
for the cell layout and keyboard controls. Layout A was chosen on 20 December.
Show the selected cell with a slim accent rail and raised controls. Display
the latest execution time below code, excluding time spent approving it.
Use the Studio theme by default,
with Paper and Charcoal in View. Keep the run button and execution count in
the gutter, results below their input, and cell actions on hover or focus.
Render Markdown until editing starts. Opening a file only shows saved results.

## File view controls (2026-12)

Use Compact (C), chosen on 20 December. Mirror the viewer bar's icon style
and group the controls in a single inset surface. Show a raised icon and
label for the selected mode and icons for the others. Retain accessible
names, tooltips and focus outlines when only the icons fit.

## Viewer bar and View menu (2026-12)

**Chosen:** every file viewer gets one short bar and one menu. From the left:
what the file is (the Pages or Slide strip button and the page field, or its
facts), then at the right end the editing controls and the type's own switch
(Preview / Edit, Table / Source), one **zoom control** (minus, the level, plus), **Find** and **Full
screen** as icons, and **"..."**, which opens the **View menu** with
everything else the tab can do. The menu has no section titles, only lines
between its sections. The parts live in
`src/renderer/src/components/viewer-bar/` (`ViewerBar`, `ViewMenu`,
`menuModel`) and `components/zoom/ZoomControl`; a viewer hands its zoom and
tools up through `viewerControls` and the tab builds the menu.

**Why:** the first version (variant B, 2026-12-09) had a "100%" chip whose
click reset the zoom, with minus and plus in the menu. Reading a 244-page
PDF, the owner found it "does nothing" and "not very well designed": at 100%
a reset is a dead button, and 100% meant the pane's width in one type and
the file's own size in another.

**Rejected:** the reset chip; zoom rows in the menu (the bar has them); the
eye, the word "View" and an arrow for a menu that also copies and shares;
section titles; an accent colour on a control at rest.

**Rules it implies:**

- **100% is the file's own size** in every type: a PDF or Word page as
  printed, a slide 1280 px wide, an image's own pixels, text at its normal
  size. A file can still open fitted; the level then says **Fit**, and its
  tooltip and accessible name say which fit and percent ("Zoom Fit width,
  92%"). A fit that comes to exactly 100% says 100%.
- Pressing the level opens the list: the type's fits (Fit width, Whole page
  or Whole slide; Fit for an image or a board), then 50 to 200%, or the sizes
  the type has. What is shown is always in the list and ticked, a level
  between the usual ones too, so the button never looks dead. Ctrl 0 goes
  back to how the file opens.
- The bar stands on the file's own ground (`--bg`) with one hairline
  (`--rule`) under it, so an open tab runs into it. Its controls have no fill
  until pointed at, pressed or open.
- **Editing controls** are the same buttons in the same order in every type
  (`EditTools`): **Save**, only while there is something to save, so nothing
  else moves when it comes; Undo and Redo; then the type's own (B, I and U;
  a table's Filter; a notebook's Code, Text and Run All); then the switch.
  They are bar buttons: no viewer has a toolbar of its own. In a narrow pane
  Save loses its word first, then Undo, Redo and the styles go, and their
  keys still work. Save's key works in every view while Save shows, a preview
  too.
- **A file that changed on disk** under unsaved edits gets one strip under the
  bar in every type (`DiskConflict`): Reload from disk, or Keep my edits. No
  save writes over the other version until the person picks.
- Under 360 px the zoom's and the page field's step buttons go; the level,
  the field and every icon stay.
- Section order is fixed: for video and audio the playback sliders, then
  View, the type's section, Share, Tools. An empty section is not
  drawn. A type never reorders them.
- The same action has the same words and icon in every type (Word wrap,
  Full screen, Copy source, Copy path, Reveal in Finder / File
  Explorer / File Manager, Find, Reload, Developer tools).
- A row shows its keys right-aligned, one cap per key, only where those keys
  work in that tab today (F11 only in the code editor, no F12 for a file,
  no Ctrl R for an HTML file's page). A row carries its binding's chord, and the shortcuts
  table's helpers (`chordToDisplay`, `chordToAria`) give both the caps and
  the `aria-keyshortcuts` screen readers hear.
- A right end column holds a toggle's check mark and a sub-menu's arrow, so
  labels and keys line up across rows.
- A sub-menu opens to the left of the menu, level with its row ("..." sits at
  the pane's right end). When the pane leaves no room (480 px), it drops under
  its row, inside the menu. It stays inside the pane (`placeSubmenu`).
- A row that copies says "Copied" on the "..." button for a moment and to
  screen readers.
- A row that ran gives focus back to where it was before the menu opened
  (the editor, the page), so typing and the zoom keys keep landing there.
  Escape closes the menu (not full screen) and returns to "...". A zoom step
  or level picked with the mouse gives focus to the document, so the next
  zoom key zooms it and not the window; a step pressed from the keyboard
  keeps focus. A click elsewhere, another pane's "..."
  too, leaves focus where it lands. The menu closes when its tab is hidden
  (`shown`, which every viewer must pass).
- Menus are solid surfaces from the existing tokens and menu parts
  (`spark-menu`, `bp-menu`, `spark-kbd`); nothing here adds a colour.
- Rows are only actions the tab already has; a new action is its own
  decision, added to the type's section or Tools in this order.
- PDF and Word: **Whole page**, in the zoom list, fits the whole page in the
  pane (height and width, the pane's padding kept free), follows the pane as
  Fit width does, and shows the page being read from its top. A zoom step
  goes on from the level it gives. It rides on the tab's saved zoom
  (`page: true`; Fit width is `width: true`), so a tab or workspace switch
  and a restart keep it. Below 50% the zoom out stops at Whole page.
  `tests/e2e/viewer-bar-documents.spec.ts` runs it in the built app.
- **Copy text** heads Share on both, and Word adds **Copy as Markdown**
  under it; both sit above Copy path and say Copied as it does. Copy text is
  the whole document: a PDF's pages one blank line apart, a Word document's
  paragraphs one per line (bullets and numbers kept, a table's cells a tab
  apart). Copy as Markdown reads the .docx package itself, not the drawn
  pages: headings (from the style's name or outline level), bullet and
  numbered lists nested by level, tables with the first row as header, bold,
  italic and outside links; headers, footers, notes and pictures are left
  out. A document with no text (a scanned PDF, a Word file of pictures)
  leaves the clipboard as it was and the bar says No text to copy. The file
  is read again at each copy, so an open tab keeps no copy of its bytes.
  `scripts/test-document-text.cjs` checks both texts;
  `tests/e2e/viewer-bar-documents.spec.ts` runs the rows in the built app.
- **PDF pages** open fitted to the pane's width, never past 120%,
  so a letter page in a wide pane is not a poster; Fit width fills the pane. A page wider than page 1 is
  drawn smaller to fill the pane, and all pages share one centre. The **Pages** button
  at the bar's left (a PDF of two pages or more) shows a column beside them:
  small pictures of the pages, and the chapters of a file that has them. It
  is kept on the tab. A picture is drawn only near the view, one at a time,
  and freed when it leaves, so a long book costs what a few pages do. Links work: inside the document they scroll to their
  place, web and mail addresses open as any link does, other schemes are
  dead. A locked PDF asks for its password in the tab, says when it is wrong,
  and keeps it only while the tab shows the file. A changed file replaces the
  old pages in place, at the same scroll. Forms show their values, read only.
- **A file Studio cannot show** (old Office, OpenDocument, iWork, RTF, ZIP, a
  damaged PDF, deck or picture) gets one page (`file-preview/FileNotice.tsx`):
  its name, kind and size, one plain line, and one button. The button is Open
  in default app only for a type on that row's allow list; for any other it
  shows the file in the file manager.
- **Word: pages and Edit** (2026-12). The pages are white paper on the
  pane's own ground, in dark and light, with comments (a highlight, the note
  on hover) and tracked changes (green underlined, red struck) shown. They
  open at the page's own size, or at the pane's width when that is narrower. **Edit**
  on the bar is a toggle and off at first: a file opened to be read is never
  changed by a stray key. While on, **B**, **I** and **U** stand beside it, and
  **Save** shows only while there is something to save; nothing saves by
  itself. It edits text, those three styles and whole paragraphs, and it is
  meant to stay that small. A save writes back only the edited paragraphs;
  one that holds anything an edit could lose (a field, a picture, a note, a
  comment, a tracked change, a content control, an equation) is locked, and
  its tooltip says what it has. A file that is signed, protected or records
  changes stays read-only and says why. A file that changed on disk meanwhile
  gets the strip every type has, and unsaved edits come back with the tab. `scripts/test-docx-edit.cjs` proves the
  rest of the file stays byte for byte.
- `scripts/test-viewer-menu.cjs` checks the order, the placement and the
  rows of each type; `tests/e2e/viewer-bar-menu.spec.ts` proves every old
  action on Markdown, HTML and code tabs is in the bar or menu and works,
  and where focus lands, in one pane and in two.

### New rows for data and board tabs (2026-12, round 2, first cut)

**Chosen:** the first new actions in these menus, from the round 2 list the
owner approved ("yes looks good!"): **Copy as Markdown table** in Share on a
CSV table and a spreadsheet, **Freeze top row** in a spreadsheet's View, and
**Copy as Markdown** in a board's Share. The Markdown is built in
`viewer-bar/markdownCopy.ts`.

**Rules it implies:**

- A copy row is first in Share, before Copy path, and goes through the
  tab's copy (`FileTabBar.copyText`), so the View button says "Copied" as it
  does for Copy path.
- A table copy is the table as shown: a CSV table's shown columns, its
  search and its sort, and its header row (or the "Column A" names when the
  first row is not a header); a spreadsheet's current sheet, its first row
  as the header (a blank cell there is named by its column letter). A cell
  shows what it holds: a backslash, Markdown's marks (`` ` * _ [ ] ``), HTML's
  `< >` and a pipe are escaped, and a line break is `<br>`, so a cell stays
  one cell. Leading and trailing spaces are kept in the text, but every
  Markdown renderer drops them; that is accepted (no `&nbsp;`).
- A copy holds at most 1,000 rows and 500,000 characters. A table longer
  than that says "First 1,000 rows" on the row before it runs, and the copy
  ends with a line naming the rows it holds ("First 1,000 of 1,199 rows.").
- A board copy is an outline for agents: the title, the summary, then each
  card in reading order (top to bottom, then left to right) with its kind,
  its text and sources as paragraphs of its item, and the cards it links
  to (with the link's words). Cards with no link are listed too; a link to
  a missing card is left out. It copies the board as it is on screen,
  unsaved edits included.
- Freeze top row moves the sheet's first row into the fixed header, under
  the column letters, with a firmer line under it. A workbook opens with the
  panes it was saved with frozen. It is a
  toggle that keeps the menu open, has no keys, and is kept on the tab
  (`EditorViewState.freezeTopRow`), so it survives a tab switch, a
  workspace switch and a restart.
- `scripts/test-viewer-menu-copy.cjs` checks the copies and the rows;
  `tests/e2e/viewer-bar-data-copy.spec.ts` runs them in the built app and
  checks Freeze top row across a tab and a workspace switch.

### New rows: the code editor (2026-12-10)

**Chosen:** the first cut of new rows the owner approved for code and
text (the round 2 page, "yes looks good!"). Wherever the code editor is on
screen in a tab with the bar (a code or text file, and Markdown or HTML in
Edit), the bar adds the zoom control, which sizes the
editor's text (100% is its 13 px); **Full screen** on F11; **Copy
source** in Share; **Go to line** in Tools on Ctrl G.

**Why:** the text was fixed at 13 px and only the whole window zoomed; code
had no full screen while every other viewer had one; copying a file meant
select all; CodeMirror's Go to line was bound to a chord nobody knew.

**Rules it implies:**

- The text size is kept per tab (`EditorTab.view.editorZoom`, beside the
  preview's `zoom`), so it is back after a tab or workspace switch and a
  restart. Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+wheel size the text only while
  focus is in the editor; with focus elsewhere they zoom the window as
  before (`zoom-router`).
- F11 and Ctrl G are the editor's own keys (its keymap), so they act only
  in the focused editor: a terminal keeps Ctrl G (an agent CLI's external
  editor) and both keys, a browser tab keeps F11. Ctrl G sits above the
  find bar's Ctrl G (find next on Windows and Linux, where F3 and Enter
  still do it); on a Mac Cmd G stays find next.
- In the editor's full screen, Escape stays the editor's (Vim, find,
  completion, the Go to line field) and F11 leaves; its row shows F11 both
  ways. A preview's full screen still leaves on Escape.
- Go to line asks in CodeMirror's own dialog under the text, drawn with the
  find bar's field and button tokens.
- `tests/e2e/viewer-code-rows.spec.ts` proves each row, the level through
  tab and workspace switches, the window's own zoom keys, and that a
  terminal still receives Ctrl G and F11.

### New rows: the Markdown preview (2026-12-10)

**Chosen:** the Markdown rows of the same first cut. **Outline** in View
(the preview only): the headings of the rendered document as a list beside
the text; a click scrolls to one, and the one at the top of the view is
marked. **Copy as rich text** in Share (any Markdown tab): the rendered
document as HTML for mail and documents.

**Why:** a long document had no map and no way to jump; pasting a Markdown
file into mail gave its raw marks.

**Rules it implies:**

- Outline is kept per tab (`EditorTab.view.outline`), so it is back after a
  tab or workspace switch and a restart; it has no key.
- Its list is read from the rendered headings (h1 to h6, so headings in raw
  HTML count too) and read again when the text changes. The read is a
  passive effect: when a tab comes back from another workspace, React
  re-attaches the text's ref after the outline's layout effects.
- The outline uses the preview's tokens only (`--rule-soft`, `--panel-2`,
  `--accent-soft`, `--accent-text`, `--focus-ring`); the current heading is
  `aria-current="location"`.
- Copy as rich text renders with the preview's plugins and sanitizer, with no
  page styles (mail and documents bring their own), and puts the Markdown
  source beside it as the plain text; where the clipboard takes no HTML it
  copies the source alone. Diagrams stay as their source and local images
  keep their relative paths.
- `tests/e2e/viewer-markdown-rows.spec.ts` proves both rows, the outline
  through tab and workspace switches, and the clipboard's HTML and text.

### New rows on images, video and audio (2026-12)

The first cut of new rows the owner approved on the round 2 page ("yes
looks good!").

- Image: **Background** in View, after Actual pixels, a sub-menu of
  Checkerboard (the default, as before), Light (white) and Dark (black), so
  a transparent picture can be judged on the page it will sit on. These two
  are the picture's ground, not the app's: they stay white and black in
  either theme, and only the image's own box takes them.
- Image: **Copy image** first in Share: the picture itself as a PNG (drawn
  from the file's bytes, so a remote file copies too), and View says
  "Copied" with a check mark, or "Copy failed" without one, through the
  tab's one notice as the other copies do; a copy still running after
  0.4 s, or at once a picture over 10 megapixels, says "Copying..." there
  until its result replaces it (a 39-megapixel PNG takes 1.2 to 3.4 s).
  A PNG goes on as its own bytes;
  a picture of any type over 40 megapixels is refused, before its file is
  read, rather than stall the app. Off until the image has loaded.
- Video and audio: **Speed** (a sub-menu of 0.5× to 2×, the value shown on
  the row and on the speed chip) and **Loop** (a toggle) in Playback, after
  the volume. A speed set in the player's own menu or by the chip is the
  same speed, and is kept the same way.
- What these rows set rides on the tab's view record (`EditorViewState.media`
  in `tabs/editorView.ts`), as the zoom does: it is still set after the tab
  is left and after a workspace switch, which unmount the viewer. A file
  opened in another tab starts with the defaults.
- `tests/e2e/viewer-media-rows.spec.ts` proves each row in the built app,
  the clipboard's picture included, and that it is kept.

### Slides, first new rows (2026-12-10)

The owner said "yes looks good!" to the page of new rows; a slides tab gets its first cut of them
(`viewer-bar/slidesMenus.tsx`).

- **Slide strip** (the button at the bar's left): small slides beside one large slide, in
  place of the long column. A click, the arrow keys, Page Up and Down, Home
  and End pick the slide, and the page field follows it (typing in the field
  picks too). It opens on the slide being read; turned off, the column comes
  back on the slide picked. The large slide is the deck's own drawing with
  the others hidden, so Find and the zoom work on it unchanged.
- **Whole slide**, in the zoom list: PDF's and Word's Whole page under a
  slide's name, one fit model for the three. It fits the whole slide in the
  pane, not only its width, and shows the slide being read from its top.
- A new **Present** section (the type's own section, between View and
  Share), **From the start**, F5: the slides full screen, one at a time,
  over the whole window. The arrows, Space, Enter and a click go on;
  Backspace and a right click go back. Escape leaves, and the tab is as it
  was (layout, zoom, its own full screen) on the slide the show ended on, as
  PowerPoint does. F5 is bound by the deck itself, on its own keydown, so it
  runs only while a slides tab has focus and never takes the key from a
  terminal, an editor or the browser pane; the menu shows it because it is
  really bound, and shows no key once the shortcuts table binds F5 to a
  command (the app then takes it first). The deck follows the show, so a
  show whose tab leaves the front (the next tab, a workspace switch, a file
  an agent opens) ends with the deck on the slide shown, and a reload of the
  file keeps the slide.
- Share, **Copy text**: every slide's text, slide by slide ("Slide 1", then
  its paragraphs; a table row as `a | b`; chart labels left out), with
  "Copied" on View, or "No text to copy" and no check mark for a deck with
  no text, the clipboard left as it was (as a PDF's Copy text does).
- Whole slide rides on the tab's saved zoom (`page: true`), as Whole page
  does; the strip and the slide picked in it ride on the tab beside it
  (`EditorViewState.slides`: a strip is not a zoom). A tab switch, a
  workspace switch or a restart brings both back.
- pptx-preview knows no inherited bullets or body sizes, Latin fonts, default
  chart colours or default table style. `file-preview/pptxRepair.ts` writes
  them into a copy of the deck in memory before it draws; the file is never
  changed. A chart it cannot draw (radar, scatter, mixed types) says so in its
  place. `tests/e2e/viewer-work-files.spec.ts` runs it, and the PDF rules above.
- `scripts/test-viewer-menu-slides.cjs` checks the rows, the two fits, the
  strip's keys and what is saved; `tests/e2e/viewer-bar-slides.spec.ts`
  runs each row in the built app, through a workspace and a tab switch.

### Open in default app (2026-12-10)

**Chosen:** one row in Share on Markdown, code and text, PDF, CSV,
spreadsheet, Word, slides, image, video and audio (round 2, "yes looks
good!"), between Copy path and the reveal row on all ten. It opens the
tab's file in the system's app for its type. No key, chooser or setting.

**Rules it implies:**

- Opening a file runs whatever is registered for its type, and an agent
  can write any file into a workspace, so a click must never run a program
  or a script. The check is in main (`src/main/open-in-app.ts`), never
  only in the renderer.
- The types are an allow list in one shared table
  (`src/shared/open-in-app.ts`), read by the renderer to show the row and
  by main before opening: the previewers' picture, PDF, video, sound and
  Office types less those that carry macros (.docm, .xlsm, .pptm, ...)
  and the slide show .ppsx, and text and source types.
- Source types: one is on the list only when no common system or
  installer registers it to run on a double-click. So .ts, .rs, .go, .c,
  .java, .kt, .swift, .cs, .sql, .css and .txt, .md, .json, .yaml, .csv
  are on it; .py (the Python launcher on Windows), .js (Windows Script
  Host), .rb, .pl, .php, .ps1, .sh, every program type, HTML, SVG and XML
  (a browser runs their scripts) and a name with no extension are not.
  When in doubt a type stays out: a missing row is fine, a started
  program is not.
- Main opens only an existing regular file of a listed type under its own
  name and under the file a link reaches (which is what opens), with no
  executable bit (not checked on Windows) and first bytes that are not a
  program or a script (`#!`, Windows, ELF, Mach-O), nor an old binary
  Office file or RTF (Office opens those by content, macros included); a
  .docx, .xlsx or .pptx must be a zip, and a .csv or .tsv must not start
  with "ID" (Excel reads that as SYLK, which can carry macros, so a table
  whose first header is "ID" is refused too). A Windows name ending in a dot or
  a space or naming a stream, a network path (asked or reached through a
  link) and a path the app may not read are refused.
- Known limit: a macOS per-file "open with" attribute
  (`com.apple.LaunchServices.OpenWith`) is not checked; git does not keep
  it, and an agent that could set it can already run code.
- Known limit: a .csv cell holding a DDE formula (`=cmd|' /c calc'!A0`)
  can start a program from Excel, behind Excel's own prompts. Catching it
  needs the whole file read, not its first bytes; dropping .csv from the
  list is the owner's call.
- A refusal says why on View: "Not opened: could run code", "File not
  found", "No app for this file type".
- Not on HTML (it has Open in browser), a board, the browser pane or an
  SSH file.
- `scripts/test-open-in-app.cjs` tries the script and program types and
  the cases above; `tests/e2e/viewer-open-in-app.spec.ts` clicks the row
  on the ten types with the system's open call replaced.

### Remember the view per file (2026-12-10)

**Chosen:** two rows in Settings, Editor, a new **Opening files** section,
from the round 2 list the owner approved ("yes looks good!"). **Remember
the view per file** (on by default): a file whose tab was closed opens
again with the view it was left with, in the same workspace, another one
or after a restart. **Markdown and HTML open in** Automatic, Preview or
Edit: the first open of a file, or every open when remembering is off.
Automatic is what the app did before (Markdown in Edit, HTML and SVG in
Preview), so nothing changes until someone picks.

**Why:** the owner read a Markdown file in Preview, zoomed, and found it
back in Edit at 100% (2026-12-09). The view already rode on the tab, so a
tab and workspace switch kept it; a closed tab took it away.

**Rules it implies:**

- What is remembered is the tab's whole record (`EditorTab.view`, through
  `sanitizeEditorView`): mode, zoom, View toggles such as Freeze top row,
  and where each surface was scrolled. A field a viewer adds to that record
  is remembered with it, with no change to the store. It never holds what
  the file contains.
- The scroll is remembered too, as an editor keeps it: the file is the same
  file, and the restore already lands by proportion when its length
  changed. A link to a line still wins over it.
- It covers every file type with a saved view, since they all keep it on
  the editor tab: Markdown, HTML, SVG, code and text, CSV, PDF, Word,
  slides, spreadsheets and images. Video and audio keep none.
- A new tab, or a preview tab taken over for the file, starts with the
  file's record; a tab already open keeps its own. A tab that closes, or a
  preview tab taken over for another file, hands its record to the store
  even when nothing changed since (a tab set before this setting existed).
- A record with no mode follows **Markdown and HTML open in** as it is
  now: a file read in the mode it opened in, without touching the mode
  button, keeps no mode of its own. Each pane gets the choice from the
  window, already loaded, so a file never shows the other mode first.
- The store is one list in `localStorage` (`spark.fileViews`), beside the
  tab layouts, for every workspace (`tabs/fileViews.ts`). It keeps 500
  files; the one set longest ago goes first. A file over SSH keeps its host
  in its path, so it never shares a local file's record.
- Off, nothing is read or written, and what was remembered is dropped. A
  tab still keeps its own view through switches and a restart.
- `scripts/test-file-views.cjs` checks the store and the preferences;
  `scripts/test-editor-open-mode-ui.cjs` that a new pane opens straight in
  the chosen mode; `tests/e2e/file-views-remembered.spec.ts` runs it in the
  built app.

### Browser default zoom (2026-12, round 2)

**Chosen:** two rows in Settings, Browser, Zoom, from the round 2 list the
owner approved ("yes looks good!"): **Default zoom** (90%, 100%, 110% or
125%; 100% unless changed) and **A zoom applies to** (This tab, the
default, or The whole site).

**Why:** the owner asked what to do "when in a browser what if I want to
zoom in", and for a few more settings. A browser has both: a default page
zoom, and a zoom that sticks to the site.

**Rules it implies:**

- A new browser tab opens at the default level. A tab saves the level it
  opened at with its record, 100% too, so an open tab keeps its level when
  the default changes; only a tab with none saved opens at it.
- A reset goes to the default level, not to 100%, as Ctrl+0 does in a
  browser. The zoom list offers that level beside the usual ones.
- With the whole site, the level belongs to the page's site, keyed as
  Chromium keys its own zoom (the session and the host), so the app's level
  and Chromium's never disagree. A level set there is the level of every
  tab on that site, the next visit and after a restart; a site with none
  of its own shows the default, and a reset forgets the site's level.
  Switching to the whole site moves open tabs to their site's level.
- The per-site levels hold only the site key and the level, at most 200
  sites (the one set longest ago goes first). A logged-out tab's session
  lives in memory, so its levels last for the run only.
- An HTML file tab keeps its own zoom, which resets to 100%: these
  settings are the browser's.
- An agent's screenshot and pointer input already scale by the page's zoom
  (`preview-input.ts`, `preview-target.ts`), so a default other than 100%
  shifts neither; `tests/e2e/browser-default-zoom.spec.ts` checks both at
  110%, and the levels, reset and both scopes across two tabs and a
  restart; `scripts/test-browser-default-zoom.cjs` checks the pure parts.

### HTML files at phone, tablet and desktop widths (2026-12-10)

**Chosen:** from the round 2 list the owner approved ("yes looks good!"),
an HTML file's View menu in Preview gets **Phone, tablet and desktop** in
its View section, above Full screen: the browser pane's row, with its
words and icon, and its sizes view (`Preview/capture/ResponsiveView`)
mounted over the page as the browser pane mounts it. Choosing it again, the
view's close button or Escape in the view goes back to the plain preview.

**Rejected:** a second sizes view for files; custom widths, device names,
rotate or a key for this row (none is bound, so none is shown).

**Rules it implies:**

- One sizes view for both. It takes a URL, so the file's own `file://`
  address (with the preview's change stamp) is all it needs; the view
  itself did not change. The sizes, their editor and the light or dark
  switch are the same ones the browser pane uses and keeps.
- No more rights than the preview: each size is a webview guest like the
  preview's own (context isolation, no preload, no popups, the default
  session), and the window's attach guard strips Node and any preload from
  both. A link followed in one size takes the others with it; the tab
  stays on the file.
- As in the browser pane, the page under the view stays loaded and the
  zoom control keeps working on it; the sizes are not zoomed.
- It is kept per tab (`EditorViewState.responsive`, only true is kept), so
  a tab switch, a workspace switch and a restart keep it, and with Remember
  the view per file it comes back when the file opens again. Edit has no
  row; back in Preview, the sizes are back. A tab off screen runs no sizes.
- A page over SSH has no preview, so no row.
- `scripts/test-viewer-menu.cjs` checks the row and its words against the
  browser pane's; `scripts/test-editor-view.cjs` and
  `scripts/test-file-views.cjs` the saved field;
  `tests/e2e/viewer-html-sizes.spec.ts` runs it in the built app.

## New workspace

Keep optional project setup in the existing + menu. Use one local folder
action and a searchable list of names with a quiet type label. Reserve
paths and memory details for the selected project. Keep the system folder
chooser one click away for people without a catalog. In Explorer, a cloud
and a small availability dot identify shared documents. Show one tree per
destination and keep unrelated attachments separate.

## GitHub README (2026-12-22)

Use the centered introduction (A) with the Studio website's Graphite mark,
headline and agent list. Keep the download, demo and Linux build links above
the first screenshot. Let GitHub set the text and background colors in both
themes. Use real Studio screenshots with sample projects.

## Desktop icon (2026-12-21)

Graphite (option A) keeps the original Codara double C. The silver finish
and charcoal tile follow Studio's Graphite theme. Use the same artwork for
the app, window and favicon. Keep the separate tray mark transparent so
the macOS template icon follows the letter contours.

## Usage details (2026-12-21)

The page is one dashboard that can be read without opening anything: three
cards, in the same order for a day and for a range. The owner asked for no
expand and collapse boxes on it ("like a notebook"). T3 Code's usage page was
the reference for hierarchy: one large total beside the chart.

- **Total.** One large figure, the total in the chosen unit, with each
  agent's share under it. That list is also the chart's key. A few smaller
  figures and the token mix sit below.
- **Limits.** Every window each plan reported, one bar per account, with the
  percent used and the time to its reset in the bar. No length is assumed: a plan
  may have only a weekly or a 30-day limit. Accounts are never added up. The
  fill is the agent's color, so a nearly used up limit gets an outline.
- **Breakdown.** Models, projects, days or sessions.

Label API equivalents separately from plan charges, and distinguish missing
prices from zero. The folders read are a tooltip on the scan time. A history
that could not be read in full gets a line at the end, and only then.

## A day of usage by the hour (2026-12-27)

Today comes first in the range switch. Any other day opens from its bar in the
daily chart, its row in the Day table or the date field, and Back to the range
is always beside it.

- Tokens and limits share one hour axis but never one plot: nobody publishes
  how tokens turn into percent. Each plan gets its own small plot with
  every window it has: the shortest in the agent's color, a second in ink,
  further ones dashed. The hours are named once, under the last plot.
- Hatching means "used elsewhere", with a bold number under it. It is a
  texture, not a color, because every color here already names an agent.
- Say only what is known. A rise beside local use is never split. A single
  point is never marked. Hours without readings stay empty, and a rise seen
  after them covers them all.
- A line per plan above the plots says what moved, and one line under them
  explains the hatching when there is any. The tooltip holds an hour's
  details, and arrow keys read the same out.

## First account (2026-12-27)

Use the one-list layout (A) in Settings > Accounts. Each row pairs the
agent’s mark and name with the account it uses. Choosing a row opens just
that sign-in. Keep other providers and settings folded until requested,
including by Settings search. Show existing accounts, local login offers
and account read failures on the full management page. Keep guided onboarding
focused on Claude and ChatGPT, plus Grok and Google once their agents are
installed.

## Installing an agent (2026-12-27)

One row, `AgentInstall`, wherever an agent can be missing: the guide,
Settings > Accounts and New session. It shows the mark, the name, its state and one
line about the agent, with a single action at the end. Review, progress and
failure open inside the row, so the list never jumps to a separate panel.

- Install always opens a review with the exact command and its source. Only
  Install now runs it. Retry goes through the same review.
- Progress is a sentence and a moving bar. Installer output stays behind
  Details. A failure says what to do next, beside Retry and Official guide.
- An installed agent's button is its next step: Sign in, or Start.
- An agent that is there but fails its version check says Not starting and
  where it is, with the official guide and no Install.
- Pi and Oh My Pi stay folded under "Optional: more agents" in the guide.

## Connected accounts (2026-12-27)

Use option C after the first connection. Each agent has an icon tab with
its account count when there is more than one. Show the active account and
its reported limits first. Keep other accounts compact with Switch and a
menu for usage and management. Add account starts with the selected agent.
Antigravity and Pi have separate Google sign-ins.
