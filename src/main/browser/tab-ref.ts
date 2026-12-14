// The tab ids agents pass as `tabId`. A Codara browser tab keeps the bare id
// it always had (`preview:<id>` is accepted too); a tab of the user's own
// browser, reached through the Codara extension, is `chrome:<tabId>` in
// Chrome and the other Chromium browsers and `firefox:<tabId>` in Firefox,
// or `chrome:<link>/<tabId>` when more than one browser is connected and the
// numeric id alone is ambiguous. The word only says which browser the tab is
// in: both name the same kind of tab, and an id written with the other word
// finds the same tab, since the Firefox extension showed `chrome:` ids up to
// 0.1.6. No tabId means the caller's own Codara tab: a tab of the user's
// browser is only ever used when an agent names it.

/** The word a user-browser tab id starts with. */
export type UserBrowserWord = "chrome" | "firefox";

export type BrowserTabRef =
  | { kind: "preview"; tabId: string }
  | { kind: "chrome"; tabId: number; linkId: string | null; word?: UserBrowserWord };

const USER_BROWSER_WORD = /^(?:chrome|firefox):/i;
const USER_BROWSER = /^(chrome|firefox):(?:([a-z0-9][a-z0-9-]{0,31})\/)?(\d{1,10})$/i;

export class BrowserTabRefError extends Error {}

/** Null when no tab is named. Throws for a malformed id of the user's browser. */
export function parseTabRef(value: unknown): BrowserTabRef | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (USER_BROWSER_WORD.test(raw)) {
    const match = USER_BROWSER.exec(raw);
    if (!match) {
      const firefox = /^firefox:/i.test(raw);
      throw new BrowserTabRefError(
        `"${raw}" is not a ${firefox ? "Firefox" : "Chrome"} tab id. Use the id codara_preview_list returns, such as ${firefox ? "firefox" : "chrome"}:123.`,
      );
    }
    const word = match[1].toLowerCase() as UserBrowserWord;
    return { kind: "chrome", tabId: Number(match[3]), linkId: match[2] ? match[2].toLowerCase() : null, word };
  }
  if (/^preview:/i.test(raw)) return { kind: "preview", tabId: raw.slice("preview:".length) };
  return { kind: "preview", tabId: raw };
}

export function formatTabRef(ref: BrowserTabRef): string {
  if (ref.kind === "preview") return ref.tabId;
  const word = ref.word ?? "chrome";
  return ref.linkId ? `${word}:${ref.linkId}/${ref.tabId}` : `${word}:${ref.tabId}`;
}

/** Whether a tabId names a tab of the user's own browser (`chrome:` or `firefox:`), well formed or not. */
export function isChromeTabRef(value: unknown): boolean {
  return typeof value === "string" && USER_BROWSER_WORD.test(value.trim());
}
