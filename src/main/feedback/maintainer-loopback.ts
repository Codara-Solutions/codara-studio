// GitHub's web sign-in for a maintainer: a one-use server on 127.0.0.1 takes
// the redirect from the person's own browser. PKCE and a random state tie the
// code to this run; the verifier never leaves this process until the code is
// exchanged. Electron-free (scripts/test-maintainer-reports.cjs).

import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
// GitHub matches the callback address exactly, port included. These are the
// ones registered in the App and accepted by the service, tried in order.
export const LOOPBACK_PORTS: readonly number[] = [17893, 23719, 29461];

export type LoopbackResult =
  | { ok: true; code: string; codeVerifier: string; redirectUri: string }
  | { ok: false; reason: "cancelled" | "denied" | "timeout" | "browser" | "ports" };

export interface LoopbackOptions {
  clientId: string;
  openExternal(url: string): Promise<void>;
  signal: AbortSignal;
  timeoutMs?: number;
  ports?: readonly number[];
}

function listen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const failed = () => {
      server.off("listening", listening);
      resolve(false);
    };
    const listening = () => {
      server.off("error", failed);
      resolve(true);
    };
    server.once("error", failed);
    server.once("listening", listening);
    server.listen(port, "127.0.0.1");
  });
}

// Static: nothing from the request is ever echoed.
const PAGE =
  '<!doctype html><meta charset="utf-8"><title>Codara Studio</title>' +
  '<body style="font:15px system-ui,sans-serif;margin:3em">You can close this tab and go back to Codara Studio.</body>';

export async function githubLoopbackSignIn(options: LoopbackOptions): Promise<LoopbackResult> {
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  let finish!: (result: LoopbackResult) => void;
  const result = new Promise<LoopbackResult>((resolve) => (finish = resolve));
  let used = false;
  let redirectUri = "";

  const server = createServer((req, res) => {
    const reply = (status: number, body: string) => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "referrer-policy": "no-referrer",
        connection: "close",
      });
      res.end(body);
    };
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      return reply(400, "");
    }
    // The Host check keeps a page that rebinds a name to this address out.
    if (req.method !== "GET" || url.pathname !== "/callback" || req.headers.host !== new URL(redirectUri).host) {
      return reply(404, "");
    }
    // A request without the right state is not this sign-in: keep waiting.
    if (used || url.searchParams.get("state") !== state) return reply(400, "");
    used = true;
    const code = url.searchParams.get("code");
    res.once("close", () =>
      finish(
        code && !url.searchParams.has("error")
          ? { ok: true, code, codeVerifier, redirectUri }
          : { ok: false, reason: "denied" },
      ),
    );
    reply(200, PAGE);
  });

  const cancel = () => finish({ ok: false, reason: "cancelled" });
  const timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), options.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
  try {
    for (const port of options.ports ?? LOOPBACK_PORTS) {
      if (!(await listen(server, port))) continue;
      redirectUri = `http://127.0.0.1:${port}/callback`;
      break;
    }
    if (!redirectUri) return { ok: false, reason: "ports" };
    if (options.signal.aborted) cancel();
    else {
      options.signal.addEventListener("abort", cancel);
      const authorize = new URL(GITHUB_AUTHORIZE_URL);
      authorize.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      options.openExternal(authorize.toString()).catch(() => finish({ ok: false, reason: "browser" }));
    }
    return await result;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", cancel);
    server.close();
    server.closeAllConnections();
  }
}
