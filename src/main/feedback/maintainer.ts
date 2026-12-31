// Reports from users, for people who can merge into Codara Studio: sign-in,
// the session and the service's /v1/maintainer routes (the contract is
// docs/feedback-api.md in the service's repository). The session token is kept
// encrypted by the system keyring, together with the service that issued it,
// and is sent to that service only. No function here returns it: the renderer
// learns states, reports and plain sentences. The reports are strangers' text
// and no agent tool reaches them.
//
// Electron-free (maintainer-app.ts wires it in; scripts/test-maintainer-reports.cjs).

import {
  retryAfterText,
  type FeedbackStatus,
  type MaintainerDone,
  type MaintainerFailure,
  type MaintainerPage,
  type MaintainerReport,
  type MaintainerSignIn,
  type MaintainerState,
} from "../../shared/feedback";
import { feedbackItemOf } from "./admin";
import { feedbackRequest, feedbackServiceUrl, type FeedbackHttpResult, type FeedbackRequestOptions } from "./client";
import { githubLoopbackSignIn, LOOPBACK_PORTS, type LoopbackResult } from "./maintainer-loopback";
import type { FeedbackStore } from "./store";

export const REPORTS_PAGE_SIZE = 50;
// The service may ask GitHub a few things before it answers.
const TIMEOUT_MS = 25_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface Keyring {
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

export interface MaintainerDeps {
  store: Pick<FeedbackStore, "read" | "update">;
  /** Null when nothing can encrypt on this system. */
  keyring(): Keyring | null;
  openExternal(url: string): Promise<void>;
  request?: FeedbackRequestOptions;
  signInTimeoutMs?: number;
  signInPorts?: readonly number[];
}

const SIGN_IN_STOPPED: Record<Exclude<LoopbackResult, { ok: true }>["reason"], string> = {
  cancelled: "Sign-in was cancelled.",
  denied: "GitHub did not authorise the sign-in.",
  timeout: "The sign-in was not finished within 5 minutes. Try again.",
  browser: "Could not open your browser.",
  ports: `Studio could not start the sign-in: ports ${LOOPBACK_PORTS.join(", ")} on this computer are all in use. Close the program using one of them and try again.`,
};

export function createMaintainer(deps: MaintainerDeps) {
  let pending: { abort: AbortController; done: Promise<MaintainerSignIn> } | null = null;

  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body: unknown, token: string | null, signal?: AbortSignal) =>
    feedbackRequest(method, path, body, token ? { Authorization: `Bearer ${token}` } : {}, {
      timeoutMs: TIMEOUT_MS,
      ...deps.request,
      ...(signal ? { signal } : {}),
    });

  async function sessionToken(): Promise<string | null> {
    const encoded = (await deps.store.read()).maintainerSession;
    const keyring = deps.keyring();
    if (typeof encoded !== "string" || !keyring) return null;
    try {
      const saved = JSON.parse(keyring.decryptString(Buffer.from(encoded, "base64"))) as { token?: unknown; service?: unknown };
      // A launch that points Studio at another service must not receive it.
      if (saved.service !== feedbackServiceUrl(deps.request?.env)) return null;
      return typeof saved.token === "string" && TOKEN.test(saved.token) ? saved.token : null;
    } catch {
      return null;
    }
  }

  /** Drops the saved session, unless a newer sign-in replaced it meanwhile. */
  async function forget(token: string): Promise<void> {
    if ((await sessionToken()) === token) await deps.store.update({ maintainerSession: undefined });
  }

  async function failure(result: FeedbackHttpResult, token: string): Promise<MaintainerFailure> {
    const fail = (problem: MaintainerFailure["problem"], message: string): MaintainerFailure => ({ ok: false, problem, message });
    if ("failure" in result) return fail("offline", "Could not reach the feedback service. Check your connection and try again.");
    if (result.status === 401) {
      await forget(token);
      return fail("signed_out", "Your sign-in ended. Sign in again under Settings, About.");
    }
    if (result.status === 403 && result.body?.error === "not_a_maintainer") {
      await forget(token);
      return fail("no_access", "Your GitHub account can no longer merge into Codara Studio, so Studio signed you out.");
    }
    if (result.body?.error === "github_unavailable") {
      return fail("unavailable", "GitHub could not confirm your access just now. Try again in a moment.");
    }
    return fail("unavailable", "The feedback service is not available right now. Try again later.");
  }

  async function exchange(signal: AbortSignal): Promise<MaintainerSignIn> {
    const no = (message: string): MaintainerSignIn => ({ ok: false, message });
    const unreachable = "Could not reach the feedback service. Check your connection and try again.";
    const config = await call("GET", "/v1/maintainer/config", undefined, null, signal);
    if (signal.aborted) return no(SIGN_IN_STOPPED.cancelled);
    if ("failure" in config) return no(unreachable);
    const clientId = config.body?.clientId;
    if (config.status !== 200 || typeof clientId !== "string") return no("Reports are not available on the feedback service yet.");

    const redirect = await githubLoopbackSignIn({
      clientId,
      openExternal: deps.openExternal,
      signal,
      ...(deps.signInTimeoutMs ? { timeoutMs: deps.signInTimeoutMs } : {}),
      ...(deps.signInPorts ? { ports: deps.signInPorts } : {}),
    });
    if (!redirect.ok) return no(SIGN_IN_STOPPED[redirect.reason]);
    const { code, codeVerifier, redirectUri } = redirect;
    const session = await call("POST", "/v1/maintainer/session", { code, codeVerifier, redirectUri }, null, signal);
    if (signal.aborted) return no(SIGN_IN_STOPPED.cancelled);
    if ("failure" in session) return no(unreachable);
    if (session.status === 403) return no("Your GitHub account cannot merge into Codara Studio, so there are no reports to show.");
    if (session.status === 429) return no(`Too many sign-in attempts. Try again ${retryAfterText(session.retryAfterSeconds)}.`);
    const token = session.body?.token;
    const keyring = deps.keyring();
    if (session.status !== 201 || typeof token !== "string" || !TOKEN.test(token) || !keyring) {
      return no("Sign-in did not work. Try again.");
    }
    try {
      const saved = JSON.stringify({ token, service: feedbackServiceUrl(deps.request?.env) });
      const encrypted = keyring.encryptString(saved);
      // A keyring that cannot read its own output would lose the session.
      if (keyring.decryptString(encrypted) !== saved) throw new Error("round trip");
      await deps.store.update({ maintainerSession: encrypted.toString("base64") });
    } catch {
      return no("The sign-in could not be saved on this computer.");
    }
    return { ok: true };
  }

  return {
    async state(): Promise<MaintainerState> {
      return { signedIn: (await sessionToken()) !== null, signingIn: pending !== null, canSave: deps.keyring() !== null };
    },

    /** A second call while one is waiting gets the same answer. */
    signIn(): Promise<MaintainerSignIn> {
      if (pending) return pending.done;
      if (!deps.keyring()) return Promise.resolve({ ok: false, message: "This system has no keyring to keep a sign-in." });
      const abort = new AbortController();
      const done = exchange(abort.signal)
        .catch((): MaintainerSignIn => ({ ok: false, message: "Sign-in did not work. Try again." }))
        .finally(() => {
          pending = null;
        });
      pending = { abort, done };
      return done;
    },

    async cancelSignIn(): Promise<void> {
      pending?.abort.abort();
      await pending?.done;
    },

    async signOut(): Promise<void> {
      const token = await sessionToken();
      // Forgotten here first: telling the service can take a while, or fail.
      await deps.store.update({ maintainerSession: undefined });
      if (token) await call("DELETE", "/v1/maintainer/session", undefined, token);
    },

    async reports(status: FeedbackStatus, cursor?: string | null): Promise<MaintainerPage> {
      const token = await sessionToken();
      if (!token) return { ok: false, problem: "signed_out", message: "Sign in under Settings, About to read reports." };
      const query = new URLSearchParams({ status, limit: String(REPORTS_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const result = await call("GET", `/v1/maintainer/reports?${query}`, undefined, token);
      if ("failure" in result || result.status !== 200 || !Array.isArray(result.body?.items)) return failure(result, token);
      const items: MaintainerReport[] = [];
      for (const raw of result.body.items as unknown[]) {
        const item = feedbackItemOf(raw);
        if (!item) continue;
        const { installId: _never, ...report } = item;
        items.push(report);
      }
      const next = result.body.nextCursor;
      return { ok: true, items, nextCursor: typeof next === "string" ? next : null };
    },

    async markDone(ids: readonly string[]): Promise<MaintainerDone> {
      const done: string[] = [];
      for (const id of ids.filter((value) => UUID.test(value))) {
        const token = await sessionToken();
        if (!token) return { done, failure: { ok: false, problem: "signed_out", message: "Sign in under Settings, About to read reports." } };
        const result = await call("PATCH", `/v1/maintainer/reports/${id}`, { status: "done" }, token);
        // Gone already (an admin deleted it): nothing left to mark.
        if (!("failure" in result) && (result.status === 200 || result.status === 404)) done.push(id);
        else return { done, failure: await failure(result, token) };
      }
      return { done };
    },
  };
}
