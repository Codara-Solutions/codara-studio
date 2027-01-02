import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { ChatItem } from "@shared/chat-engine";
import { FindHighlights, indexDomText, rangeForMatch, scrollRangeIntoView, selectionTextWithin } from "../find/dom-find";
import FindBar from "../find/FindBar";
import { compileFind, findAllMatches, IDLE_FIND_STATUS, MAX_FIND_MATCHES, stepMatch, type CompiledFind, type FindStatus } from "../find/find-engine";
import { barInset, useFindKeys } from "../find/useDomFind";
import { DocumentFindContext, useFindSession } from "../find/useFindSession";
import type { ChatClient } from "./chatClient";
import { findText } from "./findText";
import type { TimelineHandle } from "./Timeline";

// Find in Chat. It searches the messages, not the page: most of a long chat is
// folded or not mounted. Only the matches on the page are painted.

/** The `nth` match inside one message. */
interface Match { id: string; place: number; nth: number }

const TYPING_MS = 60;
const UPDATE_MS = 200;

const wordsOf = (node: Element): Element | null => node.matches(".ce-reply") ? node : node.querySelector(".cora-user-md");

function search(items: readonly ChatItem[], compiled: CompiledFind | null): { matches: Match[]; capped: boolean } {
  const matches: Match[] = [];
  if (!compiled?.ok) return { matches, capped: false };
  for (const [place, item] of items.entries()) {
    const text = findText(item);
    if (!text) continue;
    const found = findAllMatches(text, compiled, MAX_FIND_MATCHES - matches.length);
    found.starts.forEach((_, nth) => matches.push({ id: item.id, place, nth }));
    if (found.capped) return { matches, capped: true };
  }
  return { matches, capped: false };
}

export const ChatFind = memo(function ChatFind({ client, root, scroller, content, timeline, unpin, keys, onOpenChange }: {
  client: ChatClient;
  root: RefObject<HTMLDivElement>;
  scroller: RefObject<HTMLDivElement>;
  content: RefObject<HTMLDivElement>;
  timeline: RefObject<TimelineHandle>;
  /** The end of the chat must not pull the reader away from a match. */
  unpin(): void;
  keys: MutableRefObject<((event: KeyboardEvent<HTMLElement>) => void) | null>;
  onOpenChange(open: boolean): void;
}) {
  const session = useFindSession({
    rootRef: root, readSelection: () => selectionTextWithin(content.current), fallbackFocus: () => scroller.current,
  });
  const { open, query, options, openToken } = session;
  const { active } = useContext(DocumentFindContext);
  const [status, setStatus] = useState<FindStatus>(IDLE_FIND_STATUS);
  const [older, setOlder] = useState<"none" | "waiting" | "loading">("none");
  const highlights = useMemo(() => new FindHighlights(), []);
  const state = useRef({ matches: [] as Match[], current: -1, compiled: null as CompiledFind | null, openToken: 0 }).current;
  /** Runs the search that waits for the typing to end. */
  const waiting = useRef<(() => void) | null>(null);

  const paint = useCallback((): Range | null => {
    const { compiled, matches } = state;
    const current = matches[state.current];
    const hits = new Set(matches.map(match => match.id));
    const ranges: Range[] = [];
    let here: Range | null = null;
    for (const node of hits.size ? content.current?.querySelectorAll<HTMLElement>("[data-message]") ?? [] : []) {
      if (!hits.has(node.dataset.message!)) continue;
      const words = wordsOf(node);
      if (!words) continue;
      const index = indexDomText(words);
      const { starts, ends } = findAllMatches(index.text, compiled);
      const own = starts.flatMap((start, i) => rangeForMatch(index, start, ends[i]) ?? []);
      ranges.push(...own);
      if (current?.id === node.dataset.message) here = own[Math.min(current.nth, own.length - 1)] ?? null;
    }
    highlights.setMatches(ranges);
    highlights.setCurrent(here);
    return here;
  }, [content, highlights, state]);

  const goTo = useCallback((next: number) => {
    state.current = next;
    setStatus(now => ({ ...now, current: next }));
    const match = state.matches[next];
    if (!match) return void paint();
    unpin();
    timeline.current?.show(match.id);
    const node = content.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(match.id)}"]`);
    const more = node?.querySelector<HTMLButtonElement>('.cora-user-more[aria-expanded="false"]');
    if (more) flushSync(() => more.click());
    const range = paint();
    if (range && scroller.current) scrollRangeIntoView(range, scroller.current, barInset(root.current, scroller.current));
    else node?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [content, paint, root, scroller, state, timeline, unpin]);

  /** The first message in view: a search starts there. */
  const placeInView = useCallback((items: readonly ChatItem[]) => {
    const top = scroller.current?.getBoundingClientRect().top ?? 0;
    const first = [...content.current?.querySelectorAll<HTMLElement>("[data-message]") ?? []].find(node => node.getBoundingClientRect().bottom > top);
    return first ? items.findIndex(item => item.id === first.dataset.message) : 0;
  }, [content, scroller]);

  const run = useCallback((move: boolean) => {
    const snapshot = client.getView().snapshot;
    const items = snapshot?.items ?? [];
    const compiled = compileFind(query, options, { collapseWhitespace: true });
    const before = state.matches[state.current];
    const reopened = state.openToken !== openToken;
    const from = !reopened && before ? items.findIndex(item => item.id === before.id) : placeInView(items);
    const { matches, capped } = search(items, compiled);
    Object.assign(state, { matches, compiled, openToken });
    setOlder(now => now === "loading" ? now : snapshot?.earlier ? "waiting" : "none");
    setStatus({ total: matches.length, current: -1, capped, pending: false, error: compiled && !compiled.ok ? compiled.error : null });
    let next = move ? -1 : matches.findIndex(match => match.id === before?.id && match.nth === before.nth);
    if (next < 0) next = matches.findIndex(match => match.place >= from);
    // Below the last match, the nearest one is behind the reader, not at the very top.
    if (next < 0) next = matches.length - 1;
    if (move) return goTo(next);
    state.current = next;
    setStatus(now => ({ ...now, current: next }));
    paint();
  }, [client, goTo, openToken, options, paint, placeInView, query, state]);

  useEffect(() => {
    if (!open || !active) {
      state.matches = [];
      return highlights.clear();
    }
    setStatus(now => ({ ...now, pending: true }));
    const search = () => {
      clearTimeout(timer);
      waiting.current = null;
      run(true);
    };
    const timer = setTimeout(search, TYPING_MS);
    waiting.current = search;
    return () => {
      clearTimeout(timer);
      waiting.current = null;
    };
  }, [open, active, run, highlights, state]);

  // While the bar is open, new words count and rows drawn again are painted again.
  useEffect(() => {
    const page = content.current;
    if (!open || !active || !page) return;
    let timer = 0;
    let items = client.getView().snapshot?.items;
    let changed = false;
    const later = () => {
      timer ||= window.setTimeout(() => {
        timer = 0;
        if (changed) run(false);
        else paint();
        changed = false;
      }, UPDATE_MS);
    };
    const unsubscribe = client.subscribe(() => {
      const now = client.getView().snapshot?.items;
      if (now === items) return;
      items = now;
      changed = true;
      later();
    });
    const observer = new MutationObserver(later);
    observer.observe(page, { childList: true, subtree: true, characterData: true });
    return () => {
      unsubscribe();
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [open, active, client, content, paint, run]);

  useEffect(() => () => highlights.clear(), [highlights]);
  useEffect(() => onOpenChange(open), [open, onOpenChange]);
  const opened = useRef(open);
  useEffect(() => {
    opened.current = open;
    return () => { opened.current = false; };
  }, [open]);

  const loadOlder = async () => {
    setOlder("loading");
    const first = () => client.getView().snapshot?.items[0]?.id;
    for (let before = first(); opened.current && client.getView().snapshot?.earlier; before = first()) {
      timeline.current?.hold();
      await client.loadEarlier();
      if (first() === before) break;
    }
    setOlder(client.getView().snapshot?.earlier ? "waiting" : "none");
  };

  const step = (delta: number) => {
    // Run later, it would take back this step.
    waiting.current?.();
    if (state.matches.length) goTo(stepMatch(state.current, delta, state.matches.length));
  };
  const next = () => step(1);
  const previous = () => step(-1);
  keys.current = useFindKeys(open, next, previous, session.close);
  if (!open) return null;
  return <FindBar label="Find in chat" query={query} onQueryChange={session.setQuery} options={options} onOptionsChange={session.setOptions}
    status={status} onNext={next} onPrevious={previous} onClose={session.close} focusToken={session.focusToken}
    note={query && older !== "none" ? <>
      <span role="status">{older === "loading" ? "Loading older messages…" : "Older messages are not loaded yet."}</span>
      {older === "waiting" && <button type="button" className="ce-link" onMouseDown={event => event.preventDefault()} onClick={() => void loadOlder()}>Load and search them</button>}
    </> : null} />;
});
