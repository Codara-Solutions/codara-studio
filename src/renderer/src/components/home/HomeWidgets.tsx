import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  defaultHomeItems, HOME_LIMIT_PROVIDERS, MAX_HOME_WIDGETS, moveHomeItem, newHomeItemId, normalizeHomeLayout, normalizeHomeLayouts, withHomeLayout,
  type HomeLayout, type HomeWidget, type HomeWidgetSettings,
} from "@shared/home-layout";
import { usePreferences } from "../../preferences/usePreferences";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { WidgetBoundary } from "./boundary";
import { Card, Quiet, WidgetIcon } from "./card";
import { CustomWidgets, useCustomWidgets } from "./CustomWidget";
import { LimitsContext, UsageContext, useLimitsFeed, useUsageFeed, type UsageFeed } from "./feeds";
import { useCardDrag } from "./useCardDrag";
import { widgetLibrary, WIDGETS, type LibraryEntry } from "./widgets";
import WidgetLibrary from "./WidgetLibrary";
import type { AskAgent } from "./WidgetMaker";
import type { HomeAgent } from "./HomeComposer";

function UsageReader({ wide, onFeed }: { wide: boolean; onFeed: (feed: UsageFeed) => void }) {
  const { days, error, retry } = useUsageFeed(wide);
  const live = useRef(retry);
  live.current = retry;
  useEffect(() => onFeed({ days, error, retry: () => live.current() }), [days, error, onFeed]);
  return null;
}

function SharedUsage({ wide, children }: { wide: boolean; children: ReactNode }) {
  const [wanted, setWanted] = useState(false);
  const [feed, setFeed] = useState<UsageFeed | null>(null);
  const want = useCallback(() => setWanted(true), []);
  const value = useMemo(() => ({ feed, want }), [feed, want]);
  return <UsageContext.Provider value={value}>{wanted && <UsageReader wide={wide} onFeed={setFeed} />}{children}</UsageContext.Provider>;
}

const sizeIcon = "M2.5 4.5h11v7h-11zM8 4.5v7";
const Glyph = ({ d }: { d: string }) => <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>;

export default function HomeWidgets({ page, workspaceCwd, agents, onAsk }: {
  page: string;
  workspaceCwd: string | null;
  /** Who can make a widget here. */
  agents: readonly HomeAgent[];
  onAsk: AskAgent;
}) {
  const { preferences, hydrated, setPreference } = usePreferences();
  const limits = useLimitsFeed();
  const custom = useCustomWidgets();
  const layouts = useMemo(() => normalizeHomeLayouts(preferences.homeLayouts), [preferences.homeLayouts]);
  const saved = layouts[page] ?? null;
  // The echo of one change can arrive after the next was made here, and would
  // undo it on screen until its own echo.
  const [pending, setPending] = useState<{ layout: HomeLayout | null } | null>(null);
  const writes = useRef(0);
  const [editing, setEditing] = useState(false);
  const [settingsOf, setSettingsOf] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [said, setSaid] = useState("");
  const [note, setNote] = useState("");
  const [defaults, setDefaults] = useState(false);
  const defaultsButton = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef<string | null>(null);

  // All providers are in the layout, and those not connected stay out of
  // sight: one connected later finds its card where it belongs.
  const layout = pending ? pending.layout : saved;
  const own = useMemo(() => normalizeHomeLayout(preferences.homeDefault), [preferences.homeDefault]);
  const standard = defaultHomeItems(HOME_LIMIT_PROVIDERS, own);
  const items = layout?.items ?? standard;
  const visible = (item: HomeWidget) => (item.kind === "limits" ? limits.connected.includes(item.settings?.provider ?? "anthropic")
    : item.kind !== "custom" || !!custom?.some(({ id }) => id === item.settings?.widget));
  const shown = items.filter(visible);
  const titleOf = (item: HomeWidget) => WIDGETS[item.kind].title(item, custom);

  const write = (next: HomeLayout | null) => {
    const turn = ++writes.current;
    setPending({ layout: next });
    void setPreference("homeLayouts", withHomeLayout(layouts, page, next)).finally(() => { if (turn === writes.current) setPending(null); });
  };
  // A widget deleted from the library leaves each page with that page's next change.
  const save = (next: HomeWidget[]) => write({ version: 1, items: custom ? next.filter((item) => item.kind !== "custom" || visible(item)) : next });
  const place = (list: HomeWidget[], id: string, to: number) => {
    const target = list.filter(visible)[to];
    return target ? moveHomeItem(list, id, list.indexOf(target)) : list;
  };

  useEffect(() => {
    // Moving a card in the page takes the focus from its handle.
    if (!refocus.current) return;
    grid.current?.querySelector<HTMLElement>(`[data-widget="${refocus.current}"] .home-handle`)?.focus();
    refocus.current = null;
  }, [items]);

  const move = (event: KeyboardEvent, item: HomeWidget) => {
    const at = shown.indexOf(item);
    const to = event.key === "ArrowLeft" || event.key === "ArrowUp" ? at - 1 : event.key === "ArrowRight" || event.key === "ArrowDown" ? at + 1
      : event.key === "Home" ? 0 : event.key === "End" ? shown.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (to < 0 || to >= shown.length || to === at) return;
    refocus.current = item.id;
    save(place(items, item.id, to));
    setSaid(`${titleOf(item)}, place ${to + 1} of ${shown.length}`);
  };

  const titleOfId = (id: string) => titleOf(items.find((item) => item.id === id)!);
  const { drag, press } = useCardDrag({
    grid, ids: shown.map((item) => item.id), layout: shown.map((item) => item.id + item.size).join(),
    onDrop: (id, to) => {
      save(place(items, id, to));
      setSaid(`${titleOfId(id)}, place ${to + 1} of ${shown.length}`);
    },
  });

  const orderOf = (id: string) => {
    const at = shown.filter((item) => item.id !== drag?.id).findIndex((item) => item.id === id);
    return at < drag!.to ? at : at + 1;
  };
  /** This page already looks like the default. */
  const standing = JSON.stringify(items) === JSON.stringify(standard);

  const change = (id: string, next: Partial<HomeWidget>) => save(items.map((item) => (item.id === id ? { ...item, ...next } : item)));
  const add = ({ base, kind, settings }: LibraryEntry) => {
    const item: HomeWidget = { id: newHomeItemId(items, base), kind, size: "small", ...(settings ? { settings } : {}) };
    // A limits card of this provider may still be there, out of sight.
    save([...items.filter((entry) => entry.id !== item.id), item]);
    setSaid(`${titleOf(item)} added`);
  };
  const takeOff = (item: HomeWidget) => {
    save(items.filter((entry) => entry.id !== item.id));
    setSaid(`${titleOf(item)} removed`);
  };
  const remove = (item: HomeWidget) => {
    const at = shown.indexOf(item);
    refocus.current = shown[at + 1]?.id ?? shown[at - 1]?.id ?? null;
    if (!refocus.current) addButton.current?.focus();
    takeOff(item);
  };
  const chooseDefault = (action: "keep" | "reset" | "studio") => {
    setDefaults(false);
    setSettingsOf(null);
    if (action === "keep") {
      // The page keeps a layout of its own, so another default later leaves it as it is.
      const mine: HomeLayout = { version: 1, items: items.filter((item) => item.kind !== "custom" || visible(item)) };
      if (!layout) write(mine);
      void setPreference("homeDefault", mine);
      setNote("Saved. Workspaces you have not changed show this too.");
      return;
    }
    if (action === "studio") void setPreference("homeDefault", null);
    write(null);
    setNote(action === "studio" ? "Back to Codara's default." : "Back to your default.");
  };
  const closeLibrary = useCallback(() => setAdding(false), []);
  const finish = () => {
    setEditing(false);
    setSettingsOf(null);
    setAdding(false);
    setNote("");
  };

  if (!hydrated) return null;
  return <LimitsContext.Provider value={limits}><CustomWidgets.Provider value={custom}><SharedUsage wide={shown.some((item) => item.kind === "activity" && item.size === "wide")}>
    <section className={`home-widgets${editing ? " is-editing" : ""}`} aria-label="Widgets" onKeyDown={(event) => {
      // React also brings keys here from the library and its menus.
      if (event.key !== "Escape" || event.defaultPrevented || adding || (!editing && !settingsOf)) return;
      event.preventDefault();
      if (settingsOf) setSettingsOf(null);
      else finish();
    }}>
      <div ref={grid} className="home-grid" data-moving={drag ? "" : undefined}>
        {drag && <div className="home-slot" data-size={items.find((item) => item.id === drag.id)?.size} aria-hidden style={{ order: drag.to, minHeight: drag.height }} />}
        {shown.map((item) => {
          const { component: Widget, settings: Settings, icon } = WIDGETS[item.kind];
          const title = titleOf(item);
          const setting = settingsOf === item.id && Settings;
          return <article key={item.id} className="home-card" data-widget={item.id} data-kind={item.kind} data-size={item.size}
            data-dragging={drag?.id === item.id || undefined} aria-label={title}
            style={!drag ? undefined : drag.id === item.id ? { width: drag.width, height: drag.height } : { order: orderOf(item.id) }}
            onPointerDown={(event) => {
              if (!editing || setting || event.pointerType !== "mouse" || (event.target as Element).closest("button, a, input, select, textarea, label")) return;
              event.preventDefault();
              press(event, item.id);
            }}>
            {editing && <div className="home-tools" role="group" aria-label={`Edit ${title}`}>
              <button type="button" className="home-handle" aria-label={`Move ${title}`} title="Drag to move, or use the arrow keys"
                onKeyDown={(event) => move(event, item)}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  event.currentTarget.focus();
                  press(event, item.id);
                }}><Glyph d="M6 4v.01M10 4v.01M6 8v.01M10 8v.01M6 12v.01M10 12v.01" /><span>{title}</span></button>
              {Settings && <button type="button" aria-label={`${title} settings`} title="Settings" aria-pressed={!!setting}
                onClick={() => setSettingsOf(setting ? null : item.id)}><Glyph d="M2.5 5h11M2.5 11h11M6 3.4v3.2M10 9.4v3.2" /></button>}
              <button type="button" aria-label={`Make ${title} ${item.size === "wide" ? "small" : "wide"}`} title={item.size === "wide" ? "Make small" : "Make wide"}
                onClick={() => { change(item.id, { size: item.size === "wide" ? "small" : "wide" }); setSaid(`${title} is ${item.size === "wide" ? "small" : "wide"}`); }}>
                <Glyph d={item.size === "wide" ? sizeIcon : "M2.5 4.5h11v7h-11zM5.5 8h5M9 6.5 10.5 8 9 9.5M7 6.5 5.5 8 7 9.5"} /></button>
              <button type="button" aria-label={`Remove ${title}`} title="Remove" onClick={() => remove(item)}><Glyph d="m4.5 4.5 7 7m0-7-7 7" /></button>
            </div>}
            {setting ? <>
              <header className="home-card-head"><WidgetIcon name={icon} /><h2>{title}</h2>
                <div className="home-card-note"><button type="button" className="home-link" onClick={() => setSettingsOf(null)}>Done</button></div></header>
              <Settings value={item.settings ?? {}} close={() => setSettingsOf(null)}
                change={(next: HomeWidgetSettings) => change(item.id, { settings: next })} />
            </> : <WidgetBoundary fallback={(retry) => <Card icon={icon} title={title}><Quiet retry={retry}>This widget stopped working.</Quiet></Card>}>
              <Widget item={item} workspaceCwd={workspaceCwd} settings={() => setSettingsOf(item.id)} />
            </WidgetBoundary>}
          </article>;
        })}
        {shown.length === 0 && <p className="home-quiet home-bare">No widgets on this page.</p>}
      </div>
      <footer className="home-edit">
        {editing ? <>
          <button ref={addButton} type="button" className="spark-btn" aria-haspopup="dialog" onClick={() => setAdding(true)}>Add widget</button>
          <button ref={defaultsButton} type="button" className="spark-btn" aria-haspopup="menu" aria-expanded={defaults} onClick={() => setDefaults(!defaults)}>Default</button>
          <AnchoredMenu anchorRef={defaultsButton} open={defaults} className="spark-menu home-defaults" role="menu" ariaLabel="Default widgets" menuItems
            onClose={(reason) => { setDefaults(false); if (reason === "escape") defaultsButton.current?.focus(); }}>
            <button type="button" role="menuitem" className="spark-menu-item" disabled={standing} onClick={() => chooseDefault("keep")}>Use this page as my default</button>
            {own && <button type="button" role="menuitem" className="spark-menu-item" disabled={standing} onClick={() => chooseDefault("reset")}>Reset to my default</button>}
            {own && <hr />}
            <button type="button" role="menuitem" className="spark-menu-item" disabled={standing && !own} onClick={() => chooseDefault("studio")}>Reset to Codara’s default</button>
          </AnchoredMenu>
          <button type="button" className="spark-btn is-primary" onClick={finish}>Done</button>
        </> : <button type="button" className="home-link" data-feature-tip="home-widget" onClick={() => setEditing(true)}>Edit widgets</button>}
      </footer>
      {editing && note && <p className="home-default-note" role="status">{note}</p>}
      {adding && <WidgetLibrary entries={widgetLibrary(shown, limits.connected, custom ?? [])} workspaceCwd={workspaceCwd}
        agents={agents} onAsk={(...request) => { finish(); onAsk(...request); }}
        full={items.length >= MAX_HOME_WIDGETS} onClose={closeLibrary} onToggle={(entry) => (entry.shown ? takeOff(entry.shown) : add(entry))} />}
      <p className="spark-sr-only" role="status" aria-live="polite">{said}</p>
    </section>
  </SharedUsage></CustomWidgets.Provider></LimitsContext.Provider>;
}
