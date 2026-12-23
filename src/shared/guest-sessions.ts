// Past agent sessions of an SSH workspace, read on the guest for each request.
// Nothing here may be stored: not in the session index, preferences, the tab
// layout or a log. The renderer holds a row only while the launcher shows it.

export const GUEST_SESSION_AGENTS = ["pi", "omp", "claude", "codex", "grok"] as const;
export type GuestSessionAgent = (typeof GUEST_SESSION_AGENTS)[number];

/** `key` is a digest made on the guest. It names a session only to that guest. */
export interface GuestSessionRef {
  agent: GuestSessionAgent;
  key: string;
}

export interface GuestSessionRow extends GuestSessionRef {
  /** One attempt to remove this exact version on the host that listed it. */
  deleteTicket?: string;
  title: string;
  /** The matching text of a search, else null. */
  snippet: string | null;
  at: number;
}

export interface GuestSessionPage {
  rows: GuestSessionRow[];
  more: boolean;
  /** The guest stopped at a limit, so some results may be missing. */
  partial: boolean;
}

export interface GuestSessionPreview {
  messages: { role: "user" | "assistant"; text: string }[];
  /** The session has messages before these. */
  earlier: boolean;
}

export type GuestSessionFailure = "offline" | "python" | "gone" | "failed" | "busy" | "linked" | "unreadable" | "unknown";
export type GuestSessionResult<T> = { ok: true; value: T } | { ok: false; reason: GuestSessionFailure };

export const GUEST_SESSION_PAGE = 20;
export const GUEST_SESSION_MAX_OFFSET = 180;
export const GUEST_SESSION_QUERY_MAX = 200;
