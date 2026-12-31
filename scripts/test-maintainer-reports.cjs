// Reports from users (src/main/feedback/maintainer.ts, maintainer-loopback.ts,
// groupReports) against the local fake service, with this test standing in for
// the person's browser. Never GitHub or the real service.
//
// - the loopback address takes one redirect with the right state, from a
//   request addressed to it, and is gone afterwards, after a timeout or a
//   cancel
// - the code goes to the service with the PKCE verifier of this run
// - the session is stored only encrypted, sent only to the service that
//   issued it, and no call returns it (the renderer gets these returns)
// - lost rights and ended sessions forget it; an outage keeps it
// - problem reports with the same first line and description group
//
//   node scripts/test-maintainer-reports.cjs

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const esbuild = require("esbuild");
const { startFeedbackService } = require("../tests/e2e/fixtures/feedback-service.cjs");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const output = await esbuild.build({
    stdin: {
      contents: 'export * from "./src/main/feedback/maintainer"; export * from "./src/shared/feedback"; export { LOOPBACK_PORTS } from "./src/main/feedback/maintainer-loopback";',
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", output.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

// The browser arriving at the loopback address.
function visit(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
  });
}

// Ports nobody holds right now, standing in for the registered three.
async function freePorts(count) {
  const held = await Promise.all(
    Array.from({ length: count }, () => new Promise((resolve) => {
      const server = net.createServer().listen(0, "127.0.0.1", () => resolve(server));
    })),
  );
  const ports = held.map((server) => server.address().port);
  await Promise.all(held.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

const occupy = (port) =>
  new Promise((resolve) => {
    const server = net.createServer().listen(port, "127.0.0.1", () => resolve(server));
  });

async function main() {
  const { createMaintainer, groupReports, LOOPBACK_PORTS } = await load();
  const service = await startFeedbackService({ clientId: "FAKEclient" });
  const fake = service.state.maintainer;
  const data = {};
  const store = {
    read: async () => data,
    update: async (patch) => void Object.assign(data, patch),
  };
  // Stands in for safeStorage: reversible, and never the plain text.
  const flip = (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a));
  const keyring = () => ({ encryptString: (text) => flip(Buffer.from(text)), decryptString: (buf) => flip(buf).toString() });
  const returned = [];
  const keep = (value) => (returned.push(JSON.stringify(value ?? null)), value);

  const ports = await freePorts(3);
  let opened;
  let browserOpened;
  const nextBrowser = () => new Promise((resolve) => (browserOpened = resolve));
  const make = (extra = {}) =>
    createMaintainer({
      store,
      keyring,
      openExternal: async (url) => {
        opened = new URL(url);
        browserOpened?.(opened);
      },
      request: { env: { CODARA_FEEDBACK_URL: service.url } },
      signInPorts: ports,
      ...extra,
    });
  const redirect = (authorize, query) => {
    const url = new URL(authorize.searchParams.get("redirect_uri"));
    url.search = new URLSearchParams({ state: authorize.searchParams.get("state"), ...query }).toString();
    return url;
  };
  const gone = (url) => assert.rejects(visit(url), /ECONNREFUSED|ECONNRESET/);

  try {
    const maintainer = make();
    assert.deepEqual(keep(await maintainer.state()), { signedIn: false, signingIn: false, canSave: true });

    // Sign-in: wrong state and a foreign Host are turned away, then one redirect works once.
    let browser = nextBrowser();
    let done = maintainer.signIn();
    const authorize = await browser;
    assert.equal(maintainer.signIn(), done, "a second click waits for the same sign-in");
    assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(authorize.searchParams.get("client_id"), "FAKEclient");
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("redirect_uri"), `http://127.0.0.1:${ports[0]}/callback`);
    const malformed = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: ports[0], path: "//", agent: false }, (res) => resolve(res.resume().statusCode)).on("error", reject);
    });
    assert.equal(malformed, 400);
    assert.equal((await visit(redirect(authorize, { code: fake.code, state: "wrong" }))).status, 400);
    assert.equal((await visit(redirect(authorize, { code: fake.code }), { host: "evil.example" })).status, 404);
    assert.ok(!service.state.requests.some((r) => r.path === "/v1/maintainer/session"), "nothing was exchanged");
    const callback = redirect(authorize, { code: fake.code });
    const page = await visit(callback);
    assert.equal(page.status, 200);
    assert.ok(!page.body.includes("FAKEcode1"), "the page echoes nothing");
    await gone(callback);
    assert.deepEqual(keep(await done), { ok: true });

    const exchange = JSON.parse(service.state.requests.find((r) => r.path === "/v1/maintainer/session").body);
    assert.equal(exchange.redirectUri, authorize.searchParams.get("redirect_uri"));
    assert.equal(
      createHash("sha256").update(exchange.codeVerifier).digest("base64url"),
      authorize.searchParams.get("code_challenge"),
    );
    const [token] = [...fake.sessions];
    assert.ok(!JSON.stringify(data).includes(token), "never stored in plain text");
    assert.equal(keep(await maintainer.state()).signedIn, true);

    // Another service address gets nothing, not even the token.
    const before = service.state.requests.length;
    const elsewhere = make({ request: { env: { CODARA_FEEDBACK_URL: service.url.replace("127.0.0.1", "localhost") } } });
    assert.equal(keep(await elsewhere.reports("open")).problem, "signed_out");
    assert.equal(service.state.requests.length, before);

    // Reports: pages, and no install id even from a service that sends one.
    for (const n of [1, 2, 3]) {
      service.state.items.push({
        id: `00000000-0000-4000-8000-00000000000${n}`,
        createdAt: `2026-11-1${n}T12:00:00.000Z`,
        kind: "bug",
        source: "user",
        message: `Made-up report ${n}`,
        appVersion: "1.0.0",
        platform: "linux-x64",
        contact: null,
        installId: "install-must-not-arrive",
        status: "open",
        doneAt: null,
      });
    }
    fake.pageSize = 2;
    fake.leak = true;
    const first = keep(await maintainer.reports("open"));
    assert.equal(first.items.length, 2);
    const second = keep(await maintainer.reports("open", first.nextCursor));
    assert.deepEqual([second.items.length, second.nextCursor], [1, null]);
    assert.ok(!JSON.stringify([first, second]).includes("install"));

    const ids = first.items.map((item) => item.id);
    assert.deepEqual(keep(await maintainer.markDone([...ids, "../../admin"])), { done: ids });
    assert.equal(keep(await maintainer.reports("done")).items.length, 2);

    // An outage keeps the session.
    service.state.next.push("unavailable");
    assert.equal(keep(await maintainer.reports("open")).problem, "unavailable");
    const offline = make({
      request: { env: { CODARA_FEEDBACK_URL: service.url }, fetchImpl: async () => { throw new Error("offline"); } },
    });
    assert.equal(keep(await offline.reports("open")).problem, "offline");
    assert.equal(keep(await maintainer.state()).signedIn, true);

    // Lost rights end it.
    fake.access = false;
    assert.equal(keep(await maintainer.reports("open")).problem, "no_access");
    assert.equal(keep(await maintainer.state()).signedIn, false);
    fake.access = true;

    const signIn = async (on = maintainer) => {
      fake.code = "FAKEcode2";
      const seen = nextBrowser();
      const result = on.signIn();
      await visit(redirect(await seen, { code: "FAKEcode2" }));
      return keep(await result);
    };

    // A session the service no longer knows is forgotten.
    assert.deepEqual(await signIn(), { ok: true });
    fake.sessions.clear();
    assert.equal(keep(await maintainer.reports("open")).problem, "signed_out");
    assert.equal(keep(await maintainer.state()).signedIn, false);

    // Sign out forgets first, then tells the service.
    let savedWhenTold = "never told";
    const leaving = make({
      request: {
        env: { CODARA_FEEDBACK_URL: service.url },
        fetchImpl: (url, init) => {
          if (init.method === "DELETE") savedWhenTold = data.maintainerSession;
          return fetch(url, init);
        },
      },
    });
    await signIn();
    keep(await leaving.signOut());
    assert.equal(savedWhenTold, undefined);
    assert.equal(fake.sessions.size, 0);
    assert.equal(data.maintainerSession, undefined);

    // Not a maintainer.
    fake.access = false;
    const refused = await signIn();
    assert.match(refused.message, /cannot merge/);
    assert.equal(data.maintainerSession, undefined);
    fake.access = true;

    // Denied on GitHub, timed out, cancelled: nothing saved and the address is gone.
    browser = nextBrowser();
    done = maintainer.signIn();
    await visit(redirect(await browser, { error: "access_denied" }));
    assert.match(keep(await done).message, /did not authorise/);

    const hasty = make({ signInTimeoutMs: 200 });
    assert.match(keep(await hasty.signIn()).message, /not finished/);
    await gone(redirect(opened, { code: "late" }));

    browser = nextBrowser();
    done = maintainer.signIn();
    const cancelled = await browser;
    await maintainer.cancelSignIn();
    assert.match(keep(await done).message, /cancelled/);
    await gone(redirect(cancelled, { code: "late" }));
    assert.equal(data.maintainerSession, undefined);

    // A busy port moves to the next; all three busy says so.
    const held = [await occupy(ports[0])];
    try {
      browser = nextBrowser();
      done = maintainer.signIn();
      assert.equal((await browser).searchParams.get("redirect_uri"), `http://127.0.0.1:${ports[1]}/callback`);
      await maintainer.cancelSignIn();
      held.push(await occupy(ports[1]), await occupy(ports[2]));
      assert.match(keep(await maintainer.signIn()).message, /all in use/);
    } finally {
      for (const server of held) server.close();
    }
    assert.deepEqual(LOOPBACK_PORTS, [17893, 23719, 29461]);

    const issued = service.state.requests
      .map((r) => (r.headers.authorization || "").replace(/^Bearer /, ""))
      .filter(Boolean);
    assert.ok(issued.length > 0);
    for (const secret of [token, ...issued]) assert.ok(!returned.join("\n").includes(secret), "no call returns the token");

    // Grouping.
    const report = (id, message, source = "agent") => ({ id, message, source });
    const groups = groupReports([
      report("a", "[Studio issue] chat · flaky · affects both\nfreezes"),
      report("b", "A thought", "user"),
      report("c", "[Studio issue] chat · flaky · affects both\r\nfreezes"),
      report("d", "[Studio issue] chat · flaky · affects both\nscrolls away"),
      report("e", "A thought", "user"),
      report("f", "[Studio issue] chat · flaky · affects both\nfreezes", "user"),
    ]);
    assert.deepEqual(groups.map((group) => group.map((item) => item.id)), [["a", "c"], ["b"], ["d"], ["e"], ["f"]]);
  } finally {
    await service.close();
  }
  console.log("test-maintainer-reports: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
