# Codara browser extension

A Manifest V3 extension for Chrome, Edge, Brave and other Chromium browsers.
It lets the agents you run in Codara (Cora, Claude Code, Codex, any MCP
client, or a shell agent through `cora tool`) use the tabs you share, with
your signed-in sessions. Codara drives them with the same `codara_preview_*`
tools it uses for its own browser tabs.

## Install (unpacked)

1. In Codara open Settings > Browser > Chrome extension and press
   **Reveal folder** (or **Copy path**). Codara copies the extension into
   `<Codara home>/chrome-extension` the first time, and later only when you
   press **Update extension** (see Updates).
2. Open `chrome://extensions` (Edge: `edge://extensions`), turn on
   **Developer mode**, choose **Load unpacked** and pick that folder.
3. Click the Codara icon in the toolbar and choose **Connect to Codara**. The
   popup and Codara show the same six-digit code; press **Allow** in Codara
   only when they match.
4. In the popup, turn on the switch next to the tab's title for each tab
   agents may use, or pick how far sharing reaches under **Agents may use**.
   Agents find shared tabs on their own; the tab's id (`chrome:<tabId>`) is
   shown under the tab's title with **Copy tab id**, and on each row of the
   shared tabs list (the copy button on the row).

## Attaching local files

To let an agent attach a file to a form in a shared tab, right-click the
Codara Studio extension, choose **Manage Extension** and turn on **Allow
access to file URLs**. Chrome reloads the extension when you change this
setting. Share the tab again before retrying the upload.

The switch applies to the whole extension. It also lets agents use local
file tabs you share. The website can read an attached file immediately,
even before you submit the form. You can turn the switch off again after
the upload.

## How it connects

- The service worker opens a WebSocket to `ws://127.0.0.1:<port>/codara-chrome`,
  trying ports 47615 to 47619, the one that worked last first. There is no
  native messaging host and nothing is installed outside the browser and
  Codara's own folder.
- Before it opens a WebSocket on a port it probes the port with a no-cors
  `fetch` that carries nothing (Codara answers 404). A WebSocket that cannot
  connect is written to the extension's Errors list on `chrome://extensions`;
  a fetch that cannot connect is not, so a closed Codara leaves no entries
  there.
- Codara accepts only loopback connections whose `Origin` is a
  `chrome-extension://` id, and only after the user allowed the pairing code.
  Pairing is an ECDH exchange: the extension commits to its key before it
  sees Codara's, and the code both screens show is derived from both keys,
  so a program relaying the exchange shows a different code. The token is
  derived from the exchange on both sides and never sent; Codara stores only
  its hash, bound to that extension id
  (`<Codara home>/chrome-link/links.json`). On every later connect Codara
  proves first that it holds the pairing (an HMAC over fresh nonces from
  both sides), then the extension proves the same, so a program that took
  Codara's port gets nothing it could use.
- Every frame after that handshake is encrypted and authenticated with a
  key for that session alone (AES-GCM, numbered per direction). A program
  that relayed the handshake can neither read the session nor add, drop or
  change a frame: either side closes the link at the first frame that does
  not open.
- The socket pings every 20 seconds, which keeps the MV3 service worker
  alive while connected. An alarm every 30 seconds reconnects after the
  worker was suspended or Codara restarted. While no Codara answers, the
  search backs off (after a lost link 1, 2, 5 and 10 seconds, then 30
  seconds, 1, 2 and 5 minutes); opening the popup, Chrome starting or
  sharing a tab searches at once. A Codara that does not know the
  token (a second install, a test run) does not cost the pairing; only
  **Disconnect** in Codara or in the popup forgets it.
- Codara relays the DevTools protocol through `chrome.debugger`. While an
  agent is attached the browser shows its "is debugging this browser" bar,
  and the tab's badge reads `AI` (`ON` when shared but idle). Cancel on that
  bar stops sharing every tab.

## The agent on the page

While an agent works in a shared tab, the page shows a pointer in its colour
with its name, a thin glow around the page and an "<agent> working" pill with
**Stop**, which takes that tab back from that agent only, until you give it
back from the popup (or Settings > Browser in Codara). It is drawn through the
debugger session in an isolated world, out of the agent's screenshots,
snapshots and recordings, and never takes your clicks or typing. The page
itself can notice and remove it, but cannot read it or press Stop for you; if
a dialog or fullscreen video covers it, use **Stop** in the popup. **On the page** in the popup, or Settings > Browser in Codara, turns
the glow or the whole overlay off.

## What agents can and cannot do

- Only tabs you shared. **Agents may use** picks how far: **Tabs I pick**
  (the ones you switch on), **This window** (every tab in it, also new ones)
  or **Everything** (every tab in the browser; asks for confirmation). Stop
  one tab or all from the popup. Chrome keeps every extension off its own
  pages and the Chrome Web Store; the popup says so there instead of
  offering a switch.
- Never a site on the blocked list (Options, or **Blocked sites** in the
  popup). It starts with examples for banks, payment services, password
  managers and account sign-in pages; one host per line, `*.` for
  subdomains, an optional path. A shared tab that navigates to a blocked
  site is detached at once, and its events stop.
- Browser pages (`chrome://`, the extension stores, other extensions) are
  never usable.
- Cookies and site storage (`Network.getCookies`, `DOMStorage.*`,
  `IndexedDB.*`, `Fetch.*` and similar) need **Read and change cookies and
  storage here** for that tab, and reach only that tab's site: another site's
  cookies or storage, or a blocked site's, are refused even with it.
  Without it, cookie headers are removed from network events; other request
  headers (such as `Authorization`) and response bodies still reach agents. Profile-wide
  cookie reads, clearing browser data, closing tabs it did not open, loading
  other URLs with your cookies (`Network.loadNetworkResource`), redirecting
  downloads and every `Browser.*` and `Target.*` command that would reach
  other tabs are always refused. Script an agent runs in a shared tab
  (`codara_preview_evaluate`) sees what the page's own scripts see, such as
  `localStorage` and non-HttpOnly cookies, but never HttpOnly cookies; share
  only tabs whose page you would let an agent script.
- Opening a new tab needs **Let agents open new tabs**; such a tab is shared
  automatically. An agent can close a tab it opened or one you shared, never
  any other tab and never one on a blocked site. Every such
  tab goes in a tab group: the one the agent names (`group`), or else one
  named after the agent's Codara workspace. It joins a group the extension
  made with that title in the same window, or starts one. Agents never move
  a tab you shared and never add a tab to a group you made.
- **Keep agents in your Chrome** (Settings > Browser > Chrome extension, on
  by default) turns off, for the Claude Code and Codex sessions Codara
  starts, the browser tools that open a separate Chrome window with its own
  profile: the chrome-devtools-mcp and Playwright plugins, and MCP servers in
  your configs that run chrome-devtools-mcp, `@playwright/mcp` or a
  puppeteer server. Settings lists each one it found. Your own configs are
  never changed, so the same CLIs outside Codara keep those tools.
- Codara logs every tool call with the agent that made it (Settings > Browser
  > Chrome extension, and `<Codara home>/chrome-link/activity.jsonl`). The
  popup shows which agent used each tab last.

## Updates

Codara never changes this extension by itself. It copies the extension into
`<Codara home>/chrome-extension` the first time you press **Reveal folder**
(or **Copy path**), and leaves that copy alone after that, also when a newer
Codara ships a newer extension. Settings > Browser then shows, for each
connected browser, the version it runs and the one Codara ships, with an
**Update extension** button. Only that button copies the new files into the
folder and asks that browser's extension, over the sealed session, to reload
itself (`chrome.runtime.reload()`). What you shared and the pairing are kept
across the reload, and a reload that did not bring the new version is not
tried again for 30 minutes. Until you press it, the version you run keeps
working. An extension that is too old to connect at all (another link
protocol) is listed there too, with the same button; you then press the
reload button on Codara in `chrome://extensions`.

An extension installed from the Chrome Web Store, or loaded from a folder
other than Codara's, is never updated or reloaded by Codara: Chrome updates
a store install by itself. Codara tells them apart by the extension id,
which for an unpacked extension Chrome derives from the folder's path.

## Development

```sh
node extensions/chrome/test/run.mjs     # policy, link client, packing
node extensions/chrome/build/pack.mjs   # dist/codara-chrome-<version>.zip
npm test -- chrome                      # the above plus Codara's side
npx playwright test tests/e2e/chrome-extension.spec.ts
```

The e2e spec loads this folder into Playwright's Chromium with
`--load-extension` in a throwaway profile and pairs it with a test Codara on
a port of its own (`CODARA_CHROME_LINK_PORTS`). To point a loaded extension
at another port by hand, run
`chrome.storage.local.set({ ports: [47699] })` in its service worker console.
`CODARA_CHROME_LINK=0` turns the link off in Codara.

Store packaging is described in [STORE.md](STORE.md).
