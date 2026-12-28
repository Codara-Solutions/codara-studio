// Renderer-side handler for preview-bridge requests. Listens for
// "preview-bridge:request" from main, dispatches the op against the picked
// preview tab's BrowserPaneHandle, and sends back a "preview-bridge:response"
// with the same reqId so main can match it.
//
// All op semantics live in here. The bridge itself is op-agnostic.
//
// All probes are executed via webview.executeJavaScript with a tiny IIFE
// that does the DOM work — this gives us click/type/snapshot without
// pulling in Playwright or a CDP layer.

import type { CoraWhiteboard } from "@shared/types";
import { createPreviewDOM } from "@shared/preview-dom";
import { createPreviewNames } from "@shared/preview-names";
import {
  CHANGES_STOP_EXPRESSION,
  describeAlreadyThere,
  describeChange,
  describePage,
  describeTabChoices,
  describeTyped,
  pageAnsweredFine,
  PAGE_LOAD_CHECK_EXPRESSION,
  sameUrl,
  type PageState,
} from "@shared/browser-change";
import { snapshotProbe } from "./domSnapshot";
import { clickProbe, fingerProbe, locateProbe, typeProbe, pressKeyProbe } from "./domActions";
import { assertDriverAllowed, moveAgentCursor, noteDriving, readDriver, type Box, type CursorMove } from "./agent-presence/store";
import { closeIsolatedTab, openIsolatedTab } from "./isolatedTabs";
import { noteGuestUse, isTabAsleep, isTabWaking, takeWakeUrl, wakeTab } from "./tabs-memory/browserTabs";
import type { LoadOutcome } from "./BrowserPane";
import { closePageDialog, showPageDialog, type PageDialogView } from "./pageDialogs";
import {
  closePreviewTab,
  ensurePreviewTab,
  findPreviewTabByWebContentsId,
  findReusablePreviewTab,
  hasPreviewTab,
  listPreviewTabs,
  previewTabOpener,
  pickPreviewTab,
  previewTabChoices,
} from "./registry";
import { assignTabToGroup, tabGroupNameOf } from "../../tabs/tabGroupBridge";

type PreviewOpName =
  | "whiteboard_inspect"
  | "activity"
  | "list"
  | "navigate"
  | "snapshot"
  | "evaluate"
  | "click"
  | "type"
  | "press_key"
  | "screenshot"
  | "paint"
  | "url"
  | "resize"
  | "get_web_contents_id"
  | "dialog_show"
  | "dialog_hide"
  | "open_isolated"
  | "close_isolated"
  | "tab_use"
  | "close";

interface BridgeRequest {
  reqId: string;
  op: PreviewOpName;
  params: Record<string, unknown> & { tabId?: string | null };
}

interface BridgeResponse {
  reqId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

let registered = false;

// The tab each request acted on, keyed by its params object, so the response
// names it even when the op's own result does not.
const actedTabs = new WeakMap<object, string>();

function stampActedTab(result: unknown, tabId: string | undefined): unknown {
  if (!tabId || !result || typeof result !== "object" || Array.isArray(result)) return result;
  if (Object.getPrototypeOf(result) !== Object.prototype) return result;
  const record = result as Record<string, unknown>;
  if ("tabId" in record || "tabs" in record) return result;
  return { tabId, ...record };
}

// The tab ids each caller was shown, so a close or a call naming one that is
// gone now can say "closed", while an id it never saw stays an error.
const seenTabs = new Map<string, Set<string>>();
const SEEN_CALLERS_MAX = 200;
const SEEN_TABS_MAX = 100;

function callerKey(params: Record<string, unknown>): string {
  const runId = readString(params, "runId");
  const paneId = readString(params, "callerPaneId");
  return runId ? `run:${runId}` : paneId ? `pane:${paneId}` : `workspace:${readString(params, "workspaceId") ?? ""}`;
}

function markSeen(params: Record<string, unknown>, ids: string[]): void {
  if (ids.length === 0) return;
  const key = callerKey(params);
  const seen = seenTabs.get(key) ?? new Set<string>();
  seenTabs.delete(key);
  seenTabs.set(key, seen);
  for (const id of ids) {
    seen.delete(id);
    seen.add(id);
  }
  while (seen.size > SEEN_TABS_MAX) seen.delete(seen.values().next().value as string);
  if (seenTabs.size > SEEN_CALLERS_MAX) seenTabs.delete(seenTabs.keys().next().value as string);
}

function noteSeenTabs(params: Record<string, unknown>, result: unknown): void {
  if (!result || typeof result !== "object") return;
  const record = result as { tabId?: unknown; tabs?: unknown };
  const ids = Array.isArray(record.tabs) ? record.tabs.map((tab) => (tab as { id?: unknown })?.id) : [record.tabId];
  markSeen(params, ids.filter((id): id is string => typeof id === "string" && id !== ""));
}

function sawTab(params: Record<string, unknown>, tabId: string): boolean {
  return seenTabs.get(callerKey(params))?.has(tabId) === true;
}

export function registerPreviewRpcHandler(): void {
  if (registered) return;
  registered = true;
  const previewBridge = window.spark?.previewBridge;
  if (!previewBridge) {
    console.warn("[previewRpc] window.spark.previewBridge is missing; preview tools disabled");
    return;
  }
  previewBridge.onRequest(async (raw) => {
    const req: BridgeRequest = {
      reqId: raw.reqId,
      op: raw.op as PreviewOpName,
      params: raw.params as BridgeRequest["params"],
    };
    try {
      const result = stampActedTab(await dispatch(req), req.params ? actedTabs.get(req.params) : undefined);
      if (req.params) noteSeenTabs(req.params, result);
      previewBridge.sendResponse({ reqId: req.reqId, ok: true, result } satisfies BridgeResponse);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      previewBridge.sendResponse({ reqId: req.reqId, ok: false, error: message } satisfies BridgeResponse);
    }
  });
}

async function dispatch(req: BridgeRequest): Promise<unknown> {
  switch (req.op) {
    case "whiteboard_inspect": {
      const { inspectWhiteboard } = await import("../whiteboard/inspect-whiteboard");
      return inspectWhiteboard(req.params.board as CoraWhiteboard, req.params.nodeIds as string[] | undefined);
    }
    case "list":
      return { tabs: listPreviewTabs(readString(req.params, "workspaceId"), readString(req.params, "callerPaneId")) };
    case "activity": {
      // Answers once the cursor arrived, so main sends its input after the glide.
      // Moving the cursor needs no page: the tool call itself wakes a sleeping tab.
      const tab = await requireTab(req.params, { wake: false });
      const point = typeof req.params.x === "number" && typeof req.params.y === "number" ? { x: req.params.x, y: req.params.y } : undefined;
      await moveAgentCursor(tab.id, readDriver(req.params.driver), {
        action: readString(req.params, "action") ?? "Working",
        point,
        press: req.params.press === true,
        follow: req.params.follow === true,
      });
      return { ok: true };
    }
    case "navigate":
      return navigate(req.params);
    case "url":
      return urlOf(req.params);
    case "snapshot":
      return snapshot(req.params);
    case "evaluate":
      return evaluate(req.params);
    case "click":
      return click(req.params);
    case "type":
      return typeText(req.params);
    case "press_key":
      return pressKey(req.params);
    case "screenshot":
      return screenshot(req.params);
    case "paint":
      return paint(req.params);
    case "resize":
      return resize(req.params);
    case "get_web_contents_id":
      return getWebContentsId(req.params);
    case "dialog_show": {
      // A dialog during a tab's first load arrives before the tab announced
      // its guest, so main may not know the tab id yet.
      const dialog = req.params.dialog as PageDialogView & { webContentsId?: number };
      const tabId = dialog?.tabId || (typeof dialog?.webContentsId === "number" ? findPreviewTabByWebContentsId(dialog.webContentsId)?.id : undefined);
      return tabId ? showPageDialog({ ...dialog, tabId }) : null;
    }
    case "tab_use":
      noteGuestUse(req.params.webContentsId, req.params);
      return { ok: true };
    case "dialog_hide":
      closePageDialog(readString(req.params, "id") ?? "");
      return { ok: true };
    case "open_isolated":
      return openIsolatedTab(req.params);
    case "close_isolated":
      return closeIsolatedTab(req.params);
    case "close":
      return closeTab(req.params);
    default:
      throw new Error(`unknown preview op: ${(req.op as string) ?? "?"}`);
  }
}

// Implicit tab picking is scoped to the calling run: params.runId is stamped by
// the MCP server from SPARK_RUN_ID, so an agent op with no explicit tabId only
// ever lands on a tab that run opened. An agent with no run is scoped to the
// workspace of the pane it runs in (params.callerPaneId, resolved by main). An
// explicit tabId is still honored inside that workspace.
async function requireTab(params: Record<string, unknown>, { wake = true, wakeUrl }: { wake?: boolean; wakeUrl?: string } = {}) {
  const runId = typeof params.runId === "string" && params.runId ? params.runId : null;
  let tab = pickPreviewTab(
    readString(params, "tabId"),
    runId,
    readString(params, "workspaceId"),
    readString(params, "callerPaneId"),
  );
  if (!tab) throw missingTabError(params);
  // A driver the user stopped on this tab is refused before anything runs.
  const driver = readDriver(params.driver);
  assertDriverAllowed(tab.id, driver);
  noteDriving(tab.id, driver);
  actedTabs.set(params, tab.id);
  if (wake) tab = await wakeForAgent(tab, wakeUrl);
  return tab;
}

// Names the tabs the caller could have used and the one call that opens its
// own, so an agent with a stale or missing tabId need not list tabs first.
function missingTabError(params: Record<string, unknown>): Error {
  const tabId = readString(params, "tabId");
  const runId = readString(params, "runId");
  const choices = previewTabChoices(runId, readString(params, "workspaceId"), readString(params, "callerPaneId"));
  const head = tabId
    ? hasPreviewTab(tabId)
      ? `Browser tab ${tabId} is in another workspace.`
      : sawTab(params, tabId)
        ? `Browser tab ${tabId} is closed.`
        : `No browser tab has the id ${tabId}.`
    : `${runId ? "This run" : "This session"} has no browser tab open.`;
  markSeen(params, choices.map((choice) => choice.id));
  const usable = choices.length ? ` Tabs you can pass as tabId: ${describeTabChoices(choices)}.` : " Your workspace has no browser tabs open.";
  return new Error(`${head}${usable} To open your own, call codara_preview_navigate with a url.`);
}

// A sleeping tab has no page; an agent's call loads it again first and then
// acts on the woken page (the pane re-registers its handle while waking).
// One wake per tab: a call that arrives while another wakes the tab waits
// for the same page instead of acting on one that is still loading.
const waking = new Map<string, Promise<unknown>>();

type WakeableTab = { id: string; handle: { isReady: () => boolean; loadURL: (url: string) => Promise<unknown> } };

async function wakeForAgent<T extends WakeableTab>(tab: T, url?: string): Promise<T> {
  let pending = waking.get(tab.id);
  if (!pending) {
    if (!isTabAsleep(tab.id) && !isTabWaking(tab.id)) return tab;
    pending = wakeAndWait(tab, url).finally(() => waking.delete(tab.id));
    waking.set(tab.id, pending);
  }
  return (await pending) as T;
}

async function wakeAndWait<T extends WakeableTab>(tab: T, url?: string): Promise<T> {
  // A tab someone else already woke loads its own page; the caller acts once it is ready.
  if (isTabAsleep(tab.id)) wakeTab(tab.id, url);
  const started = Date.now();
  for (;;) {
    const current = (pickPreviewTab(tab.id, null, (tab as { workspaceId?: string | null }).workspaceId ?? null) as T | null) ?? tab;
    if (current.handle.isReady()) {
      // An untaken wake URL means the tab kept its old page (woken while
      // its picture was still being taken).
      if (url && takeWakeUrl(tab.id)) void current.handle.loadURL(url);
      return current;
    }
    if (Date.now() - started > 15_000) {
      takeWakeUrl(tab.id);
      throw new Error("timed out waking the sleeping browser tab");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Glide the agent's cursor to where an action on selector will land, before it lands. */
async function approach(tab: Awaited<ReturnType<typeof requireTab>>, params: Record<string, unknown>, selector: string, move: Omit<CursorMove, "point" | "box">, withBox = false): Promise<void> {
  const driver = readDriver(params.driver);
  if (!driver) return;
  const code = `(${locateProbe.toString()})(${JSON.stringify({ selector })}, ${createPreviewDOM.toString()})`;
  const spot = await runGuestScript(tab.handle, code).catch(() => null) as { x: number; y: number; box: Box } | null;
  if (!spot) return;
  await moveAgentCursor(tab.id, driver, { ...move, point: { x: spot.x, y: spot.y }, ...(withBox ? { box: spot.box } : {}) });
}

// codara_preview_close. A named tab must be in the caller's workspace; with
// no tabId only a tab this run or agent opened is closed, never the user's.
// It closes like the user's close button, so groups, history and the layout
// follow, and a logged-out tab's data is wiped once its last page is gone.
function closeTab(params: Record<string, unknown>) {
  const runId = readString(params, "runId");
  const workspaceId = readString(params, "workspaceId");
  const callerPaneId = readString(params, "callerPaneId");
  const tabId = readString(params, "tabId");
  if (tabId) {
    const tab = pickPreviewTab(tabId, runId, workspaceId, callerPaneId);
    if (!tab) {
      // Only a tab this caller was shown counts as closed; an id it never saw is a mistake to report.
      if (!hasPreviewTab(tabId) && sawTab(params, tabId)) return { ok: true, tabId, alreadyClosed: true };
      throw missingTabError(params);
    }
    assertDriverAllowed(tab.id, readDriver(params.driver));
    closePreviewTab(tab.id);
    return { ok: true, tabId: tab.id, closed: true };
  }
  const own = findReusablePreviewTab(runId, workspaceId, callerPaneId);
  // A repeated close finds nothing left to close, which is what it asked for.
  if (!own) return { ok: true, closed: false, note: "This session has no browser tab of its own open; nothing was closed." };
  assertDriverAllowed(own.id, readDriver(params.driver));
  closePreviewTab(own.id);
  return { ok: true, tabId: own.id, closed: true };
}

// Electron logs EVERY rejected webview.executeJavaScript to the dev terminal as
// "Error occurred in handler for 'GUEST_VIEW_MANAGER_CALL': Script failed to
// execute" — one stack per throw. Agent-driven probes throw routinely (missing
// selectors, JSON.parse on bad input, evaluate()'s expression-ness parse probe),
// so raw rejections turn `npm run dev` into an error firehose for what is
// perfectly normal control flow here. runGuestScript keeps the failure INSIDE
// the guest page: the injected script never rejects — errors come back as a
// sentinel object and are rethrown here with the same message the RPC caller
// would have seen before.
async function runGuestScript(
  handle: { executeJavaScript: (code: string) => Promise<unknown> },
  expr: string,
): Promise<unknown> {
  const wrapped = `(async () => { try { return { __coraOk: true, value: await (${expr}\n) }; } catch (err) { return { __coraOk: false, error: String((err && err.message) || err) }; } })()`;
  const outcome = (await handle.executeJavaScript(wrapped)) as
    | { __coraOk: true; value: unknown }
    | { __coraOk: false; error: string }
    | null;
  if (outcome && typeof outcome === "object" && "__coraOk" in outcome) {
    if (outcome.__coraOk) return outcome.value;
    throw new Error(outcome.error);
  }
  return outcome;
}

async function navigate(params: Record<string, unknown>): Promise<unknown> {
  const url = readString(params, "url");
  const group = readString(params, "group");
  if (!url && !(params.tabId && group)) throw new Error("navigate requires 'url'");
  let tab;
  let opened = false;
  // The store's own answer: the bridge reads committed state, which lags a
  // move made in this same call.
  let joined: string | null = null;
  const driver = readDriver(params.driver);
  const namedId = readString(params, "tabId");
  const named = namedId ? pickPreviewTab(namedId, null, readString(params, "workspaceId"), readString(params, "callerPaneId")) : null;
  // A closed tab's id with a url loads it where a navigate without a tabId
  // would; a tab of another workspace is still refused.
  if (namedId && !named && (!url || hasPreviewTab(namedId))) throw missingTabError(params);
  const replaced = namedId && !named ? namedId : null;
  if (named) {
    tab = named;
    assertDriverAllowed(tab.id, driver);
    // A tab the call names joins the group; with no url that is all it does.
    if (group) joined = assignTabToGroup(tab.id, tab.workspaceId, group);
    if (!url) {
      return { url: tab.handle.getURL(), tabId: tab.id, opened, group: joined ?? tabGroupNameOf(tab.id) };
    }
  } else if (url && replaced) {
    // A closed tab's stand-in: the tab this caller's own navigate opened, or
    // a new one. Never the tab on screen or another tab the caller drives.
    const runId = readString(params, "runId");
    const workspaceId = readString(params, "workspaceId");
    const callerPaneId = readString(params, "callerPaneId");
    const ownId = runId || callerPaneId ? navigateOpened.get(callerKey(params)) : undefined;
    const own = ownId ? pickPreviewTab(ownId, null, workspaceId, callerPaneId) : null;
    const opener = own ? previewTabOpener(own.id) : null;
    const provablyMine = Boolean(own && opener && (runId ? opener.runId === runId : opener.paneId === callerPaneId && !opener.runId));
    if (own && provablyMine) {
      assertDriverAllowed(own.id, driver);
      ({ tab, opened } = { tab: own, opened: false });
    } else {
      ({ tab, opened } = await ensurePreviewTab(url, runId, workspaceId, callerPaneId, group, {
        sessionId: readString(params, "callerSessionId"),
        process: readString(params, "callerProcess"),
      }, { fresh: true }));
    }
  } else if (url) {
    // runId is the calling run's identity, stamped by the MCP server; the
    // reused-or-opened tab must belong to that run (or, with no run, to the
    // calling agent's pane), not the selected one and never one the user
    // opened.
    const runId = readString(params, "runId");
    const workspaceId = readString(params, "workspaceId");
    const callerPaneId = readString(params, "callerPaneId");
    // The tab this call's lookups picked (and may have woken on a blank
    // page), even if the user switched tabs since and the pick would now
    // differ. Main sets lookupTabId, never the agent.
    const fresh = params.fresh === true;
    const lookupTabId = readString(params, "lookupTabId");
    const looked = !fresh && lookupTabId ? pickPreviewTab(lookupTabId, null, workspaceId, callerPaneId) : null;
    const reusable = fresh ? null : (looked ?? findReusablePreviewTab(runId, workspaceId, callerPaneId));
    if (reusable) assertDriverAllowed(reusable.id, driver);
    if (looked) ({ tab, opened } = { tab: looked, opened: false });
    else ({ tab, opened } = await ensurePreviewTab(url, runId, workspaceId, callerPaneId, group, {
      sessionId: readString(params, "callerSessionId"),
      process: readString(params, "callerProcess"),
    }, fresh ? { fresh: true } : undefined));
  } else {
    throw new Error("navigate requires 'url'");
  }
  if (opened) rememberNavigateOpened(params, tab.id);
  // A phone needs the new tab's id even when the page outlasts the RPC.
  // Subsequent reads validate the actual URL again, including redirects.
  if (opened && params.fresh === true && params.returnWhileLoading === true && !tab.handle.isReady()) {
    const current = tab.handle.getURL();
    return { tabId: tab.id, url: current && current !== "about:blank" ? current : url, opened, loading: true };
  }
  noteDriving(tab.id, driver, "Navigating");
  const instead = opened ? "opened a new tab" : "used the tab your last navigate opened";
  const notes: string[] = replaced ? [`${sawTab(params, replaced) ? `Tab ${replaced} is closed` : `No tab has the id ${replaced}`}, so this ${instead}.`] : [];
  const substituted = replaced ? { replacedTabId: replaced } : {};
  // The page the tab already shows is not loaded again: agents repeat a
  // navigate to check where they are, and a reload would lose page state.
  if (
    url && !opened && params.reload !== true && !isTabAsleep(tab.id) && tab.handle.isReady() && sameUrl(tab.handle.getURL(), url) &&
    lastNavigates.get(tab.id)?.failed !== true && (await pageLoadedFine(tab, url))
  ) {
    const now = pageState(tab.handle);
    joined ??= tabGroupNameOf(tab.id);
    return {
      url: now.url,
      title: now.title,
      tabId: tab.id,
      opened,
      alreadyThere: true,
      ...(joined ? { group: joined } : {}),
      change: describeAlreadyThere(now, lastNavigates.get(tab.id) ?? null),
      ...substituted,
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  }
  // A tab ensurePreviewTab just opened is already loading the URL. Loading
  // it again would abort or repeat that first load, which runs the page's
  // requests twice and records the first load's as never finished.
  let outcome: LoadOutcome = "loaded";
  if (!opened) {
    const asleep = isTabAsleep(tab.id);
    tab = await wakeForAgent(tab, url);
    // Answers at the new page's dom-ready, so the result names the page
    // reached; loadURL bounds a page that never gets there.
    if (!asleep) outcome = await tab.handle.loadURL(url);
  }
  if (outcome === "timeout") {
    rememberNavigate(tab.id, tab.handle.getTitle(), true);
    throw new Error(`The page at ${url} did not respond within 15 s. Check that its server answers, then navigate again.`);
  }
  await waitDomReady(tab.handle, 15_000);
  joined ??= tabGroupNameOf(tab.id);
  const reached = { ...pageState(tab.handle), loading: outcome === "committed" };
  rememberNavigate(tab.id, reached.title);
  return {
    url: reached.url,
    title: reached.title,
    tabId: tab.id,
    opened,
    ...(joined ? { group: joined } : {}),
    change: `Loaded ${describePage(reached)}.`,
    ...substituted,
    ...(outcome === "committed" ? { loading: true } : {}),
    ...(notes.length || outcome === "committed"
      ? { note: [...notes, ...(outcome === "committed" ? ["The page arrived but is still loading. Call codara_preview_wait_for before reading it."] : [])].join(" ") }
      : {}),
  };
}

// Each tab's last navigate by an agent, so a repeated one can say what
// changed since, and loads one that failed again.
const lastNavigates = new Map<string, { title: string; at: number; failed?: boolean }>();
const LAST_NAVIGATES_MAX = 200;
// The tab each caller's navigate last opened: the only tab a navigate naming
// a closed tab may use in its place.
const navigateOpened = new Map<string, string>();

function rememberNavigate(tabId: string, title: string, failed = false): void {
  lastNavigates.delete(tabId);
  lastNavigates.set(tabId, { title, at: Date.now(), ...(failed ? { failed } : {}) });
  if (lastNavigates.size > LAST_NAVIGATES_MAX) lastNavigates.delete(lastNavigates.keys().next().value as string);
}

function rememberNavigateOpened(params: Record<string, unknown>, tabId: string): void {
  const key = callerKey(params);
  navigateOpened.delete(key);
  navigateOpened.set(key, tabId);
  if (navigateOpened.size > LAST_NAVIGATES_MAX) navigateOpened.delete(navigateOpened.keys().next().value as string);
}

// A page that answered with an error status, or a load that failed and left
// Chromium's error page, is loaded again rather than reported as reached.
const LOAD_CHECK_MS = 400;

async function pageLoadedFine(tab: Awaited<ReturnType<typeof requireTab>>, url: string): Promise<boolean> {
  const page = await Promise.race([
    runGuestScript(tab.handle, PAGE_LOAD_CHECK_EXPRESSION).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), LOAD_CHECK_MS)),
  ]);
  return pageAnsweredFine(page, url);
}

function pageState(handle: { getURL: () => string; getTitle: () => string }): PageState {
  return { url: handle.getURL(), title: handle.getTitle() };
}

// How long a click's page gets to react before the result describes it, and
// how long reading that may take before the page counts as still loading.
const CLICK_SETTLE_MS = 150;
const CLICK_READ_MS = 400;

async function clickChange(tab: Awaited<ReturnType<typeof requireTab>>, before: PageState): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, CLICK_SETTLE_MS));
  const read = await Promise.race([
    runGuestScript(tab.handle, CHANGES_STOP_EXPRESSION).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(undefined), CLICK_READ_MS)),
  ]);
  const changes = read && typeof read === "object" ? (read as { changes?: unknown }).changes : null;
  return describeChange(before, { ...pageState(tab.handle), loading: read === undefined }, typeof changes === "number" ? changes : null);
}

async function urlOf(params: Record<string, unknown>): Promise<unknown> {
  const tab = await requireTab(params);
  return { url: tab.handle.getURL(), title: tab.handle.getTitle() };
}

async function snapshot(params: Record<string, unknown>): Promise<unknown> {
  const mode = readString(params, "mode") ?? "outline";
  const maxBytes = readNumber(params, "maxBytes") ?? 12_000;
  const tab = await requireTab(params);
  const code = `(${snapshotProbe.toString()})(${JSON.stringify({ mode, maxBytes, selector: readString(params, "selector"), since: readString(params, "since") })}, ${createPreviewDOM.toString()}, ${createPreviewNames.toString()})`;
  const value = await runGuestScript(tab.handle, code);
  return value;
}

async function evaluate(params: Record<string, unknown>): Promise<unknown> {
  const code = readString(params, "code");
  if (!code) throw new Error("evaluate requires 'code'");
  const awaitPromise = readBool(params, "awaitPromise") ?? false;
  const tab = await requireTab(params);
  // The documented contract is "last expression's value is returned", so run
  // the snippet as a single expression when it parses as one — `1+1`,
  // `document.title` — which covers virtually every real call. (The old
  // body-only wrap made every expression evaluate to undefined unless the
  // caller wrote `return`.) Multi-statement snippets get the function-body
  // wrap, where an explicit `return` still yields the value.
  //
  // Expression-ness is decided by a compile-only probe: DEFINING an arrow
  // whose body is the snippet parses it without executing it, so the choice
  // never runs the code twice (a naive try-expression-then-fallback would
  // re-execute side effects when the snippet itself throws a runtime
  // SyntaxError, e.g. JSON.parse on bad input). Trailing newline guards a
  // `// comment` on the snippet's last line.
  const wrap = (inner: string) =>
    awaitPromise
      ? `Promise.resolve((async () => ${inner})()).then((__r) => JSON.parse(JSON.stringify(__r ?? null)))`
      : `(() => { const __r = (() => ${inner})(); return JSON.parse(JSON.stringify(__r ?? null)); })()`;
  let isExpression = true;
  try {
    // In-page new Function parse: SyntaxError => statement snippet. Runs inside
    // runGuestScript so a non-expression never rejects the GUEST_VIEW call
    // (the old `void (() => ...)` probe logged a scary main-terminal error for
    // every multi-statement evaluate).
    const parses = await runGuestScript(
      tab.handle,
      `(() => { try { new Function(${JSON.stringify(`return (${code}\n)`)}); return true; } catch (e) { if (e instanceof SyntaxError) return false; throw e; } })()`,
    );
    isExpression = parses === true;
  } catch {
    // new Function unavailable (page CSP blocks eval) — fall back to the old
    // definition probe. Its rejection logs once, but only on CSP pages.
    try {
      await tab.handle.executeJavaScript(`void (() => (${code}\n)); "cora-parse-ok"`);
      isExpression = true;
    } catch {
      isExpression = false;
    }
  }
  const result: unknown = await runGuestScript(
    tab.handle,
    wrap(isExpression ? `(${code}\n)` : `{ ${code} }`),
  );
  return { value: result };
}

async function click(params: Record<string, unknown>): Promise<unknown> {
  const selector = readString(params, "selector");
  if (!selector) throw new Error("click requires 'selector'");
  const tab = await requireTab(params);
  await approach(tab, params, selector, { action: "Clicking", press: true });
  const before = pageState(tab.handle);
  // Main says whether the tab emulates touch (preview-tools/core.ts).
  const code = `(${clickProbe.toString()})(${JSON.stringify({ selector, watch: true, touch: params.touch === true })}, ${createPreviewDOM.toString()}, ${fingerProbe.toString()})`;
  const result = await runGuestScript(tab.handle, code);
  return { ...(result as Record<string, unknown>), change: await clickChange(tab, before) };
}

async function typeText(params: Record<string, unknown>): Promise<unknown> {
  const selector = readString(params, "selector");
  const text = readString(params, "text");
  if (!selector) throw new Error("type requires 'selector'");
  if (text === null) throw new Error("type requires 'text'");
  const clearFirst = readBool(params, "clearFirst") ?? false;
  const tab = await requireTab(params);
  await approach(tab, params, selector, { action: "Typing" }, true);
  const code = `(${typeProbe.toString()})(${JSON.stringify({ selector, text, clearFirst })}, ${createPreviewDOM.toString()})`;
  const result = await runGuestScript(tab.handle, code);
  return result && typeof result === "object" ? { ...(result as Record<string, unknown>), change: describeTyped(result) } : result;
}

async function pressKey(params: Record<string, unknown>): Promise<unknown> {
  const key = readString(params, "key");
  if (!key) throw new Error("press_key requires 'key'");
  const selector = readString(params, "selector");
  const tab = await requireTab(params);
  if (selector) await approach(tab, params, selector, { action: "Typing" }, true);
  const code = `(${pressKeyProbe.toString()})(${JSON.stringify({ key, selector })}, ${createPreviewDOM.toString()})`;
  return runGuestScript(tab.handle, code);
}

async function screenshot(params: Record<string, unknown>): Promise<unknown> {
  const tab = await requireTab(params);
  const [dataUrl, viewport] = await Promise.all([
    tab.handle.capturePngDataUrl(),
    runGuestScript(tab.handle, "({ width: window.innerWidth, height: window.innerHeight })")
      .catch(() => null) as Promise<{ width: number; height: number } | null>,
  ]);
  // PNG dimensions describe the returned pixels; devicePixelRatio alone can
  // differ from the encoded image scale under zoom or display changes.
  const header = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1, dataUrl.indexOf(",") + 33)), (char) => char.charCodeAt(0));
  const dimensions = new DataView(header.buffer);
  const imageSize = { width: dimensions.getUint32(16), height: dimensions.getUint32(20) };
  const scale = viewport && viewport.width > 0 && viewport.height > 0
    ? { x: imageSize.width / viewport.width, y: imageSize.height / viewport.height } : null;
  return { dataUrl, tabId: tab.id, url: tab.handle.getURL(), title: tab.handle.getTitle(), viewport, imageSize, scale };
}

// A lease outlives no measurement: main releases it when a trace ends, and
// the timer releases it when main never does (a crash, a lost reply).
const PAINT_LEASE_MAX_MS = 90_000;
const paintLeases = new Map<string, () => void>();

async function paint(params: Record<string, unknown>): Promise<unknown> {
  const leaseId = readString(params, "leaseId");
  if (params.hold === false) {
    if (leaseId) paintLeases.get(leaseId)?.();
    return { ok: true };
  }
  const tab = await requireTab(params);
  const { background, release } = tab.handle.holdPaint();
  const id = `paint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const timer = setTimeout(() => end(), Math.min(readNumber(params, "ms") ?? PAINT_LEASE_MAX_MS, PAINT_LEASE_MAX_MS));
  const end = () => {
    clearTimeout(timer);
    paintLeases.delete(id);
    release();
  };
  paintLeases.set(id, end);
  return { leaseId: id, tabId: tab.id, background };
}

async function resize(params: Record<string, unknown>): Promise<unknown> {
  const width = readNumber(params, "width");
  const height = readNumber(params, "height");
  if (!width || !height || width < 0 || height < 0) throw new Error(RESIZE_NEEDS);
  const tab = await requireTab(params);
  const applied = tab.handle.resizeViewport(width, height);
  return { ok: true, ...applied, tabId: tab.id };
}

const RESIZE_NEEDS = "resize needs width and height in CSS pixels above 0, such as 375 and 667.";

const METRICS_TIMEOUT_MS = 400;

// Internal — only the main-side computer-use executor calls this. Resolves the
// picked tab's guest webContents id plus viewport metrics so trusted-input
// coordinates can be mapped against capturePage screenshots.
async function getWebContentsId(params: Record<string, unknown>): Promise<unknown> {
  // A navigate's lookups (preview-tools/index.ts) resolve the tab the
  // navigate itself will use, and only that tab may wake, on a blank page the
  // navigate then leaves under the dialog guard. A fallback tab the navigate
  // will not take (the user's own) stays asleep.
  const navigating = params.lookupWake === "blank" || params.lookupWake === "none";
  const reusable = navigating && !params.tabId
    ? findReusablePreviewTab(readString(params, "runId"), readString(params, "workspaceId"), readString(params, "callerPaneId"))
    : null;
  // With no tab of its own the navigate opens one; the user's tab must not
  // show the agent driving it, nor carry the call's stamp or dialog guard.
  if (navigating && !params.tabId && !reusable) {
    throw new Error("This call has no browser tab of its own yet; its navigate opens one.");
  }
  const wakeBlank = params.lookupWake === "blank" && (Boolean(params.tabId) || reusable !== null);
  const tab = await requireTab(reusable ? { ...params, tabId: reusable.id } : params, {
    wake: !navigating || wakeBlank,
    wakeUrl: wakeBlank ? "about:blank" : undefined,
  });
  // A sleeping tab has no guest until it wakes. A group move deliberately
  // leaves it asleep, so there is no page to attach a dialog guard to.
  if (params.lookupWake === "none" && isTabAsleep(tab.id)) {
    throw new Error(`Browser tab ${tab.id} is asleep.`);
  }
  // Keyboard dispatch needs the embedder iframe focused as well as its guest field.
  if (params.focus === true) tab.handle.focusContent();
  const webContentsId = await waitWebContentsId(tab.handle, WEB_CONTENTS_ID_WAIT_MS);
  if (webContentsId === null) {
    throw new Error(`Browser tab ${tab.id} has not loaded a page within ${WEB_CONTENTS_ID_WAIT_MS / 1000} s. Call again once it shows one, or navigate it with codara_preview_navigate.`);
  }
  let viewport: { width: number; height: number } | null = null;
  let devicePixelRatio = 1;
  try {
    // Bounded: a page held by an open alert or confirm answers no script, and
    // resolving the tab must not hang with it (main reports the dialog).
    const metrics = (await Promise.race([
      runGuestScript(
        tab.handle,
        "({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio })",
      ),
      new Promise((resolve) => setTimeout(() => resolve(null), METRICS_TIMEOUT_MS)),
    ])) as { width: number; height: number; dpr: number } | null;
    if (metrics) {
      viewport = { width: metrics.width, height: metrics.height };
      devicePixelRatio = metrics.dpr || 1;
    }
  } catch {
    /* viewport metrics are best-effort; trusted input works without them */
  }
  return {
    webContentsId,
    tabId: tab.id,
    workspaceId: tab.workspaceId,
    url: tab.handle.getURL(),
    viewport,
    devicePixelRatio,
  };
}

// A tab that just opened or woke has no guest until its page is dom-ready.
const WEB_CONTENTS_ID_WAIT_MS = 5_000;

async function waitWebContentsId(handle: { getWebContentsId: () => number | null }, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const id = handle.getWebContentsId();
    if (id !== null || Date.now() >= deadline) return id;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitDomReady(handle: { isReady: () => boolean }, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!handle.isReady()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for preview dom-ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function readString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  return typeof value === "string" ? value : null;
}
function readNumber(params: Record<string, unknown>, key: string): number | null {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function readBool(params: Record<string, unknown>, key: string): boolean | null {
  const value = params[key];
  return typeof value === "boolean" ? value : null;
}
