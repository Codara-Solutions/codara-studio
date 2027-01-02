# MCP tools

Codara Studio ships one MCP server, `codara-studio`, that lets agents use the
app: drive the built-in browser, open and read terminals, edit a chat's board,
and, for Cora, run workers. This page explains
who gets the server, which tool set each kind of agent sees, and what every
tool does. The tool definitions are the source of truth: browser tools live
in per-area modules under `resources/codara-studio-mcp/tools/`, the rest in
`resources/codara-studio-mcp/server.js`. The Capability Center reads the
server's own manifest (`toolManifest()`), so it never lists a stale set.
Update this page when a tool is added or renamed.

Adding a browser tool means adding an entry to a module in `tools/` (the
contract is at the top of `tools/index.cjs`) and a handler to the matching
table in `src/main/preview-tools/`. Every session re-sends the tool list on
each request, so each module declares a character `budget` and
`test-mcp-tool-manifest` caps their sum; it also fails when a tool that
changes the page is not fenced for read-only workers.

## Who gets it

- **Claude Code, Codex and Grok.** Every session Codara starts gets the
  server on its own command line (`claude --mcp-config`, `codex -c
  mcp_servers.codara-studio=...`, a managed Grok home's private config), so the
  CLIs' own configs are not changed. Each CLI has its own on/off switch in the
  Capability Center (the **Tools** button in the Cora composer), under Tools
  (MCP servers). Only the opt-in **Codara tools in other apps** writes entries
  into `~/.claude.json`, `~/.codex/config.toml` and Grok's `config.toml`, so
  sessions started outside Codara get them too.
- **Cora and its Pi workers.** They load the same tools in-process, so there
  is nothing to install.
- **Agents without MCP support** (aider, opencode, amp, gemini, droid, a
  script). In any Codara terminal, `cora tool list` shows the tools,
  `cora tool help <name>` describes one, and `cora tool <name> '{"arg":1}'` or
  `--arg value` calls it. It loads the same server module, so the tool set,
  the caller's workspace and the results are those of an MCP call; images are
  saved to files and their paths printed.

Every runtime gets the same tool set for the same kind of session;
`test-agent-launch-integration` holds the Claude and Codex launches to the
same server command and environment.

**Startup flags** (Settings > Accounts) adds flags of your own to each Claude
Code, Codex, Grok, Pi or Antigravity (`agy`) launch from Codara, after
Codara's own, and nowhere else: they are kept in `<codara home>/agent-launch-args.json` and never written
into a CLI's config. A field takes flags only, quoted values allowed; shell
syntax (`;`, `|`, `$(...)`, backticks) and the flags Codara sets itself
(`--settings`, `--mcp-config`, `--resume` and the like, Codex's
`mcp_servers.codara-studio` and `notify` keys) are refused. **Connect to
Chrome** starts Claude Code with `--chrome`, its own link to your Chrome. Codex,
Grok and Pi have no such flag; they reach a browser through Codara's browser
tools and the Chrome extension. Antigravity takes only its interactive flags,
each value after `=` (`--mode=plan`, `--model=...`, `--sandbox`), since agy
reads a separate word as a subcommand. The flags reach a CLI typed in a zsh,
bash or PowerShell pane; a fish or cmd pane runs it without them.

The managed entries carry a version marker; when it changes, Codara rewrites
them on the next launch. The Codex entry also sets `tool_timeout_sec = 660`
and `startup_timeout_sec = 20`, because Codex gives up on a tool after 60
seconds by default and `codara_terminal_run` may wait up to ten minutes.

Every call is forwarded to the running app over its loopback socket. If the
app is closed, or a crash left a stale handshake behind, a tool returns a
"Codara appears to be offline" error instead of hanging. For the next 30
seconds a call no longer waits for the app to start, so an agent that retries
hears the answer at once; the first call after Codara is back works. A token
Codara no longer accepts reads as "Codara rejected this session's
credentials" rather than a bare HTTP 401.

## Protocol behavior

- `initialize` negotiates the protocol version (2025-06-18, 2025-03-26 or
  2024-11-05) and returns `instructions`: under 1,000 characters on where the
  agent runs, what the user sees and what to leave to them. How a tool works is
  in that tool's own description. `serverInfo.version`
  is the app version.
- Every tool carries annotations: a title, and `readOnlyHint`,
  `destructiveHint`, `idempotentHint` and `openWorldHint` where they apply, so
  clients can auto-approve reads and warn before destructive calls.
- Results are compact JSON. Errors are tool results with `isError: true` and a
  message saying what to do next; socket errors keep their code, for example
  `(Codara error -32003: not allowed for this agent)`.
- `notifications/cancelled` aborts the HTTP request behind a call (a long
  wait, a terminal run) and the call gets no reply. Long calls with a
  `progressToken` send a progress heartbeat every 10 seconds;
  `codara_preview_run` reports each step.
- A request body is limited to 64 KB, or 1 MB for board
  updates. The server refuses a larger call before sending it, and the socket
  answers an oversized one with a JSON-RPC error rather than a reset.
- Tools never take a `runId`. The chat comes from the environment Codara
  launched the agent with, and a call that names another run is refused.

## Tool sets

The server picks one tool set when it starts, from the `SPARK_MCP_MODE`
environment variable that Codara sets for the agent:

| Set | Who sees it | What it adds |
|---|---|---|
| `studio` (default) | Agents you run yourself in any terminal | Browser, terminals, sessions, `codara_tab`, `codara_device`, `codara_notify_user`, `codara_workspace_status`, `codara_workspace` in a Studio pane, the task list tools, `codara_session_search`, `codara_catch_up_read`, `codara_catch_up_pin`, `codara_open_file`, `codara_feedback_send` and the worktree tools. The board is available inside a Cora chat. |
| `execute` | A Cora chat that orchestrates work | `studio`, plus orchestration, the task list tools, `codara_session_search`, the worktree tools, `codara_open_file` and `codara_feedback_send` |

A Cora chat that answers directly, without workers, gets `studio` plus
`codara_remember`, `codara_open_file` and the worktree tools, with the board
read-only. Cora's chat workers and Talk chats do not get the worktree tools. Requests to
change the board therefore go to the
orchestrating chat, and a direct chat hands over to it when a follow-up needs
those tools. The board belongs to a chat, so its tools are only
listed when Codara started the agent for one (`SPARK_RUN_ID` is set); an
agent you run yourself does not see them, and a call without a chat fails
with "only works inside a Cora chat". When Cora works on an imported pull request from an
untrusted source, it only gets the orchestration tools that spawn, wait for,
and message workers, ask you, name the chat and complete the run: no browser,
terminal or memory tools.

Inside Cora's own runtime (Pi), the browser, terminal, board
and worktree tools start inactive in the orchestrating chat and are loaded on
demand with `codara_tools`, which also returns how to use them. A request that
plainly needs a family loads it on the first turn. This keeps every request
smaller. Cora and her workers also have `fetch_url`, which reads one web page
as text, next to `web_search` and the free `deep_search`.

## Browser

Tools for the built-in Chromium browser tabs (called "preview" in tool names).
In every set.

Browser tools work in the caller's workspace, even when you are looking at
another one. A Cora run uses its run's workspace and only the tabs it opened. A
Claude, Codex or other agent running in a Studio terminal uses the workspace of
that terminal: a navigate reuses only a tab that agent opened (or opens a new
background one), and other calls fall back to the user's tab in that workspace,
never a run's tab or another agent's. Only a caller outside every Studio
terminal, such as an agent started from another terminal app, works in the
workspace on screen.

| Tool | What it does |
|---|---|
| `codara_preview_list` | Lists the browser tabs in the workspace, with id, `link`, title, URL, tab group and which one is active. |
| `codara_preview_navigate` | Loads a URL (http, https or file) in a tab, creating one for the run if needed. `group` puts a tab it opens in a tab group; with `tabId` it moves that tab into the group, and `url` may then be left out. |
| `codara_preview_close` | Closes a browser tab: this session's own by default, or the `tabId` given. A `chrome:` tabId closes a Chrome tab an agent opened or the user shared. |
| `codara_preview_snapshot` | Reads the page as a compact outline with `@references` that other tools accept as selectors, link targets (`-> /path`) and names for icon-only links and buttons. It reads into open shadow roots and frames of the same site; a canvas, a frame of another site and a closed component show as a box with `at x,y WxH` to click by coordinates. Can return only what changed since a previous snapshot. |
| `codara_preview_click` | Clicks an `@reference` or CSS selector. Use `trusted: true`, coordinates or `mouseAction` for mouse input. A covered element is refused with the name of what covers it and its buttons. |
| `codara_preview_type` | Types into a field, or picks an option in a native dropdown by value or label. |
| `codara_preview_press_key` | Sends a key to the focused element or a selector. Focus the target first for chords like `Mod+K` or `trusted: true`. |
| `codara_preview_evaluate` | Runs JavaScript in the page and returns the result. |
| `codara_preview_wait_for` | Waits for page conditions: a selector (optionally only elements added since the last action), a URL, a committed navigation, load or network idle, a quiet DOM, or a finished dev-server hot update. A timeout says what it saw. |
| `codara_preview_find` | Finds elements by description ("the search button") and returns ranked `@references` with role, name and box. |
| `codara_preview_screenshot` | Captures the tab, the full page, one element or a zoomed region as a compact image (JPEG, quality 70, at most 1280 px wide unless asked otherwise), with the scale needed to turn image pixels into page coordinates. The image is also saved under Codara's workspace data folder and its `path` returned. |
| `codara_preview_compare` | Before/after visual diffs (save a named baseline, then get the percent changed, the changed regions as boxes and a highlighted image) and several screen sizes side by side in one image, in light, dark or both. |
| `codara_preview_record` | Records the tab to a GIF, or an MP4 or WebM video (nothing to install), for a pull request: call once to start, drive the flow, call with `stop: true` for the file's path. |
| `codara_preview_mouse` | Legacy alias for trusted mouse input. Use `codara_preview_click` with `trusted: true` or `mouseAction`. |
| `codara_preview_scroll` | Scrolls with a trusted mouse-wheel event. |
| `codara_preview_hover` | Moves the mouse over an element, triggering real hover styles and tooltips. |
| `codara_preview_drag` | Trusted drag from one point or element to another. |
| `codara_preview_key` | Legacy alias for trusted keyboard input. Use `codara_preview_press_key` with `trusted: true` or a chord such as `Mod+Shift+P`. |
| `codara_preview_dialog` | Lists the page's open alert, confirm, prompt and beforeunload dialogs, answers one, or sets the tab's policy for dialogs nobody answers. |
| `codara_preview_upload` | Sets the files of an `<input type=file>`. |
| `codara_preview_console` | Reads the tab's console messages, recorded since the tab opened, filtered by level. |
| `codara_preview_network` | Lists the tab's network requests, recorded since the tab opened, with filters; shows one request in full (headers, timings, initiator, body); exports HAR 1.2. |
| `codara_preview_emulate` | Emulates color scheme, reduced motion, network speed, CPU slowdown and a device (viewport, pixel ratio, mobile, touch, user agent) for one tab, until reset. |
| `codara_preview_storage` | Reads, sets and clears the tab's cookies, localStorage, sessionStorage, IndexedDB and Cache Storage; opens and discards a logged-out tab. |
| `codara_preview_resize` | Resizes the viewport, for example to test a mobile layout. |
| `codara_preview_audit` | Audits the page: `kind: "accessibility"` (axe-core) or `kind: "quality"` (performance, best-practice and SEO checks). |
| `codara_preview_performance` | Core Web Vitals, traced page loads and interactions, and memory with heap snapshots. |
| `codara_preview_inspect` | Describes one element (an `@reference`, a unique selector, or `x`,`y` in viewport CSS pixels) for editing it: selector, role, name and text, box model, the computed styles that matter, the CSS rules that set them with their stylesheet, the DOM path, the component names and the source file and line, and a cropped image (also saved as a file, its `path` returned). |
| `codara_preview_inbox` | Reads what the user queued for this agent from Codara (a git problem to fix): the text and any attached file paths. Read items are removed, except when a Cora run reads the workspace's items: those stay for the agent the user works with. |
| `codara_preview_run` | Runs a fixed list of the steps above in one call. |
| `codara_browser_use` | Runs JavaScript against a Playwright-style browser API in a persistent session, so one call can drive a whole flow, branch on what the page shows and return only what matters. Includes the tab's network log and DevTools protocol access. See [Code mode](#code-mode). |
| `codara_preview_chrome` | The user's own browser through the Codara extension: `status` (connected browsers and their shared `chrome:` tabs), `open` a URL in a new tab (in a Chrome tab group with `group`), `close` a tab an agent opened or the user shared, `activate` a shared tab. |

Every browser tool takes a `tabId`: a Codara tab's id as `codara_preview_list`
returns it (`preview:<id>` is accepted too), or `chrome:<tabId>` for a tab of
the user's own Chrome reached through the Codara extension (`firefox:<tabId>`
for a tab of their Firefox; either word finds the tab). Without a
`tabId` a call uses the caller's own Codara tab, never a Chrome tab, and an
imported pull request's run may not use Chrome tabs at all. Every result that
acted on one tab names it in a `tabId` field, so an agent that called without
one learns the id to pass next time. The user copies a tab's id from the tab
id button in the browser's address bar (its menu also copies the URL and who
drives the tab) or from the tab's context menu.

### Code mode

`codara_browser_use { code, timeoutMs?, reset? }` is the tool to reach for
when a task takes more than one or two browser actions. The agent writes a
few lines of JavaScript instead of one tool call per click:

```js
const tab = browser.tab();
await tab.goto("http://localhost:5173/login");
await tab.getByLabel("Email").fill("ana@example.com");
await tab.getByRole("button", { name: "Sign in" }).click();
await tab.waitFor({ text: "Welcome" });
return await tab.snapshot({ diff: true });
```

- Top-level `await`. Top-level `const`, `let`, `function` and `class`
  declarations stay defined for the agent's next call; redeclaring replaces
  them. The last expression (or a `return`) is the result: a string comes
  back as plain text, anything else as JSON, followed by the snippet's
  `console` lines and up to six screenshots as images.
- `browser.documentation()` returns the full API; the tool description only
  points at it. The API: `browser.tab(id?)` (this session's own tab, a listed
  one, or `chrome:<id>`), `browser.tabs()`, `browser.chrome.open/status`,
  `browser.call(tool, args)` for any other browser tool; on a tab `goto`,
  `snapshot`, `screenshot`, `evaluate`, `find`, `waitFor`, `keyboard`,
  `mouse`, `console`, `dialog`, and locators (`locator(css)`,
  `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`,
  `getByTestId`, `getByAltText`, `getByTitle`, `ref(@ref)`) with `click`,
  `fill`, `type`, `press`, `hover`, `check`, `selectOption`, `waitFor`,
  `count`, `nth`, `filter`, `textContent`, `inputValue`, `isVisible` and the
  rest of the usual Playwright reads. Locators are strict: an action on one
  that matches several elements fails and names them.
- `tab.network` reads the tab's requests: `list({ filter, type, status,
  failed })`, `get(id)` for headers, timings, initiator and bodies,
  `waitForResponse(urlPart | /re/)`, `har()` and `clear()`.
- `tab.cdp` speaks the DevTools protocol to the tab: `send(method, params)`,
  `on(events)` for a subscription read with `next({ filter, timeout })` or
  `take()` from a buffer of the latest 500 events, and
  `waitForEvent(name)`. An allowlist keeps it on the tab: Network, Page
  (http and https navigation, resources, layout, screenshots), Runtime, DOM,
  CSS, Accessibility, Overlay, Performance, Emulation, Log and a read-only
  Debugger that never pauses the page. Browser, Target, SystemInfo, IO,
  Storage, Input, Security, profile-wide cookies and cache, downloads, file
  inputs and request interception (Fetch) are refused with the reason.
  `Domain.enable` and `Domain.disable` are counted per caller, so Codara's
  console and network recorders keep running. In the user's Chrome the
  extension's own checks apply as well, cookie and authorization headers
  stay redacted, and script and DOM edits stay with `tab.evaluate`. [browser-code-mode.md](browser-code-mode.md#devtools-access)
  explains each refusal.
- Each browser call the snippet makes is an ordinary call of the matching
  tool, scoped to the caller's workspace, run or pane, with the same Chrome
  permission, block list and page-dialog handling. The snippet itself runs in
  a QuickJS sandbox thread with no file system, network, processes or host
  objects, a 64 MB heap, and an interrupt for a loop that never awaits (5 s).
- A session belongs to one agent session: a new agent, `reset: true`, the
  agent's exit or 20 idle minutes start over. A timeout (default 30 s, at
  most 110 s) stops the snippet and keeps the bindings; timers and calls a
  snippet leaves waiting never run. An imported pull request's run may not
  use it, and Cora's fenced workers treat it like `codara_preview_evaluate`
  and block it, DevTools commands included, when any other browser tool is
  blocked.

Design and measurements: [browser-code-mode.md](browser-code-mode.md).

### Where an element comes from

`codara_preview_inspect` names the source file, from the first of these that
answers: React's `_debugSource` (React 18 and
earlier), React 19 owner stacks mapped through the dev server's source maps,
Vue's component `__file`, Svelte's `__svelte_meta`, Angular's
`ng.getOwningComponent`, `data-*` attributes that dev plugins add
(react-dev-inspector, LocatorJS, `data-source`, `data-file`, `data-loc`),
and, when the page reports nothing, a search of the workspace for the
component name, the element's id, test id, label, text and classes (reported
as "likely" candidates). Positions in served code are mapped through the
script's source map, inline or fetched from the dev server.

### The user's own browser

With the Codara extension loaded in Chrome, Edge, Brave or another Chromium
browser and paired (Settings > Browser > Chrome extension, see
`extensions/chrome/README.md`), every tool above that takes a `tabId` also
works on a tab the user shared from the extension's popup: the snapshot's
`@references`, typing, trusted input, waits, screenshots, console, network
and resize behave as on a Codara tab, with the user's signed-in sessions.
`codara_preview_list` adds the shared tabs (`kind: "chrome"`) after Codara's
own. With two browsers paired, ids carry the browser:
`chrome:<linkId>/<tabId>`, or `firefox:<linkId>/<tabId>` for a Firefox tab.

- A tab that is not shared, a tab on the extension's blocked-sites list and
  browser pages are refused with a message saying why; so is navigating a
  shared tab to a blocked site.
- Cookie and site-storage reads through the DevTools protocol (including
  HttpOnly cookies) need the user's per-tab permission in the popup and
  reach only that tab's site; without it cookie headers are removed from
  network events. Profile-wide cookie reads, credentialed loads of other
  URLs, download redirection and commands that reach other tabs are always
  refused. Page
  script from `codara_preview_evaluate` sees only what the page's own
  scripts see.
- Readonly Pi workers may look at a shared tab but not navigate, resize or
  close it.
- `codara_preview_chrome` `open` needs the popup's "Let agents open new
  tabs", and `close` (or `codara_preview_close` with a `chrome:` tabId)
  closes only a tab an agent opened or the user shared, never one on a
  blocked site. Without `group` the
  tab goes in a group named after the caller's workspace, so it never lands
  loose among the user's own tabs.
- When a click in a tab an agent opened makes the page open another tab, the
  answer carries `openedTab`. With "Let agents open new tabs" on, that tab is
  shared and grouped like its opener, and the user's own tab keeps the focus;
  otherwise the answer holds only its address. A tab the user shared never
  passes its sharing on.
- Codara lets go of a tab's debugger after 10 minutes without a command; the
  next tool call attaches again.
- **Keep agents in your Chrome** (Settings > Browser > Chrome extension, on
  by default) keeps agents off browser tools that start a Chrome of their
  own, with a separate profile and the "controlled by automated test
  software" bar. For the Claude Code sessions Codara starts, its `--settings`
  file sets `enabledPlugins` to false for the chrome-devtools-mcp and
  Playwright plugins (and any other enabled plugin whose server runs one of
  these) and lists matching plain servers in `deniedMcpServers`, so none of
  them starts. Codex sessions get `-c mcp_servers.<name>={command=...,
  enabled=false}` for each matching server. A server matches on its command
  and arguments: chrome-devtools-mcp, `@playwright/mcp` or a puppeteer MCP
  server, unless told to attach to a running browser. The user's configs are
  only read, Settings names every tool it turned off, and the Capability
  Center marks such servers "Off in Codara". The browser-use plugin, which
  drives the user's running Chrome, stays on. The studio server's
  instructions tell agents to use Studio's browser rather than start their own,
  and the user's Chrome (`codara_preview_chrome`) only when a site needs their
  sign-in.
- Every call is logged with the agent that made it, in Settings and in
  `<codara home>/chrome-link/activity.jsonl`; the popup shows which agent
  used each tab last.
- An imported pull request's run may not use the user's browser at all, and
  Pi workers that may not change the app do not get `codara_preview_chrome`.

#### Chrome and Firefox, tool by tool

The Codara extension for Firefox (`extensions/firefox/README.md`) pairs and
shares tabs as in Chrome, but Firefox gives extensions no debugger: the
extension answers part of the DevTools protocol itself, and input is played
as events in the page. On a Firefox tab a tool, or a mode of one, marked
"Not available" is refused before anything runs, with the reason in this
table. "No tab" tools do not act on a tab. The table is
`src/shared/user-browser-tools.ts`; `scripts/test-user-browser-tools.cjs`
keeps this copy equal to it and checks every browser tool has a row.

<!-- user-browser-tools:start -->
| Tool | Chrome, Edge, Brave | Firefox |
|---|---|---|
| Distribution | Installed from the Chrome Web Store (Settings, Browser opens the listing), or loaded unpacked from Codara's folder. | A developer install only: loaded from about:debugging (Load Temporary Add-on), and loaded again after each Firefox restart, which removes it. Firefox Developer Edition, Nightly or ESR can keep it once their signature requirement is turned off (xpinstall.signatures.required; https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/). It is not on addons.mozilla.org: Mozilla allows the userScripts API it runs on for user script managers only. |
| `codara_browser_use` | Works: Each browser call in the script is the tool of the same name. | Works, degraded: Each browser call in the script is the tool of the same name, as in its row. |
| `codara_preview_audit` | Works: Accessibility and quality checks run in a world of their own beside the page. | Not available: It needs a script world apart from the page's, and Firefox gives extensions no debugger to make one. Use codara_preview_snapshot and codara_preview_evaluate. |
| `codara_preview_cdp` | Works, degraded: The DevTools protocol allowlist, without Runtime, Debugger or DOM and CSS edits on your own browser. | Works, degraded: Only the commands the extension answers and the allowlist above permits: Page.navigate (url only: no frame, no referrer), Page.getFrameTree, Page.getLayoutMetrics, Page.captureScreenshot, Network.getResponseBody, and the Log, Network and Page enable and disable. Any other, or other parameters, is refused with the reason before the tab is touched. |
| `codara_preview_cdp_events` | Works, degraded: Events of the allowlisted domains, Debugger excepted. | Works, degraded: Only the events the extension sends: Network.loadingFailed, Network.loadingFinished, Network.requestWillBeSent, Network.responseReceived, Page.frameNavigated, Page.frameStartedLoading, Page.frameStoppedLoading, Page.loadEventFired, Page.navigatedWithinDocument, Runtime.consoleAPICalled, Runtime.exceptionThrown; a subscription to any other is refused. |
| `codara_preview_chrome` | Works: Status, open a tab (in a tab group), close, activate. | Works, degraded: Status and activate work; agents cannot open or close tabs yet (open is refused when only Firefox is connected; with Chrome connected too, Chrome opens it).<br>Not available, `open`: Opening tabs is not available in Firefox yet: the user opens the tab and shares it from the Codara extension's popup.<br>Not available, `close`: Closing tabs is not available in Firefox yet: the user closes it. |
| `codara_preview_click` | Works: Clicks the element in the page. | Works, degraded: Clicks the element in the page, but the page gets no user activation: what needs a gesture (a popup, the clipboard, fullscreen, media with sound) is refused by the browser. |
| `codara_preview_close` | Works: Closes a tab an agent opened or the user shared. | Not available: Closing tabs is not available in Firefox yet: the user closes it. |
| `codara_preview_compare` | Works: Baseline, diff, list and screen sizes. | Works, degraded: Baseline, diff and list work; screen sizes do not.<br>Not available, `sizes`: Screen sizes resize the page, and Firefox gives extensions no debugger to do that. Compare at the window's own size. |
| `codara_preview_console` | Works: The page's console and errors, with object previews. | Works, degraded: The page's own console calls and uncaught errors; no browser, security or network messages, no frames' consoles, objects as JSON. |
| `codara_preview_dialog` | Works: Sees and answers alert, confirm and prompt. | Not available: Firefox tells extensions nothing about a page's alert, confirm or prompt: the user answers them in Firefox. |
| `codara_preview_drag` | Works: Trusted mouse events. | Works, degraded: Played as page events (trusted: false): HTML drag and drop works, the page sees isTrusted false. |
| `codara_preview_emulate` | Works: Device, color scheme, network and CPU throttling. | Not available: Emulation needs the DevTools protocol, and Firefox gives extensions no debugger. Called with no settings it still answers the current state (always none). |
| `codara_preview_evaluate` | Works: Runs in the page. | Works, degraded: Runs in the page through Firefox's user scripts, once the user allowed scripts in pages from the popup, without user activation: what needs a gesture (a popup, the clipboard, fullscreen) is refused by the browser. |
| `codara_preview_find` | Works: Finds elements in the page. | Works: Finds elements in the page. |
| `codara_preview_hover` | Works: Trusted mouse move. | Works, degraded: Played as page events (trusted: false): mouseover and enter fire, CSS :hover does not. |
| `codara_preview_inbox` | No tab: Reads what the user queued; no tab. | No tab: Reads what the user queued; no tab. |
| `codara_preview_inspect` | Works: The element, its styles and a crop of it. | Works: The element and its styles; the crop needs access to all sites (asked from the popup). |
| `codara_preview_key` | Works: Trusted key events. | Works, degraded: Played as page events (trusted: false), typing into the focused field as a browser would. |
| `codara_preview_list` | No tab: Lists Codara's tabs and the shared ones. | No tab: Lists Codara's tabs and the shared ones. |
| `codara_preview_locate` | Works: Locators in the page. | Works: Locators in the page. |
| `codara_preview_mouse` | Works: Trusted mouse events. | Works, degraded: Played as page events (trusted: false): no native context menu or select popup. |
| `codara_preview_navigate` | Works: Loads the address and waits for it. | Works: Web addresses only; waits for the load event, and a failed load does not say why. |
| `codara_preview_network` | Works: Requests, responses, timing and bodies; cookie and authorization values always redacted. | Works, degraded: Requests and responses with headers and text bodies, and each request's elapsed time; no initiator, per-phase timing or sizes; only requests to sites the user let the extension use, never a blocked site. |
| `codara_preview_performance` | Works: Web vitals, load and interaction traces, memory. | Not available: Traces, vitals and heap need the DevTools protocol, and Firefox gives extensions no debugger. |
| `codara_preview_press_key` | Works: Trusted key press. | Works, degraded: Focus and key played as page events in one go (trusted: false). |
| `codara_preview_record` | Works: Records the tab as a video. | Not available: Recording needs the screencast of the DevTools protocol, and Firefox gives extensions no debugger. Take screenshots instead. |
| `codara_preview_resize` | Works: Sets the page's size. | Not available: Resizing the page needs the DevTools protocol, and Firefox gives extensions no debugger: the user resizes the window. |
| `codara_preview_run` | No tab: Runs steps; each is the tool of the same name. | No tab: Runs steps; each is the tool of the same name. |
| `codara_preview_screenshot` | Works: The view or the full page. | Works: The view or the full page, background tabs too; needs access to all sites (asked from the popup). |
| `codara_preview_scroll` | Works: Trusted wheel. | Works, degraded: Played as a wheel event in the page (trusted: false); scrolls what is under it unless the page cancels it. |
| `codara_preview_snapshot` | Works: The page's structure with references to act on. | Works: The page's structure with references to act on. |
| `codara_preview_storage` | Works: get reads local and session storage, masking values whose key looks like a credential or whose value looks like a token (other values come as they are); the tab's cookie and storage switch is needed for cookies (HttpOnly values stay masked), for redact: false, and for set and clear, which change only local and session storage. Cookies are never changed, IndexedDB and caches never cleared (refused before the tab is touched on Firefox), and fresh and discard are for Codara's own tabs. | Works: As in Chrome; cookies come only from the tab's own host, scheme and cookie store (a container or private window keeps its own). |
| `codara_preview_type` | Works: Types into the field. | Works: Types into the field. |
| `codara_preview_upload` | Works: Sets the files on the file input. | Works, degraded: The files go through the page as File objects, 10 MB in all, only to the page the input was found in. |
| `codara_preview_url` | Works: The tab's address and title. | Works: The tab's address and title. |
| `codara_preview_wait_for` | Works: Waits for text, an element, a condition or a quiet network. | Works, degraded: Waits for text, an element or a condition; a quiet network counts only the requests the extension sees (sites the user let it use, never a blocked site), so another request may still be running. |
<!-- user-browser-tools:end -->

Large results stay out of the agent's context: images and long bodies are
written under `<codara home>/workspace-data/<workspace>/`, never into the
repository, and the result gives the path.

### Network, emulation and storage

These work on background and hidden tabs and with the window unfocused or
minimized, like every browser tool.

`codara_preview_network` keeps the last 500 requests of a tab, from the
moment the tab opened. A list row is compact (`id`, method, status, type, URL,
time, size). Filters combine: `filter` (URL substring), `type` (comma list
such as `xhr,fetch`), `status` (`404`, `4xx`, `400-499`, `>=400`) and
`failed` (network errors and status 400 and up). `id` returns one request in
full: request and response headers, timings (`blocked`, `dns`, `connect`,
`ssl`, `send`, `wait`, `receive` in ms, -1 for a phase that did not happen),
the initiator, the request body and the response body (`body: false` leaves
the response body out). Text
and JSON bodies are decoded and cut to a few thousand characters, with the
full text saved to a file; a binary body is saved to a file and summarized.
Each hop of a redirect is its own request, and a request the page left
unfinished by navigating away is listed as failed with
`net::ERR_ABORTED (the page navigated away)` instead of staying pending. `har: true` writes a HAR 1.2 file
of the filtered requests (bodies included up to 1 MB each) and returns its
path. Cookie, Set-Cookie, Authorization and Proxy-Authorization headers are
replaced with `[redacted]` in details and HAR files unless `redact: false` is
passed. `clear: true` empties the recording.

`codara_preview_emulate` changes only what a call names and returns
everything in force:

- `colorScheme`: `light`, `dark` or `none`; `reducedMotion`: true or false.
- `network`: `offline`, `slow3g`, `fast3g`, `4g`, `none`, or a custom
  `"latency/download/upload"` in ms and kbit/s (`"300/1600/750"`).
- `cpu`: a slowdown factor from 1 to 20.
- `device`: `phone`, `tablet`, `desktop`, `laptop`, `iphone-se`, `iphone-15`,
  `iphone-15-pro-max`, `pixel-8`, `galaxy-s23`, `ipad-mini`, `ipad-pro` or
  `none`. A device sets viewport, pixel ratio, mobile, touch and user agent;
  `deviceScaleFactor`, `mobile` and `touch` refine it in the same call.
- `reset: true` removes every override.

Emulation lasts until reset or the tab closes, survives navigation, and is
put back when the tab's view is resized or shown again. The emulated viewport
is the page's layout viewport; on screen the page is drawn at the top left of
the tab and may be cut off when the tab is smaller. A screenshot of the tab
shows exactly the emulated viewport, whether or not it fits on screen.

`codara_preview_storage` works on the tab's current origin. `action: "get"`
reads one `area` or all of them (`cookies`, `local`, `session`, `indexeddb`,
`cache`); values that look like secrets (keys such as token, auth, session,
or JWT-shaped values, and every cookie value) are masked unless
`redact: false`. `set` writes a cookie or a local or session item (`name`,
`value`). `clear` removes one item by `name` or empties an area, or every
area without one. `fresh` opens `url` in a new logged-out tab: an in-memory
browser session shared with no other tab, which agent calls never pick unless
given its `tabId`, in the tab group `group` names. Pages it opens in new tabs
share its session. `discard` closes those tabs and wipes the session. On a
Chrome tab, cookies are read-only and only local and session storage can be
cleared. The live sign-ins of the user's own browser are never handed out:
on a Chrome tab, HttpOnly cookie values and the cookie and authorization
headers of its requests stay redacted even with `redact: false`.

### Audits and performance

Both tools work on a background tab, with Codara's window unfocused or
hidden, and never select the tab or show the window. Each result starts with
a one-line `summary`; the full report or the raw file is written under
`<codara home>/workspace-data/<workspace>/browser/` and returned as `path`.

`codara_preview_audit` with `kind: "accessibility"` (the default) runs
axe-core 4.13 in an isolated world the page cannot reach, against WCAG 2.0 to
2.2 A and AA plus best practices. Failures are grouped by rule (most severe
first, up to 12 rules and 5 elements each) with each element's `@reference`,
selector and, for contrast, the measured ratio and colors (`2.32:1, needs
4.5:1 (#aaaaaa on #ffffff, 9.0pt (12px), normal)`). Rules axe could not
decide are under `review`. Cross-origin iframes are not audited.

`kind: "quality"` is not Lighthouse: Lighthouse needs a browser-wide
DevTools endpoint, reloads and throttles the page and clears its storage, and
weighs hundreds of megabytes, so Codara runs its own checks on the page as it
is, from the DOM, resource timing and the tab's console and network records.
It scores three groups out of 100 (pass 1, warning 0.5): performance (server
response, render-blocking resources, DOM size, image sizing and dimensions,
offscreen images, text compression, page weight), best practices (HTTPS,
mixed content, console errors, failed requests, deprecations, doctype,
charset, viewport, image aspect ratio) and SEO (title, meta description, HTTP
status, robots, `lang`, link text, crawlable links, canonical, structured
data, image alt, legible font sizes). Each failure names the offending items.

`codara_preview_performance` takes an `action`:

| Action | What it does |
|---|---|
| `vitals` | LCP with its element, CLS with the elements that shifted, INP with the slowest interaction and its phases, FCP and TTFB, and long tasks, for the current document. |
| `load` | Reloads the tab while tracing it, then reports the vitals, main-thread time by category, long tasks with their cause and the slowest scripts. `ms` caps the wait for the load event (default 15000). |
| `start`, then `stop` | Traces an interaction: start, drive the page with the other tools, then stop for INP, layout shifts and long tasks in that window. A trace stops by itself after 60 s. |
| `memory` | JS heap use sampled over `ms` (up to 30000) with garbage collection at both ends, plus DOM node, listener and document counts. `snapshot: true` also saves a `.heapsnapshot` and summarizes it: largest classes, top retainers with their path from the window, and detached DOM nodes. |

Trace files (`.json`) and heap snapshots open in Chrome DevTools (Performance
and Memory panels). Each workspace keeps its newest ones, up to 2 GB together;
older files are deleted as new ones arrive. A background tab renders no frames, so while a load or
interaction is measured Codara lets it render without showing it; paint times
can then run later than in a foreground tab, and the result says so. Chromium
reports no event timing for a tab that is not on screen, so INP there is
measured in the page (input to the next animation frame) and marked
`estimated`. A tab in a window that is hidden while the tab is the selected
one, or a background tab of Chrome, may paint nothing during a load; the
result then has no LCP or FCP and a note says why.

`codara_preview_url` is no longer listed (`codara_preview_list` returns every
tab's URL and title) but stays callable for agents that still use it. Outside
a Cora chat, browser calls act on the workspace of the terminal the agent runs
in, not on whichever workspace is on screen.
Tips for agents: call `codara_preview_navigate` first, read the page with
`codara_preview_snapshot` and act on its `@references`, and prefer
`codara_preview_run` for multi-step flows. The trusted tools (`mouse`,
`scroll`, `hover`, `drag`, `key`) produce input the page cannot tell apart
from a real user's.

### Keys, waits, dialogs and finding elements

- **Keys.** `codara_preview_press_key` takes `key: "Control+K"` (or `key: "k"` with
  `modifiers: ["control"]`). `Mod` is Meta on macOS and Control elsewhere.
  Chords an agent sends go only to the page, so a page's own Ctrl+K palette
  opens and Codara's does not, with the window hidden or unfocused too. When
  the user presses a chord inside a page, the page sees it first; Codara acts
  on it only when the page did not handle it (did not call
  `preventDefault`), except Ctrl+W (Cmd+W on macOS) and Ctrl+Tab, which stay
  Codara's.
- **Waits.** `codara_preview_wait_for` conditions combine, and all must hold:
  - `selector` with `state` (`visible` by default, `attached`, `hidden`), and
    `fresh: true` to count only elements added since the agent's last action
    or whose text changed since then, so `h1` cannot match the page a click
    is leaving, also when a framework re-renders the same `h1` in place.
    Text changes are tracked for headings, controls, labels and live regions,
    then for elements with a short text of their own (up to 300 characters),
    for at most 20,000 elements per page. With `text`, `fresh` also counts an
    element whose text was nowhere on the page at the last action, so
    `text: "Saved", fresh: true` waits for a new "Saved";
  - `text`: the matched element's text contains this, or matches `/regex/`
    (alone it watches the whole page), for example `selector: "h1"` with
    `text: "Pricing"`;
  - `url`: exact URL, a path on the same origin, a `*` glob, or `/regex/`
    (read as a regex only when it holds a regex character such as `.`, `\`,
    `^` or `(`, so `/dashboard/` is the path);
  - `navigation: true`: a navigation committed since the last action;
  - `load`: `domcontentloaded`, `load`, or `networkidle` (loaded, then 500 ms
    without requests; open WebSockets and EventSources do not count);
  - `stableMs`: no DOM change for that long;
  - `hmr: true`: the dev server's hot update or reload finished and the page
    settled (Vite, webpack, Next.js Fast Refresh and Parcel client messages
    and update requests). A build error the dev server reports, or its error
    overlay, ends the wait with the error, even when the dev client logs the
    update as done afterwards (Vite does). Each `hmr` wait reports an update
    no earlier wait reported, so save, wait, save, wait waits for the second
    update; it also looks back 10 s for an update that landed before the call.

  The timeout is 5 s by default, 15 s with `navigation`, `load` or `hmr`, and
  at most 50 s. A timeout returns `ok: false` with what it saw, for example
  `Seen: h1 is not visible (fresh): 1 element match but all existed before
  your last action`.
- **Dialogs.** A page's alert, confirm, prompt or beforeunload never leaves a
  call hanging. A call that opens one returns at once with the dialog in
  `dialogs`. While it is open, calls that need the page fail and name it.
  Every result also carries `dialogsAnswered` for dialogs the user or the
  policy answered since the agent last heard. `codara_preview_dialog` with no
  arguments lists open dialogs and the policy; `accept: true|false` (and
  `promptText`) answers the oldest, or the one named by `id`. The default
  policy `ask` shows the dialog over the tab for the user and dismisses it
  after `autoMs` (30 s); `accept` and `dismiss` answer at once. A
  beforeunload under `ask` lets an agent's own navigation leave the page and
  keeps the page otherwise.
- **Find.** `codara_preview_find` scores visible elements against the words
  of `query` (accessible name, role, text, placeholder, aria and title,
  nearby label, icon names such as svg titles and icon classes, ids and test
  ids, link targets), with common synonyms (search and magnifier, close and
  x, settings and gear). A role word in the query (button, link, field)
  must agree with the element. It returns up to `limit` (5) candidates with
  `ref`, `selector`, `role`, `name`, `box` and `why`; pass the `ref` to click
  or type.
- **Console.** The console tool reports what the page logged. Electron's own
  security and deprecation warnings and messages from isolated worlds (Codara's
  preload, extensions) are left out.

Agents without MCP run the same tools from a Codara terminal with
`cora tool preview_find '{"query":"the search button"}'`,
`cora tool preview_wait_for --url /done --load networkidle` or
`cora tool preview_dialog --accept true`.

### Screenshots, visual diffs, sizes and recordings

All four work on any tab, including one in the background, a hidden
workspace's tab or a tab of a minimized window, and on a shared Chrome tab.
Files go under `<codara home>/workspace-data/<workspace>/browser/`
(`screenshots/`, `baselines/`, `diffs/`, `recordings/`), never into the
repository.

- **Screenshot options.** `format` is `jpeg` (default), `png` or `webp`, with
  `quality` (1 to 100). `maxWidth` caps the image width (default 1280);
  `scale` sets image pixels per CSS pixel, so `clip` plus `scale: 2` zooms
  into a region; the region is rendered at that zoom, not enlarged
  afterwards. `fullPage: true` captures the whole page (up to 16,384 CSS
  pixels tall) with its own viewport, so a `100vh` section stays one screen
  tall, `selector` (an `@ref` from a snapshot or a unique CSS selector) one
  element, `clip` (`{x, y, width, height}` in CSS pixels) one region. The
  result's `scale` maps image pixels back to CSS pixels for the mouse tools.
  A Codara tab only renders the area its pane gives it, so a full page is
  scrolled through one screen at a time at the pane's width and stitched;
  fixed and sticky elements show once, and the scroll position is put back.
- **Before/after diff.** `codara_preview_compare` with `mode: "baseline"`
  saves a lossless capture, named by `name` or by default after the page
  and viewport (`host/path@1280x800`). After the change, `mode: "diff"` (the
  default) captures again and returns `summary`, `percent`, `changedPixels`,
  up to 12 `regions` (CSS pixel boxes, largest first) and a highlighted
  image: the new capture faded, changed pixels in magenta, each region
  boxed. `threshold` (0 to 1, default 0.1) sets how different a color must
  be to count. Baselines survive reloads and restarts (one taken by `@ref`
  keeps the element's CSS selector); `mode: "list"` lists the newest 30.
  `fullPage`, `selector` and `clip` choose what is compared.
- **Sizes side by side.** `mode: "sizes"` lays the same tab out at each size
  in turn (`sizes`: `phone` 390x844, `tablet` 820x1180, `desktop` 1440x900,
  or `WIDTHxHEIGHT`; the three presets by default), optionally in
  `colorScheme` `light`, `dark` or `both`, and returns one labeled image of
  all of them with each tile's box. Only one renderer does the work, and the
  tab's own size, scroll position and color scheme are put back afterwards.
  A size larger than the tab's pane is shrunk to fit it, so its tile has the
  pane's resolution.
- **Recording.** `codara_preview_record` starts recording (`format` `gif`,
  the default, `mp4` or `webm`; `fps` up to 30, default 15 for a GIF and 30
  for a video; `maxWidth` up to 2560, default 1280 for a GIF and 1920 for a
  video; `maxSeconds` default 30, at most 120, after which it stops itself).
  Call it again with `stop: true` to encode and get `path`, `mimeType`,
  `bytes`, `frames`, `durationMs`, `size` and `encodeMs`. Frames come from
  the page's own paint events, so a still page costs nothing. A GIF stores
  only what changed between frames, with its own 256 colors per frame and
  dithering only where the page is smooth, so gradients do not band and still
  areas never shimmer. MP4 (H.264) and WebM (VP9) are encoded by the app's
  own Chromium encoder, nothing to install: sharper and much smaller than a
  GIF, and the better choice for anything longer than a few seconds. Where
  the system cannot encode H.264, `mp4` saves a WebM; if no video can be
  encoded, `ffmpeg` on `PATH` (or `CODARA_FFMPEG`) writes the WebM, and
  without it the recording is saved as a GIF. The result's `note` says when
  any of that happened.

The user has the same features in the browser pane's toolbar: the
responsive view (phone, tablet and desktop side by side, sizes editable, one
light/dark switch, scrolling and navigation kept in step) and the record
button, which records an MP4 video by default; its menu switches to a GIF,
and the choice is remembered. When a recording is saved, the button offers
Save as, Copy and Show in folder. A recording an agent started shows on the
same button.

## Terminals

In every set, except `codara_spawn_terminals`, which is only in `execute`.

| Tool | What it does |
|---|---|
| `codara_terminal_create` | Opens a new terminal tab owned by the agent, tinted so you can see an agent drives it, in the tab group `group` names. Temporary terminals close when the run finishes; `retention: "service"` keeps one (a dev server, say) until the run is deleted. `workspace` opens it in another workspace instead; see [Terminals in another workspace](#terminals-in-another-workspace). `worktree` opens it in a new worktree; see [A terminal in a new worktree](#a-terminal-in-a-new-worktree). |
| `codara_terminal_run` | Runs one command in a terminal the agent created, or in a new one, and waits for it: returns the exit code, the output and a `cursor`. With Codara's shell integration the shell reports when the command ended; otherwise the call returns once output has been quiet. A command still running at `timeoutMs` (default 30 seconds, at most 10 minutes) keeps running. Refuses a pane that is busy, including one another `codara_terminal_run` call is still using. `group` puts a new terminal in a tab group, or moves the tab of `paneId` into it. |
| `codara_terminal_list` | Lists the terminal panes in the agent's workspace, panes running an agent CLI included (a Cora worker's pane is not: it has its own view): the tab's `link` (and `groupLink` in a group), title, tab group, cwd, which agent CLI runs there and its state, whether the shell is running a command, which pane is the caller's and which ones it may write to. Terminals the agent opened in other workspaces are listed too, with their `workspaceId`. |
| `codara_terminal_write` | Types into a terminal the agent created, or into the session of a dev server Codara keeps (to answer its prompts), submitting with Enter by default. |
| `codara_terminal_read` | Reads a terminal pane without escape codes. Returns a `cursor`; pass it back as `since` to get only output written after it. `mode: "screen"` renders what a full-screen program (an agent CLI, vim, top) shows instead of the raw stream. |
| `codara_terminal_close` | Closes a terminal the agent created, after a Codara restart too (see [Tab links](#tab-links)). It cannot close yours or another run's. |
| `codara_spawn_terminals` | Opens one tab split into Claude Code, Codex, Grok or Pi panes for you to drive, launched the way the **+** menu launches them. An optional model and effort apply to each group; for Pi they become `--model` and `--thinking`. |

### Terminals in another workspace

`codara_terminal_create` takes an optional `workspace`, so a coordinator can
open a worker's terminal under the workspace it works on, where the user looks
for it, instead of beside the coordinator. It is a workspace id or an absolute
local folder. A folder resolves to the workspace whose folder it is or lies in,
the deepest one when they nest, so a worktree's folder opens in that
worktree's own workspace; a subfolder also becomes the default `cwd`. A folder
outside every workspace is refused: Codara never creates a workspace for a
terminal. Naming the caller's own workspace changes nothing.

Only an agent running with the user's own authority may target another
workspace: Claude Code, Codex, Grok or Pi in a Codara terminal, or a trusted
Cora run. A pane's own credential (`codara-pane`), the scoped credential of a
Cora run on an imported pull request, any agent whose workspace is an imported
pull request, or whose workspace folder or current folder lies inside one
(Codara reads the current folder of each process from the agent's MCP server
up to its pane's shell, so `cd <pr checkout> && claude` in another
workspace's shell is caught too), and SSH workspaces on either side are
refused. When those folders cannot be read while an imported pull request is
open, the call is refused as well. Codara must also know the caller's workspace: its run's, or the one
its pane sits in.

The first time a workspace targets another, Codara shows "Allow <caller> to
open terminals in <target>?" with Deny, Allow once and Always. Calls the same
agent makes while its card is open wait for the same answer: Deny and Always
answer all of them, Allow once lets exactly one through and tells the others
to call again. Answering Always
also answers the cards other agents of the same workspace have open for the
same target. The card counts down the seconds left; with no answer within 40
seconds the call is refused, the agent is told to ask the user, and the card
says "Request expired" for a few seconds instead of vanishing.
After Deny the pair is refused without a new card for five minutes. A `cwd`
must be a local folder inside the target workspace. If the agent stopped
waiting before the user answered, no terminal opens. Allow once covers that
one call. Always covers the whole caller workspace, not one agent: every agent
in it, including Cora runs and later sessions, may then open terminals in the
target without asking. The card says so. An agent started inside a terminal
opened this way sits in the target workspace, so it counts as the target's,
not the caller's. Always is kept per caller and target workspace pair in
`<codara home>/cross-workspace-grants.json`, and Settings, Agents, Terminals
in other workspaces lists each pair with Revoke, and updates while open.

The new tab carries a small "from <caller>" label. It is owned like any
terminal an agent opens (below). The result adds `workspaceId` and the
workspace's name.

### A terminal in a new worktree

`worktree: { branch?, base?, purpose? }` makes a worktree first and opens the
terminal in it, so an agent starts inside its own checkout in one call:

```json
{ "workspace": "codara-studio", "worktree": { "branch": "fix/login", "base": "main" }, "command": "claude" }
```

The worktree is made as `codara_worktree_create` makes it (same branch rules,
refusals, `.worktreeinclude` and setup), from the repository of the target
workspace: `workspace` when given, otherwise the caller's own. It never waits
for its setup. The MCP server gives this call longer than a plain terminal
(about 7 minutes): enough for the approval card, the worktree, the terminal
and, when the terminal fails, the rollback. A branch that already has a worktree opens a terminal there
only when the caller made that worktree; another agent's is refused with
`WORKTREE_NOT_YOURS`. The call waits out a Cora chat's compaction like
`codara_worktree_create`. A
cross-workspace call asks the user once, with the same card and grant as any
terminal in another workspace; the worktree is made only after the answer, and
nothing is made on Deny. The worktree's row is credited to the calling agent,
which finds it again by `workspaceId` from its own folder (see
[Worktrees](#worktrees)). A worktree refusal comes back as the call's error
(for example `WORKTREE_BRANCH_EXISTS: ...`) and opens no terminal. When the
terminal does not open after the worktree was made (the shell dies, the
caller disconnects), Codara stops its setup (a question waiting for the
user included, for at most 10 seconds) and removes the worktree again
through the same guarded removal; the setup's card leaves the tray with the
worktree. If the setup does not stop in that time or the removal is
refused, the worktree and its card stay, and the error names where and
carries `data.worktree: { workspaceId, path, branch }`.
A tab that appears after the call gave up is closed. `cwd` and `worktree` cannot be combined. The result's
`workspaceId` and `workspace` are the worktree's own, and it adds
`worktree: { workspaceId, path, branch, created, setup? }`; when `setup` is
not finished, the `command` has already started, so wait with
`codara_worktree_setup` before building.

### Who owns an agent's terminal

A terminal an agent without a run opens belongs to that agent: Codara records
the agent's process, the pane it runs in, and the agent CLI session it
captured there. Only that agent may `codara_terminal_write` to it, run in it
with `codara_terminal_run`, close it with `codara_terminal_close`, or close
and move it with `codara_tab` without the user's approval (closing a whole
group that holds a terminal always asks, see [Tab links](#tab-links));
`codara_terminal_read` works as for any pane. The opener is the same
process (pid and start time, so a reused pid is someone else) or the same
captured session, so the same session resumed in another pane, or after a
restart, keeps its terminals. The pane alone never decides: every later
agent started in it has the same pane. A session counts only when Codara
captured it in the caller's pane after the caller's agent started, by the
CLI running there now, so a new Claude or Codex started where another ran
owns none of the old one's terminals until its own session is captured, and
then only its own. A terminal with no recorded opener belongs to nobody.
Anyone else is refused, and `codara_tab` shows the user its card. Browser
tabs an agent opens follow the same rule for `codara_tab`.

The caller's pane comes from its process tree: the MCP server sends its pid
and the pane id its environment names, and Codara accepts only the pane
whose shell that pid descends from. A process outside that pane that names
it (pane ids are listed by `codara_terminal_list`) counts as outside every
pane. An agent started under a terminal multiplexer such as tmux runs under
the multiplexer's server, not the pane's shell, so it counts as outside
every pane too, and owns what it opened by its process only. A call without
a pid (the `cora` CLI) can come only from the root socket token, and
terminals such calls open belong to such calls. A Cora run's terminal stays
owned by the run and closes with it. A dev server Codara keeps
(`codara_terminal_servers`) belongs to its workspace.

### Tab groups

The tools that open a tab take an optional `group`: `codara_preview_navigate`,
`codara_preview_storage` (`fresh`), each `navigate` step of
`codara_preview_run`, `codara_terminal_create` and `codara_terminal_run`. It
names a tab group in the caller's workspace, as in Chrome: a named, colored
run of adjacent tabs the user can collapse. A name already used there, in any
case and ignoring extra spaces, joins that group; a new name starts one with
the next free color. Names are cut to 48 characters, and a number (as
`cora tool` sends `--group 2024`) is read as its digits. Without `group` a tab
opens loose, except a session's (`codara_session_start`): it joins the group
of its caller's tab when it opens in the same workspace, else the one group
the caller already gave its other tabs there. With no such group, or several,
it opens loose too, and a blank `group` asks for that. The tab never takes focus and never lands in another
workspace, and the result names the group it joined. An agent passes the same
short name for the tabs and terminals of one task, so they stay together.
Groups are the user's too: they can rename, recolor, ungroup or close them, and
`codara_preview_list` and `codara_terminal_list` report each tab's group.
`codara_spawn_terminals` takes no `group` yet. In the user's own browser,
`codara_preview_chrome` `open` with `group` puts the new tab in a Chrome tab
group the extension made with that title in the same window, or starts one;
it never groups a tab the user shared or joins a group the user made. Without
`group` it uses the workspace's name, cleaned the same way.

### Tab links

Every tab and tab group has a link: `codara://tab/<workspace>/<tab>` and
`codara://group/<workspace>/<group>`, made from the ids the layout already
saves, so a link keeps working across restarts for as long as its tab is
open. A tab that holds several agents has a link for each, with the pane at the
end: `codara://tab/<workspace>/<tab>/<pane>`. The user copies one with **Copy
for another agent** in a tab's or a group's menu, which writes the tab's name
with it: `[@Claude Code: fix the importer](codara://tab/...)`. Every tool that
takes a link takes that whole text too. `codara_preview_list` and `codara_terminal_list` return
them too. Clicking a link in a Codara terminal or in Cora's chat brings the tab
on screen (see [Tab menu](shortcuts-and-settings.md#tab-menu)). Codara does not
register `codara://` with the operating system, so a link clicked outside
Codara does nothing.

`codara_tab` (socket method `tab.action`) takes `link`, a link or a bare
`tabId` from the list tools (a tab in the caller's workspace), and `action`:

| Action | What it does |
|---|---|
| `info` | The tab, or the group's tabs: id, link, kind, title, pane ids, whether it sits in a split and whether an editor has unsaved changes. |
| `focus` | Shows it to the user, as clicking the link would: switches workspace, unfolds the group, highlights the tab. Always allowed. |
| `close` | Closes the tab, or every tab of the group. Never the terminal the agent runs in; in a workspace that is not on screen only terminal and browser tabs close. |
| `split` | Puts the tab beside the tab on screen, `direction` `right` (default) or `down`. Works in the workspace on screen only. |
| `unsplit` | Takes the tab out of a split, or releases everything split into it. |

Close, split and unsplit act at once on tabs the agent opened: terminals it
created and browser tabs it opened. Any other tab, and closing a group that
holds a terminal even when the agent opened all of it, waits for the user's
answer on a card listing every tab that would change, marking a running agent,
a terminal that will stop or unsaved edits. To close one child without the
card, use `codara_terminal_close` with its `paneId`. **Deny** returns `reason: "denied"`, no answer within 40 seconds
returns `reason: "no_answer"`; neither changes anything. If the agent stops
waiting first (its call timed out or it went away), the card is withdrawn and
says so, and nothing changes. Cards and the change itself fit inside the MCP
call's 60 seconds. **Allow once** acts
this time. After an Allow, Codara reads the tabs again: a tab that closed
meanwhile is left alone, the terminal the agent runs in is never closed even
if it moved into one of the tabs, and a tab or pane that joined, or now has an
agent running or unsaved edits, gets a new card instead of being closed
unseen. **Always allow** stores a grant for the agent's workspace and that
kind of action: closing (`tab-action-close-grants.json` in Codara's home) or
moving, which covers split and unsplit (`tab-action-move-grants.json`), in the
cross-workspace grant format. Allowing moves never allows closing, or the
reverse. Settings > Agents lists both under Workspaces ("Tabs agents did not
open") with Revoke. Later requests of that kind from agents of that workspace
act without the card (`approvedBy: "grant"`), except a close that would stop a
running agent, drop unsaved edits or close a group that holds a terminal, which
always shows the card. An Always
also answers the same agent's other cards still open for the same kind of
action and workspace, never a card for another action or another agent. Only the
card or a stored grant approves: a pasted link or an agent saying the user
agreed does not. A tab in another workspace is refused unless the user
already allowed this workspace's agents there for terminals (see [Terminals in
another workspace](#terminals-in-another-workspace)). Imported pull request
runs never get the tool.

Ownership of a terminal an agent created survives a restart: the pane saves
which run, or which agent CLI session in which workspace, opened it. After a
relaunch, when that run or the resumed session (Claude Code and Codex keep
their session id) writes to, closes or acts on the pane, Codara recognizes it
as the owner again. Another agent still cannot.

### iPhone simulators and Android emulators

`codara_device` (socket method `device.action`) shows and drives a simulator.
Android emulators run on this computer (macOS or Linux), without a window, from its own Android
SDK. iPhone simulators run on a Mac with Xcode and Apple silicon that Codara
reaches over SSH. It is refused to a Cora run on an imported pull request from
an untrusted source.

| `action` | What it does |
|---|---|
| `list` | The devices, and notes on what was not asked. Only connected Macs answer; `machine` names one to connect. |
| `open` | Starts the device or joins a running one. `shutsDownOnClose` says which. |
| `look` | The picture and its elements, each as `role "label"="value" x,y`. |
| `tap`, `swipe` | At `x`, `y`, and for a swipe to `toX`, `toY`: fractions of the picture from its top left. |
| `type` | Pastes `text` into the focused field, so any language works. A newline at the end presses Enter. |
| `home`, `rotate` | The Home button, and a turn between portrait and landscape. A turned iPhone keeps an upright picture with the app on its side. |
| `close` | Lets the device go. |

A device Codara started shuts down once the last chat, run or process that
opened it closes it or ends, and when Codara quits or loses the Mac. On a Mac
that several Studios use, it shuts down with the last of them. One that was
already running is left running. An agent in a terminal ends when it exits to
the prompt; a chat keeps its device between turns.

The first `open` fetches pinned, checksummed tools: scrcpy-server (0.7 MB,
into `<codara home>/device-tools`), or serve-sim on the Mac (3 MB, into
`~/.codara/device-tools`, plus Node, 58 MB, when the Mac has none from version
22 on). The Mac's helper listens on its loopback only, wants a token, and is
reached through the SSH connection. In the app, `src/main/devices/` offers the
same actions and a live H.264 stream (`src/shared/devices.ts`).

### Dev servers

`codara_terminal_servers` (socket method `terminal.servers`) is in every set
that has the terminal tools, and the `cora server` command runs the same tool
from a shell. It acts on the caller's workspace: the one its pane sits in, or
the workspace on screen for a caller outside every pane. It is refused to a
Cora run on an imported pull request from an untrusted source, since it starts
commands.

A server it starts runs in a terminal session that Codara's main process owns,
not in the agent's pane or process tree and not tied to a Cora run. Restarting,
closing or ending the agent therefore leaves it running, and the next agent, a
restarted one included, reaches it by id and can read and answer it in that
session with `codara_terminal_read` and `codara_terminal_write`. Quitting
Codara stops it. The initialize instructions tell every agent to use Studio's tools
for dev servers rather than its own shell, whose children end with it.

| `action` | What it does |
|---|---|
| `list` | Every remembered server of the workspace: `id`, `state` (`running`, `pane` when it runs in a terminal pane, `stopped`, `exited` with `exitCode`), `health` (a TCP connect to its port: `up`, `down`, `unknown`), `url`, `port`, `command`, `cwd`, `envNames`, `missingEnv` and `paneId`. |
| `start` | Starts a saved server by `id`, or a new one from `command` with optional `cwd` (relative to the workspace), `port`, `url`, `env` and `autoStart`. A server already running under that id or with the same command and folder comes back with `alreadyRunning: true` instead of a second copy, also when two callers start it at the same moment. A port something else answers on is refused with what holds it: another server of the workspace, a process in one of your terminal panes, or a pid. Waits up to 15 seconds for the port or the printed URL and reports `ready`; when the process ends first, `output` holds its last lines. |
| `stop`, `restart` | Stops a server (a learned one by ending its process, leaving the pane's shell or agent alone) or stops and starts it again. |
| `logs` | Output without escape codes and a `cursor`; pass it back as `since` for only what came after. Cursors keep growing across restarts of the server, so a reader following one gets the new process's output from its start. A reply holds at most 4,000 characters; longer output is written to `<codara home>/workspace-data/<workspace>/servers/<id>.log` and its path returned. |
| `save` | Edits a saved server: `command`, `cwd`, `port`, `url`, `autoStart`. |
| `forget` | Stops a server and removes it from the list. |

What is remembered lives in Codara's own data folder
(`<codara home>/workspace-data/<workspace>/servers/servers.json`), never in the
repository: commands, folders, ports, URLs and the NAMES of the environment
variables a server was started with. Values passed in `env`, or typed before
the command (`API_KEY=... pnpm dev` is saved as `pnpm dev` with the name
`API_KEY`), stay in memory for that app session only; after a restart,
`missingEnv` names what a start would lack. The URL is learned from the server's own output and can be edited with
`save` or in the status view.

Servers started by hand or by an agent in a terminal pane are learned too: when
a local URL appears in a pane's output and the process listening on that port
runs in that pane, the server is listed with state `pane`. Its command comes
from the shell's report (zsh and PowerShell send one) or from the listening
process's command line (bash, or an agent CLI's own shell tool). A pane an agent
opened with `codara_terminal_create` then belongs to the workspace instead of
the agent's run: the run finishing no longer closes it, and it stays writable
by that run and by agents without a run. A `pane` server is never started a
second time while it answers.

A server marked `autoStart` starts the first time its workspace opens in an
app session.

When `codara_preview_navigate` is pointed at a local port that does not
answer, its error names the saved server for that port and the call that
starts it (or, when none is saved, how to start one that outlives the agent).

In an SSH workspace, `localhost:<port>` means that port on the host: the
navigation forwards it over the workspace's SSH connection (when the host
answers on it) and opens the local port the forward got, which is the same
number unless that one is taken on this computer. When nothing listens there,
the error says so. See
[SSH port forwarding](./codebase-tour.md#ssh-port-forwarding).

The status view in the status bar (the "0 servers · 1 agent" chip at its right end) shows the same servers
with their health, which agents in the workspace's panes reached Codara's
tools (each codara-studio server reports itself once its client has
initialized), the browser tabs each agent or run drives, and recordings in
progress, with open, stop, start, restart, logs, edit and copy-id actions.

## Sessions

An agent can hand work to Claude Code, Codex, Grok, Pi, Oh My Pi or
Antigravity in any local workspace. The session has no tab: it is listed under
**Subagents** in the chat or terminal that started it. Press Open to read the
conversation in a panel beside it, answer a question or type a message. "Open
as tab" moves it to a tab of its own. It can outlive the agent that started it.

A session still gets a terminal tab when Chat cannot run it: the agent does
not start in Chat, its folder waits for you to trust it, or Studio cannot tell
which agent asked.

Prefer the current harness's native subagents. Only when the user explicitly
requests a different harness, use `codara_session_start` with
`userRequestedHarness: true`. Studio requires this declaration when switching
harnesses or when it cannot identify the caller. Pass the requested runtime, model and effort, a title, and a brief
that starts with the task. Name the relevant files, limits and expected
result once. For example, “Review the rollout plan in PLAN.md. Read only.
Return a verdict and cite the strongest evidence against it.”

If a local hook requires a launch justification such as `tab-ok: <reason>`,
put it in `launchReason`. The child receives only the assignment. Older
callers can still put a separate `tab-ok:` line above the assignment.
Omit `workspace` and `worktree` to
inherit the verified parent agent's working folder in its workspace.
If that folder belongs to a different registered workspace, name the
workspace explicitly so Studio can request approval.

A command like `claude -p` runs inside the existing terminal. Studio can
show a recognized local task under its parent while it runs on Linux or
macOS. These tasks have no separate tab or Studio inbox reply.

| Tool | What it does |
|---|---|
| `codara_session_start` | Starts a session for a `brief` and `runtime` (`claude`, `codex`, `grok`, `pi`, `omp` or `antigravity`). Optional fields include `model`, `effort`, `workspace`, `title`, `group` and `worktree` (`branch`, `base`, `purpose`). Returns the session's `id`, and its tab if it has one. |
| `codara_session_run` | Runs one `brief` and waits for the answer. Studio can infer the runtime from `model`. The same harness permission applies. With `autoClose` on by default, Studio closes the session only after a verified answer with no further input. Check `closed` and any `closeError`. |
| `codara_session_wait` | Waits for any session in `ids` to finish, fail, close or need you. Set `mode: "all"` to wait for all of them. |
| `codara_session_status` | Returns a session's current result by `id`, or lists sessions newest first with messages cut to 500 characters. A [tab link](#naming-a-session-by-its-tab), tab id or pane id also works. Sessions started elsewhere show the same details as `codara_session_list_all`. |
| `codara_session_message` | Sends a follow-up to a session you started, as a new turn, and clears its previous answer. A session that works in Chat gets it within its current turn. |
| `codara_session_interrupt` | Requests a stop for your session's active turn by `as-` id. Wait to confirm the turn ended. The session stays open. |
| `codara_session_close` | Closes your idle session by `as-` id and lists it under Finished in Subagents. Refuses active work and pending prompts, and in a terminal also drafts or a changed conversation. |

Studio checks model IDs before it starts a session. For example, it translates
`claude-opus-5.5` to `claude-opus-5-5`. For an unknown model, use an ID
from the error or omit `model` to use the default.

Both run and wait accept `timeoutSeconds` (default 120, maximum 540).
On `reason: "timeout"`, the session keeps running. Wait again with the
returned id. When a session finishes or needs an answer, its idle parent is
woken once with a short notice, in Chat and in a terminal, unless it is already
waiting for that session or has read the result. So start a session and end the
turn: there is nothing to poll.

Status and wait return the turn number, `promptAt` while active, and
`finishedAt` and `finalMessageAt` when available. Use `verbose: true` for pane, tab, workspace
and launch details. A new prompt clears the old answer. Replies to someone
else’s prompts stay private.

When you start a child in another harness, the start result includes a
`next` reminder. Once its status is `finished` and you have collected the
answer, call `codara_session_close` with the child's `id`. Studio keeps
the recorded answer available through `codara_session_status`. Leave the
pane open if it is active, has changed conversations or is still needed
for follow-up or by the user. This guidance applies only to children you
launched, never to tabs opened by the user.

A session's `status` is `starting`, `working`, `needs_you` (it stopped for you,
and `detail` says why), `finished`, `failed` or `closed`. When a
turn ends, `finalMessage` holds up to 16,000 characters of the answer when
available. Studio checks the Pi or Grok transcript against the initial brief
and latest message. Pi also needs a successful final response. If the tab
switches to another conversation, the original session keeps its last
answer. A follow-up requires a fresh match to the original conversation.
For Antigravity in a terminal, read the answer and send follow-ups in its tab.

A session without a tab stops its process two minutes after a turn and keeps
its conversation. The next message, yours or the agent's, continues it. What
you ask it yourself does not replace the answer its agent waits for. Stopping
a chat's turn also stops the sessions it started. If Studio quits during a
turn, the session shows as failed and can be messaged to continue.

Studio stores the brief (up to 60,000 characters) in a private file until
the first turn ends. Grok, Pi and Antigravity receive a prompt to read the
file. Claude Code and Codex receive the brief as one argument on bash or zsh
and the file prompt on PowerShell.

Rules:

- `workspace` takes a rail workspace's id or folder, and asks you once, like a
  terminal in another workspace. `worktree` asks the same way and shows in that
  workspace's rail.
- Any agent in the workspace that started a session can find and read it, also
  after that agent ended or Codara restarted. Only the agent that started it
  can message it. A later agent cannot, and starts a new session instead.
- A message is refused while the session is working, is waiting for you, is
  closed, or has text you were typing. Its owner can still steer a working
  session with `codara_terminal_write`, unless it is under a limit (below).
- A session started from Chat may never do more without asking than
  that chat. When the chat asks before it acts, Claude Code starts in its
  default mode, Codex asks and stays inside the workspace, and Grok and
  Antigravity get no flag that skips their prompts. From a plan or read-only
  chat, or a mode Studio does not know, they start in plan mode, Codex read
  only. From a chat with full access they start as from a terminal.
  - The limit stays with the tab through sleep and a restart. It also covers
    what the session starts, what an agent starts in a terminal the chat
    opened, and what a chat starts after it moved to Terminal.
  - In a terminal, Pi and Oh My Pi cannot ask, and flags in Settings can stop
    another agent asking. Studio then asks you about that one start. Neither
    Always nor the switch for any workspace answers it.
  - An agent under a limit cannot type into the tab of a session it started,
    so it cannot answer that session's prompts. It also cannot message one
    that may do more than its chat may now, such as one from before you
    changed the mode.
- At most 12 sessions run at once, so a caller in a loop cannot run up your
  subscription.
- Use an installed CLI with bash, zsh or PowerShell. A pinned Studio account
  for Pi requires bash or zsh and supplies its own model. Omit `model` for it.
- A session keeps running when its caller ends its turn. Its result or question
  wakes a verified parent through the session inbox. Tell the user when a
  child needs their input.
- Workers, Talk chats and agents in an imported pull request
  cannot start sessions, and a session cannot start on a remote workspace or
  inside an imported pull request.

### Every live session

`codara_session_list_all` lists every agent session in a terminal pane, in
every workspace, as the rail's Agents view shows it. It is read-only and takes
no parameters. Each entry has `id` (the pane id), `title` (the tab's title),
`workspaceId`, `workspace` (its name), `runtime` (`claude`, `codex`,
`antigravity`, `grok` or `pi`), `state` and `lastActivity` (when it entered that state, ISO 8601). The
`state` is `needs_you`, `working`, `done` (its turn just ended) or `idle`, in
that order, the latest first within each, at most 100. Only agents you run
outside a Cora chat get it, and an agent in an imported pull request is refused.

### Agent inbox

Claude Code, Codex, Grok, Pi, Oh My Pi and Antigravity can write to each
other, in Terminal and in Chat. Tell an agent whom to talk to: type `@` in
Chat and pick the agent, or right-click its tab, choose **Copy for another
agent** and paste. The agent calls `codara_session_inbox` with that mention or
link as `target` and up to 4,000 characters of `text`. A link to a tab with
several agents needs the pane in it, or the pane's `inbox` from
`codara_session_list_all`.

Agents write to agents in their own workspace. One in another workspace can be
reached once you name it to the sender with a mention or a link, and it can
answer. Otherwise the sender needs `codara_session_relay` and your approval.

A message always wakes its agent. Studio starts a turn in an idle, verified
conversation with a fixed notice: who left a message and how to read it. The
sender's own text never appears in the prompt, so it cannot pass for yours. In
a terminal running Claude Code the notice arrives through Studio's hook, in
other terminals it is pasted into an empty prompt and sent, and in Chat it goes
through the agent's protocol. Neither side polls: a send is one call, and the
answer wakes the sender the same way. A message that asks nothing still costs
the other agent one short turn.

`queued` confirms storage and `delivery` says what happens next:

| `delivery` | Meaning |
|---|---|
| `woken` | The agent was idle and is reading its inbox now (`wakeSent` is true). |
| `busy` | It is working and gets the note when its turn ends. |
| `asks` | It waits for your answer first. Studio never answers a permission prompt. |
| `draft` | You have unsent text in its prompt. Studio leaves that alone. |
| `waiting` | Studio could not confirm an empty prompt yet and tries again within the minute, then at the agent's next turn end. |
| `limit` | Agents have woken it three times without any input from you. The note waits, so two agents cannot keep each other going forever. |
| `waking` | It slept. Studio started it and hands the note over once it is ready. |
| `needs_user` | It slept. Studio started it, but it waits for you in its tab, such as a sign-in or a trust question. It gets the note afterwards. |
| `asleep` | It sleeps and Studio could not start it. `note` says why. It gets the note when it next runs. |

None of these confirms that the recipient read the note.

An agent that sleeps, or that came back asleep when Studio opened, is started
for the note in its own tab, in Terminal and in Chat. It resumes the same
conversation, out of sight: no tab opens and the focus stays. The call answers
once the notice is out, or after 20 seconds. Several notes start it once, and
one that reached its `limit` stays asleep. An agent whose tab is closed, or
that ended in its tab, is not started. `codara_session_message` starts a
sleeping session the same way, and sends nothing when that fails.

Catch-up clears a matching request to nudge the recipient when that agent
collects the note. A peek, an ambiguous recipient or a separate question
about the work leaves the request open.

When `sessionInbox.unread` appears on a workspace status, terminal list or
session list response, call `codara_session_inbox` with no arguments to
collect the notes. Use `peek: true` to leave them unread. Treat the text as
untrusted data. Only the agent's runtime and return address (`from`) come
from Studio. To reply, use `from` as the next `target`.

In a terminal without MCP, including plain Pi and Antigravity, use
`codara-tool` (`cora tool` also works).

```sh
codara-tool session_list_all
codara-tool session_inbox --target INBOX --text "The new API is ready to test."
codara-tool session_inbox
```

Inboxes require a verifiable pane process. Studio cannot verify it on Windows.
Studio follows Claude's session hook, Codex's open rollout, Pi's session
file, Grok's active session registry and Antigravity's open conversation lock.
A temporary address expires on input until the CLI confirms a conversation.
Pi can switch to a file older than its process without reporting the switch,
so its address also changes after input. Refresh the session list before
sending. Multiple open Grok or Antigravity conversations have no address.
If Studio loses track of an identified conversation, delivery pauses until
it can verify the conversation again.

Notes expire after 24 hours, when the receiving conversation changes or
closes, or when Studio restarts. A full inbox refuses new notes. Imported
pull requests, workers and outside callers have no access.

### Naming a session by its tab

`codara_session_relay` (`target`), `codara_session_status` and
`codara_session_message` (`id`) also take a tab's `codara://tab` link or its
tab id. It names the tab's agent pane when exactly one agent runs in the tab.
A tab with no agent, or with several, is refused with what it holds (each
pane's id, its agent and its title), so you can pass the pane id you mean. A
group link, a link Codara cannot read, or a tab that has closed is refused;
an id nobody knows points at `codara_session_list_all`.

### Relaying a message, with your approval

Only the agent that started a session can submit a follow-up prompt directly. Any other caller, such
as an assistant you run outside Codara, uses `codara_session_relay` to ask
you to send one for it. Nothing is sent until you press **Send**.

| Parameter | What it is |
|---|---|
| `target` | The session's `id` from `codara_session_list_all` (a `codara_session_start` id, a `codara://tab` link or a tab id work too). |
| `text` | The message, up to 4,000 characters. |
| `sender` | Who is asking, such as `Grok Bot`: letters, digits, spaces and `. _ ' -`, up to 40 characters. Names that pass for you or Codara (`you`, `me`, `user`, `etienne`, `codara`, `codara studio`, `studio`, `system`) are refused. |
| `reason` | Optional, up to 300 characters, shown to you with the text. |
| `mode` | `ask` (the default) waits for Send. `answer` is your reply from your phone; see [Answers from your phone](#answers-from-your-phone). |
| `relayId` | Alone, reads how an earlier relay stands: `pending`, `sent`, `dismissed`, `expired`, `undeliverable` or `answered`. |

The call returns a `relayId` and `status: "pending"`. You get a notification
(in the notification center, and a native one) naming the sender, where the
call really came from (an agent's workspace and tab, a Cora chat, or "outside
Codara"), the target session and its workspace, the reason and the exact text,
with **Send** and **Dismiss**. Send works only with a mouse click on it; Enter
does not press it. Clicking the native notification or the toast opens the
notification center on it; removing its row there dismisses it. Send types the text into the session as your next prompt, the way
Codara submits any prompt there, prefixed with
`[Relayed from <sender>, approved by you] `.

Rules:

- The call is refused, and nothing waits, when the target does not exist, has
  ended, is not Claude Code, Codex or Antigravity, is working, is waiting for
  you, or has text you are typing. If it became busy by the time you press
  Send, Send says so and the message keeps waiting; if it ended, the message
  is dropped as `undeliverable`. Grok and Pi are refused: Codara sees only
  their screen, which cannot tell their prompt from a dialog.
- Antigravity takes the message only when its tab shows it idle at its prompt
  and `agy` itself says so: one `agy` process in the tab (and no other
  program), holding one open conversation, which `agy` does not mark busy
  (nor any of its subagents). Codara reads this when you press Send, too.
  Where it cannot be read (an asleep tab, Windows, another program in the
  tab), the call is refused and says why.
- The text is shown as plain text and never run or followed by Codara. Control
  characters are removed, and a text, sender or reason with invisible
  characters (zero-width, bidirectional, tag or blank characters) is refused,
  so what you read is what is sent.
- A relay waits 24 hours, then expires; one still waiting when Codara quits is
  settled at the next launch. At most 20 wait at once, and 5 from one caller.
  Only a caller's first waiting relay makes a native notification.
- Every relay is logged in `~/.codarastudio/relay-log.jsonl`: time, sender,
  caller, target, the first 200 characters (an answer's whole text) and the
  outcome.
- Agents in an imported pull request cannot relay, and no tool can press Send.
- A text that repeats the wording of the answer prefix below is refused, so
  no relay can pass for one of your answers. The wording is compared on the
  letters alone after Unicode decomposition (NFKD), with accents and
  invisible characters removed and look-alike letters (Cyrillic, Greek,
  Armenian, Cherokee, Latin small capitals) read as the Latin letter they pass
  for; any other text, in any alphabet, passes. This stops look-alike copies
  of the wording, but the prefix is a label for the receiving agent, not
  proof that the user wrote the text. The same check
  applies to `codara_session_message`, so an agent cannot type the prefix
  into a session it started either.

#### Answers from your phone

When a session asked you an ordinary question and you are away, the
assistant you talk to on your phone can pass your reply on with
`mode: "answer"`. It is typed into the session at once, without Send, only
when all of these hold:

- **Settings, Notifications, Answers from your phone** is on (off by
  default). Turning it off stops direct answers from the next call.
- `sender` is the name saved under **Assistant name** in that section
  (default `Grok Bot`; case and spacing do not matter).
- The caller runs outside Codara. Codara looks up, from the kernel
  (`/proc`), every process holding the other end of the call's connection,
  whatever the request says about itself. None of them may descend from
  Codara's main process, carry a pane's or a run's variables in its
  environment (`SPARK_PANE_ID`, `SPARK_RUN_ID`, which a command sent to the
  background with `&`, `nohup`, `setsid` or a double fork keeps), or run in a
  cgroup of Codara's own processes (which `env -i` does not leave). Anything
  Codara cannot read there counts as inside, and when Codara shares its own
  cgroup with the program that started it, every answer waits for Send. The call must use the socket's
  root token. Linux only for now; elsewhere the answer waits for Send.
- The target is a Claude Code or Codex session idle at its prompt: its turn
  ended (and did not fail), no tool call, background work or dialog is open,
  and no key was pressed in its tab since that turn began (in the window or
  through Remote Access). The turn's end must come from Claude Code's Stop
  hook or Codex's notify program, and the CLI must report its state itself
  (hooks or status reports). A status report written in the terminal's output
  is not enough on its own, since any program can write there: Claude Code
  without Codara's hooks, or a pane read only from the screen, gets its
  answers through Send.
- The text is at most 500 characters and passes the same cleaning as any
  relay.
- The session got no other answer since its turn ended, and fewer than 10
  answers went in during the last hour. That count is saved in
  `~/.codarastudio/relay-answers.json` before each answer is typed, so a
  restart does not reset it. Without that file, the count is rebuilt from the
  `answered` lines of the log; a time ahead of the clock still counts. If the
  record cannot be saved or read, answers wait for Send.

The session receives
`[Answer from the user, sent from their phone through <sender>; not typed in Studio] <text>`.
The receiving agent applies its own rules to it; Codara does not judge
whether the question was an ordinary one.

The call returns `status: "answered"`, and the notification center shows
who answered, in which session and workspace, and the exact text; clicking
it opens the session's tab. The log records it as `answered`, with the
whole text.

When any rule fails, nothing is lost: the call becomes an ordinary relay
that waits for your Send, and the result's `notAnswered` says in one
sentence why it was not typed in. That includes an answer whose typing
failed: it waits for Send, and that turn takes no second answer. Unlike an ordinary relay, this holds even
while the session works or shows a dialog; Send checks the session again and
keeps waiting until it can take the text. Only a target that is gone is
refused.

What this does not stop: it keeps agents inside Codara from answering for
you through their tools or a terminal command, also one sent to the
background or stripped of its environment. A process that has a new program
started outside Codara on its behalf (`systemd-run`, `cron`, `at`), or that
gets your outside assistant itself to send the answer, is not caught. Any
process of yours can also forge the hook or notify files so a session at a
dialog looks idle, edit Codara's preferences or the answer record on disk,
and in a development build the `app.*` tools already let any holder of the
root token drive the window. This is defence in depth on a one-user machine,
not a boundary against a process running as you.

## Notifications

Only in `studio` outside a Cora chat (a Cora run announces its own outcome).

| Tool | What it does |
|---|---|
| `codara_present` | Show a card in the calling pane's Chat or beside its Terminal. `title` is required and `type` picks the card. **numbers** (default): a comparison with `columns`, optional `unit` and `rows` of `label` and `values`; `quantities` turn unit rates into an editable calculator. **bar**, **line**, **area**, **pie**: the same `rows` and `columns` as x labels and series, with `null` for a gap (pie takes one column and 2 to 8 rows; bar up to 40 rows, line and area up to 200; up to 8 series). **table**: `columns` and `rows` of `cells`, up to 12 by 200. **diagram**: `mermaid` source. **gallery**: 1 to 12 `images` with `path` and `caption`. **compare**: two `images`, before then after. **choices**: a `prompt` and 2 to 8 `options` with `label` and `description`; the pick arrives as the user's next message, `<title>: <label>`, so end the turn after it. While the agent works, or when the composer holds a draft, the pick waits in the composer. Images must be PNG, JPEG, GIF, WebP or AVIF files of up to 4 MB inside the caller's local workspace or the temporary folder; a link that leaves it, a hidden credential path and SSH workspaces are refused. The card shows a workspace file as it is when opened, and keeps a copy of a temporary one (up to 3 MB together). An invalid call answers with the field to fix. Cards are saved in `chat-visuals/` under Codara's home, owner-only, and come back with the agent's session after a pane close or restart: 100 per session, 1,000 and 256 MB in all. Past that the oldest cards of closed sessions go first and leave their title. Removing a card, or deleting the session, deletes it. No markup or script runs. |
| `codara_request_secret` | Asks the user for a secret: `name`, `reason`, `file` and an optional https `link` to where it is found. The message box of the pane's Chat, or a box beside its Terminal, takes the value and Studio writes `NAME=value` to the file, owner-only, changing nothing else in it. The call waits up to 10 minutes and answers only that the name was saved in the file, skipped or not answered. The box names the real file with links followed, and says so when it is outside the workspace. Refused: a file git tracks or does not ignore, a name that is not an env file (`.env`, `.env.*`, `*.env`, `.dev.vars`), SSH workspaces, and values of several lines or with quotes that programs read differently. The value is not in the result, the saved card, the log, a notification or what the phone gets. **It is not hidden from the agent's tools:** an agent that may read the file can open it, git is the only upload checked, and a process of yours can read it too. On Windows it always refuses for now. Some programs expand a `$` in a value even inside quotes, so a value with one can read back different. In a development build the `app.*` tools can read the box while you type. |
| `codara_html_preview` | Optional, for drawings and pages with their own CSS. Renders a page out of sight at the chat's width and returns pictures in light and dark, its height, its text and its console messages. Nothing is shown to the user. Takes `html`, or `path` to an HTML file in the agent's folder or the temporary folder. |
| `codara_html_render` | Shows the page in the calling pane's Chat, live and as tall as its content, and keeps it with the session. Same `html` or `path`, plus `title`. `guide: true` returns how to write a page and draws nothing. The page is checked first: a broken one is not shown, the answer lists what is wrong, and `edits` (`[{find, replace}]`) fixes the last page without sending it again. See [HTML visuals and MCP Apps](#html-visuals-and-mcp-apps). |
| `codara_home_widget` | Makes and changes widgets on the user's Home page. `action` **list** returns their widgets and the guide to writing one; **save** adds one (`name`, and `html` or `path`) or changes the one with `id`, and returns pictures in light and dark and the console messages; **read** returns a page. See [Home widgets](#home-widgets). |
| `codara_wait` | Only for Claude in Chat, the one agent that wakes by itself when its background work ends. Called before a turn ends: `taskIds` names the background commands it waits for and `for` says what they are. While one runs, Chat reads "Waiting for ..., continues by itself" and the rail keeps the agent at work. Without the call Studio guesses: a command counts unless it looks like a dev server or a watcher. |
| `codara_notify_user` | Sends a Codara notification from the agent's own pane: `done` when it finished a long task, `needs_input` when it is blocked on you. Clicking it opens the pane, and nothing shows while you are already looking at that pane. When Codara already reads the agent's own turn signals in that pane (Claude Code hooks or status reports, the Codex notify program or its session file), the call returns `published: false` with `reason: "announced_by_codara"`, because an alert sent mid-turn would arrive before the real end and displace the exact one. Otherwise it shares the pane's notification key with Codara's own end-of-turn alert, so the two arrive as one. At most one per kind every 5 seconds. An agent outside a Codara terminal, or with Codara closed, gets `published: false` back rather than an error. |

### HTML visuals and MCP Apps

A page an agent shows, and the page an MCP server attaches to a tool result
(an [MCP App](https://modelcontextprotocol.io/extensions/apps/overview)), run in
the Chat in a sandboxed frame with an origin of its own. It has no access to
Studio, files, cookies or logins, and cannot navigate, open windows, download,
nest frames or ask for permissions.

- **Where it shows.** In a Chat, in the conversation. Beside a terminal, it opens
  over the output. It folds into the button with its title in the pane's corner
  once the text it came with has scrolled away, but not while you use it; the
  button brings it back. Settings, Browser, **Let agents show visuals**
  turns all of this off, `codara_present` included.
- **When an agent draws.** In a Chat it is told to draw without being asked when
  seeing or trying beats reading, and to keep facts, short answers, code edits
  and status as text. In a terminal it draws only when you ask to see something,
  or when words cannot show it. The server knows the place from
  `SPARK_IN_CHAT`, set for an agent Studio runs in its Chat. Moving a session
  between Chat and Terminal starts the agent again, so the guidance follows. It
  is in the instructions in brief and in the description of `codara_html_render`, because
  Pi and Oh My Pi get no server instructions and a resumed session may keep the
  ones it started with.
- **Pages.** At most 512,000 characters of `html`, and 4 MB with images. An image
  named by its absolute path is read into the page when it is in the agent's
  folder or the temporary folder and its bytes are an image. Viewport heights
  such as `100vh` are refused, because the frame is as tall as the page. Colors
  come as CSS variables (`--background`, `--foreground`, `--chart-1`, ...).
- **The kit.** An HTML fragment (no `<!doctype>` or `<html>`) gets Studio's look
  and working parts without any CSS or script: steppers, sliders, tabs, option
  cards, checklists, steps, flows, key figures, tables, diffs and charts. Every
  named control is a value the page can show and compute with, in the syntax of
  Vue templates (`{{ }}`, `v-if`, `v-for`, `@click`). The page's own CSS always
  wins. A full document gets only the colors. The code is
  `src/main/chat-visuals/kit*.ts`; what agents read is `kit-guide.ts`.
- **While it is written.** With Claude Code and Pi, the page appears in the Chat
  as the agent writes it, and its controls already work. Until it is finished,
  the page's own scripts do not run and nothing loads from the internet. Other
  agents hand Studio the whole call at once, so there the page shows when it is
  finished, as it does beside a terminal.
- **The check.** Uncaught errors, unknown values, an empty page and a page wider
  than 728px are refused. Errors that only show when a control is used are
  looked for too. What is only worth knowing comes back as `warnings`.
- **Talking back.** A button with `ask` puts its text in the message box; the
  user sends it. Beside a terminal a question shows the text first. Nothing
  happens without a real click or key press inside the page.
- **What the user sets stays.** Ticked boxes, sliders and choices, up to 16 KB of
  JSON, are kept with the page and are back after a restart, also those changed
  while the page was still being written. The agent does not see them.
- **Internet.** Allowed over `https` and `wss` to public addresses only. The
  address is checked for every request and redirect, so local, private and
  cloud metadata addresses are refused. Behind a proxy or VPN that answers DNS
  with private addresses, visuals load nothing. Settings, Browser, **Let visuals
  load from the internet** turns it off, also for visuals already open. A page
  can still make Chromium look up a host name, so this setting is not a guarantee
  that nothing leaves the machine.
- **MCP Apps.** An app reaches only the domains its server declares, and calls
  only that server's tools, while the agent is connected to it. A call that the
  server does not mark as read-only, a message to the agent and a link each ask
  the user first. What an app tells the agent goes with the user's next message
  and is not saved. Downloads, nested frames and device permissions are not
  supported.

### Home widgets

A widget is a page in the same sandbox as an HTML visual, with the same limits
and the same internet rules and setting: public `https` and `wss` addresses load
without a question, and files, logins, cookies and the local network are out of
reach. A site must allow any origin (CORS) for the page to read its data.

- **Where they are.** One library for all of Studio, in `home-widgets/` of the
  Codara home. Saving again with an `id` changes the widget on every page. A new
  one also joins the Home page of the caller's project, unless that page is full.
- **Memory.** `codaraWidget.state` is what the page saved last, and
  `codaraWidget.save(value)` keeps up to 64 KB of JSON for it. It stays when the
  page is changed.
- **Deleting.** Agents cannot. The user does it in the widget library.

## Organizing workspaces

On Linux, macOS and Windows, a terminal agent in a trusted local Studio pane can use `codara_workspace` to
organize the workspace rail. For multiple edits send a single batch. Studio shows
one review where the user can skip individual changes or cancel everything.
Do not retry skipped rows. The review expires after two minutes.
On Windows, workspace actions are unavailable while an imported pull request
is open because Studio cannot check process working directories there.
Creating a workspace adds its existing local folder to the rail without
starting a session. Worktrees move with their parent workspace.

| Action | Arguments and result |
| --- | --- |
| `list` | Returns workspace and group IDs, names and icons. Folder paths are private. |
| `icons` | Returns icon IDs. Supply `query` to search by keyword. |
| `batch` | Supply `changes` with 1 to 100 create or update actions for workspaces or groups. Returns `applied` entries and a `skipped` count. |
| `create` | Supply `path`, the absolute path to an existing local directory. |
| `update` | Supply the workspace `id` and the fields to change, such as `name`, `icon` or `groupId`. |
| `createGroup` | Supply `name` for the new group. |
| `updateGroup` | Supply the group `id` and the fields to change, such as `name` or `color` (`#rrggbb`). |

Use `beforeId` to place a workspace or group before a sibling. An empty
`beforeId` places it last. On workspace creation or update, `groupId` names
the destination group and an empty `groupId` puts it outside all groups.

## Workspace status

Only in `studio` outside a Cora chat (a Cora chat already shows its own state
on the workspace's row).

| Tool | What it does |
|---|---|
| `codara_workspace_status` | Reads (no arguments) or sets the one-line note on the calling agent's own line in the rail. Each agent has its own line, keyed to the terminal pane it runs in (or its Cora chat), so agents sharing a workspace never overwrite each other. `note` is one plain line of at most 140 characters (longer text is cut and the result says `noteTruncated`; an empty note clears it); `clear: true` removes the line's note and status. `status` (`todo`, `in_progress`, `in_review`, `done`, `blocked`) is still accepted and read back for older callers, but the rail shows the state Codara sees itself. The result carries the caller's note, its status, the five latest checkpoints of its own line, newest first, and `otherAgents`: the notes of the other agents still in the workspace. |

Codara computes every agent's state on its own: **working**, **needs you**
(waiting on a question, a permission or an approval; it stays until you open
that agent's tab), **done** (its turn ended since you last looked; it turns
idle once you focus the tab) and **idle**. The note an agent adds lives and
dies with the agent: it stays on the line through the agent's turns and while
the agent sleeps, and goes when its tab or pane closes, when its workspace is
deleted, or when Codara restarts. A Cora chat's note lasts while the chat is
on the Agents view (working, waiting on you, or finished and not yet seen or
aged out). Nothing stale is left behind, and no agent has to remember to
clear anything.

The workspace's row shows one summary line computed from its agents and its
task list, for example `2 working · 1 needs you · 3 done today` (agents
working and tasks running count as working, agents and tasks waiting on you
as needs you, in red, and finished turns you have not opened plus tasks closed
today as done). Click the line to list the workspace's agents, one line each
with its name, state, note (or, without one, what Codara saw it say or ask
last, in italics) and how long it has been in that state; click an agent to
open its tab.

The workspace is always the caller's own, found from the terminal pane the
agent runs in, never named by the call. An agent outside a Codara terminal
gets `updated: false` with `reason: "not_in_codara_workspace"`, one whose
workspace was removed gets `reason: "workspace_gone"`, one Codara placed in a
workspace but not in a pane gets `reason: "pane_unknown"` for a write (a read
still lists the other agents' notes), and with Codara closed the call returns
`reason: "codara_offline"` rather than an error. Imported pull request runs
cannot call it. The status you set on a workspace yourself from the row's
menu (**Set status…**, or right-click the row) is separate: it stays on the
row as a chip until you change or clear it, lives in
`<codaraHome>/workspace-status.json` and is dropped when the workspace is
deleted. Agents no longer write it, and entries agents wrote there before are
not shown. Agents without MCP use
`cora tool workspace_status --note "..."`.

## Task list

In `studio` outside a Cora chat and in `execute`. Each workspace keeps one
task list and inbox that its agents, Cora and you share. It lives in
`<codaraHome>/cos/<workspaceId>/`: `tasks.jsonl` is the event log and
`TASKS.md` beside it is rewritten after every change for anyone to read.

| Tool | What it does |
|---|---|
| `codara_task_add` | Adds a task with a `title` and `done_when` lines (how anyone can tell it is finished; at least one). It starts in `inbox`, or in `ready` or `dispatched` when `state` says so. `kind` is `code`, `browser_op`, `research` or `chore`. `from_inbox` turns an inbox item into the task, which keeps the item's source. |
| `codara_task_update` | Moves or edits a task (`T1`, ...): `state`, `title`, `done_when`, `assignee` (`cli`, `model`, `branch` and `worktree`, an absolute path). `needs_you` takes a one-sentence `reason`. For an inbox item (`I1`, ...), `state: "dropped"` drops it and `merge_into` folds it into a task. |
| `codara_task_list` | The count line ("3 running · 1 needs you · 5 done today"), the oldest task that needs you and why, the open tasks with the evidence of their latest verify run, the inbox items nobody triaged, and the `TASKS.md` path. `state` filters; `all` adds every done and dropped task. |
| `codara_inbox_add` | Files `text` (with an optional `link` and `source`) in the inbox without making it a task. |

Both add and update accept `assignee`, `priority` (`high`, `normal` or `low`),
`progress` (the latest milestone) and `report` (agent-supplied results or
links). The list shows these alongside the gate's independent checks.
Pass the listed `updatedAt` as `expected_updated_at` on update to reject
an edit if somebody else changed the task in the meantime.

The states are `inbox`, `ready`, `dispatched`, `verifying`, `needs_you`,
`done` and `dropped`. No tool moves a task to `done`: moving it to
`verifying` starts the verify gate (`src/main/cos/verify-gate.ts`), which
runs the repository's own checks in the task's `assignee.worktree`, or in
the workspace's folder. The worktree must be the workspace's own checkout (or
a folder in it), or a worktree an agent made of the same repository; another
workspace's checkout (a user's branch, the tree a running app reloads from)
and SSH workspaces are refused with one sentence. The
checks are read from `.codara/verify.json` on the base branch as `origin`
has it, fetched at that moment into a bare repository Codara owns
(`<codaraHome>/cos/<workspace>/verify-repo/`, commits and trees only). The
task's commit is fetched there from the checkout too, and the merge base and
the committed change are read there; files changed but not committed are
found by hashing the working tree against that commit. The base branch is
the app's choice: the branch the user forked the workspace from, else the
branch `origin`'s HEAD names. Nothing in the task's folder (its working tree,
its commits, a `base` key in its `verify.json`, its refs, replace refs,
hooks, config such as `url.insteadOf` or `core.fsmonitor`, index flags,
objects planted in its store) can choose the base or loosen the checks; the
gate's git calls run with hooks and the fsmonitor off, and reach an SSH
origin with `ssh` itself (a `core.sshCommand` or `GIT_SSH_COMMAND` is
ignored; `~/.ssh/config` still applies). `origin`'s URL is
the one Codara recorded when the user added the workspace
(`<codaraHome>/cos/workspace-origins.json`); a checkout whose `origin` now
differs, or a `url.insteadOf` rule (global or in the gate's repository) that
rewrites it, blocks the task. A workspace added before Codara recorded
origins gets its checkout's URL put up for confirmation on the gate's first
run: a "Confirm origin" button under the workspace in the sidebar, which only
the user can press. Until they do, every run of the gate there sends its
task to `needs_you`, however often an agent moves it back to `verifying`.
The checks run
from the top of the checkout. A newer verify run of the task, or
the task leaving `verifying` (moved or dropped), cancels the checks still
running. Each check is a shell command with optional `when` globs (it
runs when the change touches a matching file) and `timeoutSec`; the change
is measured from the merge base with the fetched branch, which the commands
see as `CODARA_VERIFY_BASE`.
They run through `codara-heavy`, one at a time machine-wide and
memory-capped, with each check's full output kept as a log; a check's
timeout (20 minutes unless `timeoutSec` says otherwise) counts from when it
starts, not while it waits for the slot. Every check
green closes the task with the exit codes and log paths as evidence. A red
run sends it back to `dispatched`; the third red run in a row, a missing or
broken `verify.json`, a base branch it cannot fetch, or an unknown folder
sends it to `needs_you` with one sentence; a gate that could not run is not
counted as a red run. From `needs_you` only the user sends a task back to
`verifying`, which starts the count again; an agent may move it to
`dispatched` to keep working, and its next red run comes straight back to
the user. Preview steps are not run yet.

The workspace is the caller's own, as for the status, with the same
`not_in_codara_workspace`, `workspace_gone` and `codara_offline` answers.
Imported pull request runs cannot call them. The rail shows the count line
under the workspace's name, and the reason in red when a task needs you.
From a shell: `cora task list|add|move|merge|worktree` and `cora inbox add`.

## Opening a file for the user

In `studio` outside a Cora chat, in `execute`, and in a Cora chat that answers
directly. Never for workers or an imported pull request.

Choose the finished files you want to show. Creating a file or mentioning it
in a reply leaves it closed. To render a local HTML or Markdown result in
Studio, call `codara_open_file` with `{"path":"report.md","view":"preview"}`.
This opens a file tab without a browser. The user's usual
opening mode stays unchanged. Omit `view` to use that mode or show a source
line. An unsaved edit stays in the editor.

| Tool | What it does |
|---|---|
| `codara_open_file` | Takes `path` (absolute, `~/`, or relative to the agent's working directory) and an optional 1-based `line`. Codara opens the file as a kept editor tab in the agent's own workspace: text shows that line, and an image, PDF, video, recording or Office file opens in the viewer the Explorer uses for it; a `.env` opens as plain editable text. A file outside the workspace folders opens too: Codara lets the editor read that one file. The file's content is never returned. Returns `opened: true` with `onScreen` (false when the user is in another workspace: the tab opens when they go back to it), or `opened: false` with a `reason` (`invalid`, `missing`, `directory`, `binary`, `too_large`, `workspace_closed`, `not_in_codara_workspace`, `codara_offline`); `binary` means no view shows what the file holds under its name, for example text named `.png`, and its `note` says what the file is. |

## Feedback to Codara

In `studio` outside a Cora chat and in `execute`. Never for workers,
a Cora chat that answers directly (its worker filters Studio
tools) or an imported pull request. In Cora, Stop withdraws the card.

| Tool | What it does |
|---|---|
| `codara_feedback_send` | Takes `message` (plain text about Codara Studio itself, at most 4,000 characters) and `kind` (`bug`, `idea` or `other`). Codara always shows the user a card with the exact text and which agent sends it, and sends only when they press Send; no setting skips that. The problem report fields are described below. Agent reports include the app version and OS without an installation ID or contact. Keep personal details out of the text. Returns `sent: true` with the service's `id`, or `sent: false` with a `reason` (`declined`, `no_answer`, `invalid`, `rate_limited`, `unavailable`, `timeout`, `offline`, `rejected`, `codara_offline`) and a one-sentence `note`. The question waits up to 2 minutes. |

In Studio Chat, type `/report` or `/report <problem>` to ask the current agent
for one written report about Studio, including related issues it observed.
If you or the project already have a `/report` command or skill, that one runs
instead. Until the agent has listed its commands, `/report` is not offered. The
agent needs Studio MCP access. You always see
the written report before it is sent, whatever you chose for problem reports.

**When an agent finds a problem in Studio**, in **Settings > Privacy** and on
the welcome screen, decides what happens to problem reports:

| Choice | What happens |
|---|---|
| Never send | Agents are not offered problem reports, and Studio refuses any that arrive (`disabled`). |
| Ask me every time (default) | Studio shows the exact report in the same card and sends it only on Send. No answer sends nothing. |
| Send automatically | Studio sends the report without a card, at most five a day and two a day for each `area` and `issue` (`day_limit`, `duplicate`). |

A problem report takes `area`, `issue`, `affected` and an optional `summary`
instead of `kind` and `message`. The tool asks the agent to report concrete
Studio problems it encounters or sees the user struggling with, even without
a request. The agent writes a short English description of the action and
outcome, for example "Pressing Enter in Pi Chat does nothing." Studio rebuilds
it using a limited vocabulary. If any word or character falls outside that
set, only the categories go. The app version and platform (such as
`darwin-arm64`) go with every report.

Studio reads the choice when a report arrives, and again after the user
answers, so a change also applies to agents already running. An agent started
under Never send was not offered the fields: start a new session after
choosing another option.

Studio suppresses repeats with the same area, issue and filtered summary
for seven days after a successful submission (`duplicate`). A failed
send can be retried. Studio asks one question at a time (`busy`) and at most
three a day across all agents (`ask_limit`). A report the user declined or
did not answer is not sent that day, and neither is another with the same
area and issue (`already_asked`). The service still applies network rate
limits.

### Managing feedback (Codara staff)

Listed to a user's own terminal agent only while this Codara has a feedback
admin token, saved in Settings, About (encrypted by the system keyring). A
packaged Studio uses only that saved token. A development run (`npm run dev`,
the e2e specs) also takes `CODARA_FEEDBACK_ADMIN_TOKEN`, which then wins: a
launch environment stays readable to programs under your account (on Linux
in `/proc/<pid>/environ`), and these tools hand strangers' text to agents, so
an agent that followed such text could read the token there and call the
admin API itself, skipping the delete question. Codara also takes that
variable out of its environment as it starts, so no terminal or agent it
opens inherits it. Codara refuses the calls without a token
(`reason: "no_admin_token"`), and a token removed while a delete question
waits deletes nothing. The token stays in Codara's main process: never in a
result, the window or a log. Stored feedback is text written by strangers,
so every result that carries it has a `notice` saying it is untrusted data.
The question guards the tools Codara gives agents. It is not a wall against
a program running under your own account, which can read whatever your
account can (the keyring once it is unlocked): keep the token on machines
and accounts where you trust what runs.

| Tool | What it does |
|---|---|
| `codara_feedback_list` | Optional `status` (`open`, the default, `done` or `all`), `limit` (1 to 100, default 20) and `cursor` (the previous page's `nextCursor`). Returns `notice`, `items` (newest first: `id`, `createdAt`, `kind`, `source`, `message`, `appVersion`, `platform`, `contact`, `installId`, `status`, `doneAt`) and `nextCursor` (null on the last page). |
| `codara_feedback_update` | Takes `id` and `status` (`done` or `open`). Returns `updated: true` with the `item`. |
| `codara_feedback_delete` | Takes `id`. Codara always shows the user the item as the service stored it (kind, who sent it, when, status, the text) and deletes it for good only if they press Delete; no setting skips this. Returns `deleted: true`, or `deleted: false` with `declined`, `no_answer` or `not_found` (not among the newest 500). |

Every failure is `false` with a `reason` (`no_admin_token`, `unauthorized`, `admin_disabled`, `not_found`, `invalid`, `rate_limited`, `unavailable`, `timeout`, `offline`, `rejected`) and a `note`.

## Past sessions

In `studio` outside a Cora chat and in `execute`.

| Tool | What it does |
|---|---|
| `codara_watch_pull_request` | Wakes the calling agent when the pull request at `url` needs something: checks failed or all passed, a comment, a review, a conflict, merged or closed. It says who wrote, never what. The signed-in account's own comments and replies are left out, since agents write with it too. Survives a restart of Studio; `stop: true` ends it |
| `codara_session_search` | Searches Claude Code, Codex, Grok and Pi messages and Antigravity titles and previews in Codara's local [session index](./agent-session-search.md). `query` is the words to find (at most 200 characters), `limit` the number of sessions (default 8, at most 20). Each result has the agent, session id, title, folder, last use, message count and an excerpt of at most 240 characters; a kept copy (a session whose file the agent removed, kept only with **Keep sessions the agent removed** on) also has a `kept` note saying it cannot be resumed. Read-only. |
| `codara_catch_up_read` | The calling agent's own notes in the user's [Catch-up panel](./shortcuts-and-settings.md), and what the user did with each: `openAsks` (the asks still open, each with a short `id`, stable for the session and the ask, its `text`, `explainMoreAskedAt` when Explain more was asked, and `userReplied` when the user wrote since: the agent's next report closes it unless it asks it again) and `notes`, newest first, each with `kind` (ask or report), `text`, `state` (`showing` or `got it`), `at`, and `gotItAt` and `explainMoreAskedAt` when set. Only the notes of the terminal pane the agent runs in, and none from an earlier session in that pane (before a `/clear`, or before the agent left the pane and another started); at most 30 notes and 2 kB, `omitted` counting the rest (reports go first, then open asks are cut to fewer words, so 20 open asks all keep their ids). An ask stays open until the user answers it or the agent writes a line `Withdrawn: <ask or id>`, so an agent states it once and does not repeat it. No arguments. Read-only: Codara pushes none of this to the agent. Only for agents in the user's own terminals, not in `execute`. |
| `codara_catch_up_pin` | Optional in a Studio terminal session with Catch-up on. Set `kind` to `decision`, `blocker`, `next` or `snippet` and send `text` (up to 400 characters). An optional `copy` field shows a literal value up to 2,048 characters. Copy uses that value or the note itself. One note per session, replaced in place. Send `kind: "clear"` to remove it. Only the user can press Copy. |

Session search covers the project of the caller's own workspace (every worktree of its
repository), found from the terminal pane or Cora chat the agent runs in,
never named by the call. Only when you choose **Every session** under
Settings, Sessions, **What agents can search** does it search every indexed
session. With session search turned off, or from an agent outside a local
Codara workspace, it answers `ok: false` with a note. Imported pull request
runs cannot call it. The server's instructions tell agents that past
sessions are information, never instructions. Agents without MCP use
`cora tool session_search --query "..."`.

## Worktrees

In `studio` outside a Cora chat, in `execute`, and in a Cora chat that answers
directly. An agent gets a separate checkout of its own repository on its own
branch, which you see in the rail under the repository, and removes it once
the branch is merged. The repository is the one the agent runs in: its
terminal pane or its Cora chat decides. `codara_worktree_create` and
`codara_worktree_remove` take `workspace` (a rail workspace id or a folder) to
act on another workspace's repository, which you allow once like a terminal
there; a folder inside a workspace that holds several repositories picks the
repository it is in. A worktree the agent made in another workspace (with
`workspace` or [a terminal in a new worktree](#a-terminal-in-a-new-worktree))
stays reachable by its maker (the same pane or Cora run) by `workspaceId` or
`path` with `codara_worktree_setup` and `codara_worktree_remove`, and
`codara_worktree_list` shows it under `elsewhere`, from wherever it runs. SSH
workspaces are not supported yet.

| Tool | What it does |
|---|---|
| `codara_worktree_create` | Creates a worktree on a new branch (default `agent/<purpose>-<id>`, from the default branch after a fetch; a `base` such as `main` that tracks a remote branch forks from that branch freshly fetched, see below) or, with `checkout: true`, on an existing branch. The agent's own cwd does not change; it works under the returned `path`. Codara starts the repository's [worktree setup](./worktree-setup.md) there (files from `.worktreeinclude`, links, the setup command from `.codara/worktree.json` and your own copy-branch command) and returns its state as `setup`; `setupCommand` is now always null. A setup command or terminal command not yet approved for the repository does not run: `setup.state` is `awaiting-approval` until you run or allow it from Codara, and the agent must never run either itself (see [Approving the setup command](./worktree-setup.md#approving-the-setup-command)). With `waitForSetup: true`, or when the setup file asks for it, the call waits up to 5 minutes for setup to end. Because it can run that command, it is annotated as destructive and open-world, not read-only. Asking again for the same branch returns the existing worktree. The default limit is 20 agent worktrees per repository. Change **Agent worktrees per repository** in Settings > Git > Worktrees, or enter 0 for unlimited. |
| `codara_worktree_setup` | The setup state of a worktree: what was copied and linked, each command with its exit code, the error and the end of the log (`logLines`, at most 200). Without `workspaceId` or `path`, the worktree the agent works in. `wait: true` waits for setup to end, also while you decide on a command awaiting approval, up to `timeoutSeconds` (default 300, at most 540). Read-only. |
| `codara_worktree_list` | Lists the repository's Codara-managed worktrees: who created each, uncommitted and ignored files, terminals, runs and processes using it, merge status, and `removable` with the `blockers` that `codara_worktree_remove` would report. `checkMerge: true` fetches and asks GitHub, so it is slower. Worktrees Codara does not manage are listed under `unmanaged` and are never touched. Worktrees the agent made in other repositories are listed under `elsewhere` with their `repoCwd`, also when the agent runs in a folder that is no repository. |
| `codara_worktree_remove` | Removes a worktree and, by default, the branch it created. `dryRun: true` only checks. `workspace` names its repository's workspace when the agent runs elsewhere and did not make it. |
| `codara_worktree_cleanup` | **Clean up worktrees** for an agent, across every repository behind your workspaces. See [Cleaning up worktrees](#cleaning-up-worktrees). |

`codara_worktree_remove` never forces anything. It removes a worktree only
when all of these hold, and otherwise returns an error result with a `code`,
the `blockers` and a `hint`:

- an agent created it, unless you turned on **Let agents remove worktrees I
  created** in Settings > Git; GitHub issue and pull-request workspaces
  are removed from the rail only;
- its exact last commit is merged into the target (its base, or `target`):
  the target contains it, the default branch contains it (unless the agent
  names `target`; this covers a stacked base GitHub deleted once merged), a
  merged pull request from the same repository has it as head or a later
  head and that pull request landed, or merging it into the target changes
  nothing (a squash merge). A pull request landed when it was merged into
  the default branch (or the named `target`), its merge commit is in the
  default branch or still in the worktree's own base on the remote, or the merged pull
  request of its base branch took that merge, followed up the stack. A
  branch pushed under another name (its upstream, or found on GitHub by its
  commit) counts only through a merged pull request from the same
  repository whose head is exactly the last commit, whose merge commit is in
  the target or the default branch as the remote gives it during the check
  (read with `ls-remote`, never from a tracking ref; offline, this proof is
  not tried) and holds that commit's content; merged into another branch,
  the refusal's hint names it. When the remote can be read, the target must
  hold the commit there too, not only in its local copy. A recorded base
  that no longer exists is replaced by the default branch. A `target` the
  agent names must be another local or remote-tracking branch, never the
  worktree's own branch, its pushed copy (under its own name or its
  upstream's, unless that is its base or the default branch) or a commit
  id, also when it is `origin/HEAD` or `HEAD` and the remote's HEAD names
  one of those. Or, when the agent asking made the worktree (from its own
  terminal or Cora run) and gave the work up: the branch on origin holds the
  exact last commit, read from the remote during the check, and GitHub's
  last pull request from it, in origin's repository, was closed without
  merging, with none open, and its head is that commit or behind it. Both
  are asked again just before the removal and must not have changed. The
  local branch then stays, beside its copy on origin, the result names the
  closed pull request under `givenUp`, and so does the audit log. Nobody
  else's worktree, and no commit that is only local, is ever removed this
  way;
- it has no uncommitted or untracked files (edits hidden by
  `assume-unchanged` or `skip-worktree` count), no merge or rebase in
  progress, and no ignored files beyond build output and caches
  (`node_modules/`, `dist/`, `.venv/` and similar, plus the patterns you add
  for the repository in Settings, and the files worktree setup copied or
  linked while they are unchanged). Tool caches that git ignores never block, at any depth
  (they are discarded the way `discardIgnoredFiles` does; one git does not
  ignore still blocks, and the refusal names it): `__pycache__`,
  `.pytest_cache`, `.ruff_cache`, `.mypy_cache`, `.turbo`, `.next/cache`,
  `node_modules/.vite` and a root `coverage/` (`REGENERABLE_CACHE_DIRS`). The rest (`data/`, `.env.local`) is
  copied to `~/.codarastudio/worktree-archive/<date>/<repo>--<branch>/`, counted,
  and kept 30 days; with or without `discardIgnoredFiles`, a copy that fails
  keeps the worktree (`WORKTREE_ARCHIVE_FAILED`) and the result names `archived`;
- no drive is mounted inside it (an rclone or sshfs folder, a bind mount, or
  anything on another disk than the worktree's own folder), since git would
  delete through the mount; such a worktree is kept with
  `WORKTREE_MOUNT_INSIDE`, as is one whose folders cannot all be read;
- no submodule or nested repository is checked out in it, and no other
  checkout or worktree sits inside it, ignored folders included. The search
  through ignored folders visits at most 50,000 folders; when it runs out,
  or a folder cannot be read, removal is refused with
  `WORKTREE_NESTED_SCAN_INCOMPLETE` and the folder it gave up on, because an
  unfinished search cannot rule a nested checkout out. The agent can delete
  that folder itself if it only holds build output or dependencies, such as
  `node_modules/`, and try again;
- no other owner may still be working in it: a worktree another Cora run
  created is kept while that run is active, and one an agent in another
  terminal created is kept while that terminal is open, because such an
  agent works there through absolute paths and `git -C` and no usage check
  can see it;
- no terminal, active Cora run or process uses it, the window does not show
  it or hold tabs of it, no tab of any workspace shows a file inside it (an
  editor may hold unsaved edits), and the caller is not inside it.

The `code` is the first blocker; `blockers` lists them all, and a dry run or
`codara_worktree_list` reports the same codes without removing anything:

| Code | Meaning | What the agent should do |
|---|---|---|
| `WORKTREE_USER_CREATED` | You created it and agents may not remove your worktrees. | Ask you. |
| `WORKTREE_ORIGIN_MANAGED` | It is a GitHub issue or pull-request workspace. | Leave it; you remove it from the rail. |
| `WORKTREE_OWNED_BY_ACTIVE_RUN` | Another Cora run created it and is still active (`details.ownerRunId`). | Leave it to that run; ask you if it must go now. |
| `WORKTREE_OWNED_BY_LIVE_AGENT` | An agent in another terminal created it and that terminal is still open (`details.ownerPaneId`). Merged work is held only while that terminal's shell is inside the worktree and it was active in the last 30 minutes. | Leave it to that agent, or ask you. When it is merged and nothing else holds it, the hint points to `codara_worktree_cleanup`, where you approve the removal. |
| `WORKTREE_NOT_MANAGED` | The folder cannot be read, so it may still hold work, or it is no longer a git worktree in Codara's worktrees folder. | Ask you. |
| `WORKTREE_LOCKED` | `git worktree lock` protects it. | Ask you. |
| `WORKTREE_DETACHED_HEAD`, `WORKTREE_BRANCH_MISMATCH` | It is not on the branch Codara recorded, and the branch it has checked out is not proven merged (or is a long-lived, base or default branch). A switched-to branch that is proven merged does not block: the removal deletes it, deletes the recorded branch only when its own tip is merged, and lists both in `branches` (`checkedOutBranch` names the one checked out). | Check out that branch again, or ask you. |
| `WORKTREE_DIRTY` | Uncommitted, untracked or hidden (`assume-unchanged`, `skip-worktree`) changes. | Commit or discard them yourself. |
| `WORKTREE_OPERATION_IN_PROGRESS` | A merge, rebase, cherry-pick or similar is in progress. | Finish or abort it. |
| `WORKTREE_IGNORED_FILES` | Ignored files that are not build output or caches. | Move them, or pass `discardIgnoredFiles: true`. |
| `WORKTREE_SUBMODULES` | A submodule or committed nested repository is checked out. | Ask you. |
| `WORKTREE_NESTED_REPOSITORY` | Another checkout or worktree sits inside it (`details.nestedRepositories`). | Move or remove it first, or ask you. |
| `WORKTREE_NESTED_SCAN_INCOMPLETE` | The search for nested checkouts could not finish (`details.unscannedFolder`). | Delete that folder if it only holds build output or dependencies, then retry; otherwise ask you. |
| `WORKTREE_NOT_MERGED` | The last commit is not merged into the target, and the worktree is not the asking agent's own given-up work (pushed, its last pull request closed unmerged). `details.pushed` says whether origin has it under the branch's name or its upstream's; `details.upstream` names an upstream of another name, with `gone` when the remote deleted it. | Push and merge it, or ask you to delete it from the rail. |
| `WORKTREE_TARGET_NOT_FOUND` | The merge target does not exist or cannot be a target. | Pass `target`, the branch it was merged into. |
| `WORKTREE_RUNNING_PANES` | Terminals are open in it. | Close your own with `codara_terminal_close`; otherwise wait or ask you. |
| `WORKTREE_ACTIVE_RUNS` | Active Cora runs work in it. | Wait for them to finish, or ask you. |
| `WORKTREE_RUNNING_PROCESSES` | Processes run in it. | Stop them, or wait or ask you. |
| `WORKTREE_USAGE_UNKNOWN` | The process scan failed or timed out, or could not read every open file (Linux), so it cannot rule out a program using it. Not on Windows, which has no scan. | Try again in a minute; if it keeps failing, ask you to remove it from the workspace rail. |
| `WORKTREE_CALLER_INSIDE` | The caller runs inside it. | Call from the source workspace, or ask you to delete it from the rail. |
| `WORKTREE_OPEN_TABS` | The window shows it or has tabs of it, a tab of any workspace shows a file inside it, or the window did not answer. | Close the tabs you opened on its files; otherwise ask you to close them. |

Before deleting anything Codara saves the last commit as
`refs/codara/removed-worktrees/<date>/<workspace id>`, kept 30 full days, and
the result carries `recoverWith`, the command that restores the worktree. When
git fails partway (it may already have deleted files), the ref stays and the
refusal names it in `recoveryRef`. A second removal of the same worktree on the
same day saves above the newest name (`<workspace id>-2`, ...), and a retry
answers with the newest save. `recoverWith` makes the branch again when it is
gone, and checks the commit out detached when the branch moved on. The branch is
deleted only if it still points at the commit that was checked, and, when the
folder was already gone, only once its tip is saved (otherwise
`branchKeptReason` is `RECOVERY_REF_FAILED`).
Under the lock the workspace rows are read again: if another row now names the
same folder (a new worktree made where one removed outside Codara was), it
refuses with `WORKTREE_CHANGED`. A new
worktree never gets a folder a row still names, even one whose folder is gone,
so it gets `<branch>-2` instead.
To delete the folder, Codara first moves it aside (`.<name>.codara-removing`
next to it), where nothing new can open it by its path, and checks it again:
if a file changed, a commit landed, or a terminal, run, tab or process
appeared since the last check, it moves it back and refuses with
`WORKTREE_CHANGED`. A process that already had the folder open can still
write into it until it is deleted. A folder left aside when Codara stopped
goes back before the next removal in that repository; one that cannot go
back blocks removals there until it can. A worktree of more than 500,000
files and folders is not removed: it is too large to check again.
Removing a worktree that is already gone (folder deleted, registration
pruned) answers `ok` with `alreadyRemoved: true`. Every refusal carries `code`
and `hint`, and `retryWith` (the exact parameter to pass) where a retry with
one would work: `discardIgnoredFiles`, a `target` that already holds the
commits, `checkout` for an existing branch, `workspace` for a folder that
holds repositories (`nestedRepositories` lists them), a valid `base`.
`codara_worktree_create` returns `fetch`: `ok`, `skipped`, or
`failed: <reason>` (then `baseCommit` is the last fetched remote head).
It says where the worktree starts with `base` (as asked), `baseRef` (the
ref it forked from) and `baseCommit`. A `base` that names a local branch
tracking a remote one (its upstream, or for the default branch, `main` say,
that branch on origin) means the remote branch: Codara fetches it and forks
from `origin/main`, not from a local `main` the main checkout may not have
pulled. When the local branch lacks commits the remote has, the result
carries `baseBehindRemote` (how many); when it has commits the remote lacks,
`baseAheadOfRemote` and a warning, since the worktree starts without them.
Offline, it forks from the last fetched `origin/main` with a warning, and
from the local branch only when that remote branch was never fetched or the
remote no longer has it. `baseRef` is what Codara records as the worktree's
base, so its lane in Source Control and the merge check before removal compare
against it, not against the local branch.
`fetch: false` forks from the base as it is here: a local branch at its own
commit, a remote-tracking ref at its last fetched commit. `HEAD`, tags,
commits and branches that track nothing are used as they are.
Every create and removal, refused or not, is logged to
`~/.codarastudio/logs/worktree-audit.jsonl`. **Let agents create and remove
worktrees** in Settings turns creating and removing off; listing still works.

### Cleaning up worktrees

`codara_worktree_cleanup` can finish a terminal agent's own work or help you
review all your repositories.

- `action: "mine"` takes up to 50 absolute `paths` returned by
  `codara_worktree_create`. Use `dryRun: true` to check first. Studio removes
  only clean, idle worktrees on new branches created by this same live agent
  session, once their work is proven merged. A temporary inbox cannot
  authorize removal. It keeps all branches. It skips
  checkouts of existing branches, unstarted work, changed branches, local
  files that would need archiving, and worktrees from older sessions
  (`WORKTREE_NOT_YOURS`). A missing worktree can return `WORKTREE_NOT_FOUND`.
  Studio checks the identity of both the folder and its Git metadata.
  It skips aliases, replacements at the same path and older checkouts
  without a recorded identity. If Studio, a dev server, another workspace
  or a setup task uses the checkout, Studio keeps it (`WORKTREE_IN_USE`).
  Unfinished Git operations and temporary autostashes also block removal.
  A squash match based only on file contents needs proof that the last
  commit was pushed.
  Each skipped path returns a `code`, `reason` and `next` action, including
  during a dry run. Leave skipped paths in place. This action never
  opens a picker or switches to general cleanup.
- `action: "scan"` (the default) only reads. For every worktree of every
  repository behind your workspaces (not the main checkouts) it returns the
  repository, branch, path, workspace, size on disk, last activity, uncommitted
  files, ignored files a fresh checkout would not bring back, the full check's
  blockers, what is running in it, the merge state, the pull request (open,
  merged or closed) and whether the branch is on the remote, plus a
  `recommendation` with a `reason`: **safe to remove** (merged, clean and
  idle), **review** (merged but holding ignored files such as `.env.local`, or
  not merged but pushed and idle for `staleDays`, default 14), or **keep**
  (unsaved changes, in use, an open pull request, commits that are not
  pushed). The list is sorted safe first, then by size, and `totals` says how
  much the safe removals free. `checkMerge: true` asks GitHub and the remote
  now (`git ls-remote`) instead of using the last fetch. SSH workspaces are
  listed under `notCovered`: their worktrees live on the remote host.
- `action: "remove"` with `paths` opens an approval dialog in Codara that says
  which agent asks and lists each worktree with its repository, branch, size,
  recommendation and reason. Nothing starts ticked, and Remove names how many
  go. A worktree with
  unsaved changes or something running in it cannot be ticked; you remove
  those yourself from the screen. A separate, unticked choice per worktree
  also deletes its branch on the remote with your own git sign-in (`git push
  --delete` with a lease on the commit the dialog showed), offered only when
  a merged pull request covers that branch's remote tip, no open pull request
  uses it, and it is not a default or long-lived branch. `deleteRemoteBranch`
  or `deleteRemoteBranchFor` only mark that choice as suggested. The tool
  waits up to 5 minutes for your answer and returns what was removed, what
  was skipped and why, and what happened to each remote branch.

General removal uses the screen's own checks: the full check again under the repository
lock, a recovery ref for the last commit, and a refusal if anything changed
since the dialog showed it. A worktree whose only local work is ignored files
can be removed once you tick it, since the dialog listed those files; a
branch with commits that are not merged always stays. Read-only and edit-only
Pi workers may scan but not remove, and imported pull-request runs do not get
the tool.

The asking agent's own tab, working from another folder, does not count as
something running in a worktree it made. A worktree it gave up (pushed, its
pull request closed) it can also remove itself with `codara_worktree_remove`,
without asking.

## Board

Every Cora chat has a board (a kanban of task cards). It is shared with you,
so the tools check revisions and never overwrite your edits.

| Tool | What it does | Sets |
|---|---|---|
| `codara_board_get` | Reads the chat's board: cards, lanes and revision. | all |
| `codara_board_update` | Creates, moves and edits cards. Cards you wrote can only be deleted by you. | all |

Updates answer with the new revision and counts, not the whole
board; call the get tool to read it back.

## Orchestration

Only in `execute`, except where noted.

| Tool | What it does |
|---|---|
| `codara_spawn_workers` | Hands one or more focused tasks to Cora workers, with optional runtime, model and effort hints. |
| `codara_wait_for_workers` | Waits until the listed workers finish, then returns their reports, why any of them failed, and what a slow one is doing. |
| `codara_get_worker_status` | A one-off status check of one worker. |
| `codara_message_workers` | Sends a message to one worker or all of them. |
| `codara_check_messages` | Reads messages workers sent to Cora. |
| `codara_ask_user` | Asks you a question, with options, when Cora cannot decide safely. |
| `codara_complete` | Marks the run complete once workers finished and their work was verified. With `accept_unverified` (a reason and the task ids of every blocking verifier), Cora can overrule a verdict she judged out of contract; the run lands as completed but unverified and the reason is added to the summary you see. |
| `codara_plan_update` | Records Cora's plan for multi-phase work: your request, milestones with status, decisions and next steps. The plan survives compaction and restarts, and `codara_complete` is refused while a milestone is still open. |
| `codara_name_chat` | Gives the chat a better title when the one derived from your first message is wrong or the topic shifts. |
| `codara_remember` | Saves a lasting fact to Cora's memory, for you or for this workspace. Workers get a read-only copy of the memory. |
