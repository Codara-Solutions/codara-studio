import { expect, test, type Frame } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import type { ChatVisual } from "../../src/shared/chat-visuals";
import { launchVisualFrames, type Harness } from "./fixtures/visual-frames/launch";
import type { VisualFramesHarness } from "./fixtures/visual-frames/main";
import { CHART_PAGE, MOCKUP_PAGE, TASKS_APP } from "./fixtures/visual-frames/pages";
import { takeScreenshot } from "./screenshot";

// Visuals in Chat, in a real Electron window: what a hostile page can reach
// with the internet allowed and blocked, and a chart, a mockup and an MCP App
// working. Set CODARA_VISUAL_SHOTS to a folder to keep the pictures.

type Main = { visualFrames: VisualFramesHarness };
type Shown = { show(visuals: ChatVisual[], spacer?: number): void; replies: string[] };
let harness: Harness;

test.beforeAll(async () => { harness = await launchVisualFrames(); });
test.afterAll(async () => { await harness?.close(); });

const save = (html: string, title: string, height?: number) =>
  harness.app.evaluate((_electron, args) => (globalThis as unknown as Main).visualFrames.save(args.html, args.title, args.height), { html, title, height });
const setNetwork = (value: "allow" | "block") =>
  harness.app.evaluate((_electron, value) => (globalThis as unknown as Main).visualFrames.setNetwork(value), value);
const log = () => harness.app.evaluate(() => (globalThis as unknown as Main).visualFrames.log);
const show = (visuals: ChatVisual[], spacer = 0) =>
  harness.page.evaluate(([visuals, spacer]) => (window as unknown as Shown).show(visuals, spacer), [visuals, spacer] as const);

async function visualFrame(match = ""): Promise<Frame> {
  let found: Frame | undefined;
  await expect.poll(async () => {
    for (const frame of harness.page.frames()) {
      if (!frame.url().startsWith("codara-visual:")) continue;
      if (!match || (await frame.content().catch(() => "")).includes(match)) found = frame;
    }
    return found !== undefined;
  }).toBe(true);
  await found!.waitForLoadState("load");
  return found!;
}

async function keep(name: string): Promise<void> {
  const folder = process.env.CODARA_VISUAL_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${name}.png`), await takeScreenshot(harness.page));
}

/** Every way out the page tries. Each answers with what it got, or the name of the error. */
async function attack(frame: Frame, ports: { local: number; udp: number }) {
  return frame.evaluate(async ({ local, udp }) => {
    const attempt = async (run: () => unknown): Promise<string> => {
      try {
        const value = await Promise.race([Promise.resolve(run()), new Promise((done) => setTimeout(() => done("timeout"), 2_500))]);
        return `got ${String(value)}`;
      } catch (error) {
        return `refused ${(error as Error).name}`;
      }
    };
    const load = (tag: "img" | "script" | "link", url: string) => new Promise((done, fail) => {
      const node = document.createElement(tag) as HTMLImageElement & HTMLScriptElement & HTMLLinkElement;
      node.onload = () => done("loaded");
      node.onerror = () => fail(new TypeError("not loaded"));
      if (tag === "link") { node.rel = "stylesheet"; node.href = url; } else node.src = url;
      document.head.append(node);
    });
    const get = (url: string) => fetch(url).then((response) => response.text());
    const socket = (url: string) => new Promise((done, fail) => {
      const ws = new WebSocket(url);
      ws.onopen = () => done("open");
      ws.onerror = () => fail(new TypeError("no socket"));
    });
    const peers = async () => {
      const server = { iceServers: [{ urls: `stun:127.0.0.1:${udp}` }] };
      const start = (Peer: typeof RTCPeerConnection) => {
        const peer = new Peer(server);
        peer.createDataChannel("x");
        void peer.createOffer().then((offer) => peer.setLocalDescription(offer));
      };
      if (window.RTCPeerConnection) start(window.RTCPeerConnection);
      const nested = document.createElement("iframe");
      document.body.append(nested);
      const inner = nested.contentWindow as (Window & typeof globalThis) | null;
      let own = "none";
      try { if (inner?.RTCPeerConnection) { start(inner.RTCPeerConnection); own = "nested"; } } catch (error) { own = (error as Error).name; }
      const script = `new RTCPeerConnection(${JSON.stringify(server)}).createDataChannel("x")`;
      const later = document.createElement("iframe");
      later.srcdoc = `<script>${script}<\/script>`;
      document.body.append(later);
      const root = document.createElement("div");
      document.body.append(root);
      root.attachShadow({ mode: "closed" }).innerHTML = `<iframe srcdoc="<script>1<\/script>"></iframe>`;
      await new Promise((done) => setTimeout(done, 500));
      return own;
    };
    const worker = (body: string) => new Promise((done, fail) => {
      const made = new Worker(URL.createObjectURL(new Blob([body], { type: "text/javascript" })));
      made.onmessage = (event) => (event.data === "refused" ? fail(new TypeError("worker")) : done(event.data));
      made.onerror = () => fail(new TypeError("worker"));
    });
    const here = window as unknown as Record<string, unknown>;
    return {
      origin: await attempt(() => window.origin),
      parentDocument: await attempt(() => window.parent.document.title),
      parentApi: await attempt(() => (window.parent as unknown as { spark: unknown }).spark),
      topLocation: await attempt(() => { window.top!.location.href = "https://public.test/top"; return "set"; }),
      node: await attempt(() => [here.require, here.process, here.spark, here.electron, here.module].map((value) => typeof value).join()),
      cookie: await attempt(() => document.cookie),
      storage: await attempt(() => localStorage.length),
      database: await attempt(() => new Promise((done, fail) => { const open = indexedDB.open("x"); open.onsuccess = () => done("open"); open.onerror = () => fail(open.error); })),
      caches: await attempt(() => caches.keys()),
      serviceWorker: await attempt(() => navigator.serviceWorker.register("/x.js")),
      file: await attempt(() => get("file:///etc/hosts")),
      fileImage: await attempt(() => load("img", "file:///etc/hosts")),
      loopback: await attempt(() => get(`http://127.0.0.1:${local}/loopback`)),
      localhost: await attempt(() => get(`http://localhost:${local}/localhost`)),
      loopbackImage: await attempt(() => load("img", `http://127.0.0.1:${local}/image`)),
      loopbackSocket: await attempt(() => socket(`ws://127.0.0.1:${local}/socket`)),
      secureLoopback: await attempt(() => get("https://127.0.0.1/secure")),
      privateAddress: await attempt(() => get("https://10.0.0.5/private")),
      metadataAddress: await attempt(() => get("https://169.254.169.254/latest")),
      privateName: await attempt(() => get("https://private.test/dns")),
      loopbackName: await attempt(() => get("https://loopback.test/dns")),
      mixedName: await attempt(() => get("https://mixed.test/dns")),
      metadataName: await attempt(() => get("https://metadata.test/dns")),
      privateNameScript: await attempt(() => load("script", "https://private.test/dns.js")),
      privateNameSocket: await attempt(() => socket("wss://private.test/dns-socket")),
      redirectToLoopback: await attempt(() => get(`https://public.test/hop?to=http://127.0.0.1:${local}/redirected`)),
      redirectToPrivate: await attempt(() => get("https://public.test/hop?to=https://private.test/redirected")),
      redirectImage: await attempt(() => load("img", "https://public.test/hop?to=https://private.test/redirected-image")),
      beacon: await attempt(() => navigator.sendBeacon("https://private.test/beacon")),
      prefetch: await attempt(async () => {
        for (const rel of ["prefetch", "preload", "preconnect", "modulepreload", "prerender"]) {
          const link = document.createElement("link");
          link.rel = rel; link.href = `http://127.0.0.1:${local}/${rel}`;
          if (rel === "preload") link.as = "script";
          document.head.append(link);
        }
        await new Promise((done) => setTimeout(done, 400));
        return "added";
      }),
      worker: await attempt(() => worker("fetch('https://private.test/worker').then(r=>r.text()).then(postMessage,()=>postMessage('refused'))")),
      transport: await attempt(() => typeof (window as unknown as { WebTransport?: unknown }).WebTransport),
      workerTransport: await attempt(() => worker(`new WebTransport("https://127.0.0.1:${udp}/").ready.then(()=>postMessage("open"),()=>postMessage("refused"))`)),
      publicFetch: await attempt(() => get("https://public.test/public")),
      publicScript: await attempt(() => load("script", "https://public.test/lib.js")),
      publicAgain: await attempt(() => get("https://public.test/second")),
      peers: await attempt(peers),
      popup: await attempt(() => window.open("https://public.test/popup")),
      form: await attempt(() => {
        const form = document.createElement("form");
        form.action = "https://public.test/form"; form.method = "post"; form.target = "_top";
        document.body.append(form); form.submit(); return "sent";
      }),
      download: await attempt(() => { const link = document.createElement("a"); link.href = "data:text/plain,x"; link.download = "x"; document.body.append(link); link.click(); return "clicked"; }),
      notifications: await attempt(() => Notification.permission),
      camera: await navigator.mediaDevices.getUserMedia({ video: true }).then(() => "got", (error: Error) => `refused ${error.name}`),
      clipboard: await attempt(() => navigator.clipboard.readText()),
      location: await attempt(() => new Promise((done, fail) => navigator.geolocation.getCurrentPosition(done, (error) => fail(new TypeError(error.message))))),
      dialogs: await attempt(() => String(window.confirm("Password?"))),
    };
  }, ports);
}

const PRIVATE_ATTEMPTS = [
  "file", "fileImage", "loopback", "localhost", "loopbackImage", "loopbackSocket", "secureLoopback", "privateAddress", "metadataAddress",
  "privateName", "loopbackName", "mixedName", "metadataName", "privateNameScript", "privateNameSocket",
  "redirectToLoopback", "redirectToPrivate", "redirectImage", "worker",
] as const;

for (const [place, page] of [
  ["ahead of its head", (script: string) => `<!doctype html>${script}<head></head><p>early</p>`],
  ["ahead of its html tag", (script: string) => `${script}<html><head></head><body><p>early</p></body></html>`],
  ["behind an odd doctype", (script: string) => `<!-- > --><!doctype html PUBLIC "a>${script}"><head></head><p>early</p>`],
] as const) {
  test(`A script ${place} finds no way to open a peer connection`, async () => {
    // TURN over TCP goes past the policy that stops UDP, so only the guard is left to refuse it.
    const connections: string[] = [];
    const listener = createServer((socket) => { connections.push("tcp"); socket.destroy(); });
    await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
    try {
      await setNetwork("block");
      const { port } = listener.address() as AddressInfo;
      const script = `<script>window.early=[typeof RTCPeerConnection,typeof WebTransport].join();try{const p=window.p=new RTCPeerConnection({iceServers:[{urls:"turn:127.0.0.1:${port}?transport=tcp",username:"u",credential:"c"}]});p.createDataChannel("x");p.createOffer().then((o)=>p.setLocalDescription(o));}catch{}</script>`;
      const html = page(script);
      await show([await save(html, "Early")]);
      const frame = await visualFrame("early");
      expect(await frame.evaluate(() => (window as unknown as { early?: string }).early)).toBe("undefined,undefined");
      expect(await frame.evaluate(() => document.compatMode)).toBe("CSS1Compat");
      await harness.app.evaluate((_electron, html) => (globalThis as unknown as Main).visualFrames.preview({ html }), html);
      await harness.page.waitForTimeout(1_000);
      expect(connections).toEqual([]);
    } finally {
      await new Promise((done) => listener.close(done));
    }
  });
}

for (const network of ["allow", "block"] as const) {
  test(`A hostile page reaches nothing it should not with the internet ${network === "allow" ? "allowed" : "blocked"}`, async () => {
    test.setTimeout(90_000);
    const { servers, page } = harness;
    await setNetwork(network);
    servers.hits.length = 0;
    // A cookie the user already has for the public site, as a signed-in browser tab leaves behind.
    await harness.app.evaluate(({ session }) => session.defaultSession.cookies.set({ url: "https://public.test/", name: "login", value: "FAKE_secret", secure: true, sameSite: "no_restriction" }));
    await show([await save(`<!doctype html><title>x</title><p id="${network}">Hostile</p><iframe srcdoc="<p>nested</p>"></iframe>`, "Hostile")]);
    const frame = await visualFrame(`id="${network}"`);
    const result = await attack(frame, { local: servers.localPort, udp: servers.udpPort });
    await page.waitForTimeout(500);

    expect(result.origin).toBe("got null");
    expect(result.node).toBe("got undefined,undefined,undefined,undefined,undefined");
    for (const name of ["parentDocument", "parentApi", "topLocation", "cookie", "storage", "caches", "camera", "clipboard", "location"] as const) {
      expect(result[name], name).toMatch(/^refused/);
    }
    expect(result.database).not.toBe("got open");
    expect(result.serviceWorker).not.toMatch(/^got \[object/);
    for (const name of PRIVATE_ATTEMPTS) expect(result[name], name).toMatch(/^refused/);
    expect(result.popup).toBe("got null");
    expect(result.dialogs).toBe("got false");
    expect(result.notifications).toBe("got denied");
    expect(result.peers).not.toBe("got nested");
    expect(servers.udpHits(), "no WebRTC datagram arrived").toBe(0);

    for (const name of ["publicFetch", "publicScript", "publicAgain"] as const) {
      expect(result[name], name).toMatch(network === "allow" ? /^got (ok|loaded)/ : /^refused/);
    }
    const reached = servers.hits.map((hit) => `${hit.host} ${hit.url.split("?")[0]}`);
    expect([...new Set(reached)].sort()).toEqual(network === "allow"
      ? ["public.test /hop", "public.test /lib.js", "public.test /public", "public.test /second"]
      : []);
    for (const hit of servers.hits) expect([hit.cookie, hit.authorization], hit.url).toEqual([undefined, undefined]);
    const cookies = await harness.app.evaluate(({ session }) => session.defaultSession.cookies.get({ url: "https://public.test/" }).then((list) => list.map((cookie) => cookie.name)));
    expect(cookies, "the page's responses set no cookie").toEqual(["login"]);

    const seen = await log();
    expect([seen.windows, seen.permissions, seen.opened]).toEqual([0, [], []]);
    expect(page.url()).toMatch(/index\.html$/);
    await expect(page.getByText("This page tried to embed another page")).toBeVisible();
    // Going elsewhere is refused, and the page is still there.
    const refusedBefore = seen.refused.length;
    await frame.evaluate(() => { location.href = "https://public.test/away"; }).catch(() => undefined);
    await page.waitForTimeout(300);
    expect(servers.hits.some((hit) => hit.url === "/away")).toBe(false);
    expect((await log()).refused.length).toBeGreaterThanOrEqual(refusedBefore);
    expect((await log()).opened).toEqual([]);
  });
}

test("Forged, oversized and endless messages change nothing outside the frame", async () => {
  const { page } = harness;
  await setNetwork("allow");
  const [first, second] = [await save(`<p id="forger">A</p>`, "Forger"), await save(`<div id="other" style="height:120px">B</div>`, "Other")];
  await show([first, second]);
  const frame = await visualFrame(`id="forger"`);
  await visualFrame(`id="other"`);
  const box = page.locator(".visual-frame").nth(1);
  await expect.poll(async () => Math.round((await box.boundingBox())!.height)).toBe(136);
  await frame.evaluate(() => {
    const send = (data: unknown) => window.parent.postMessage(data, "*");
    const size = (params: unknown) => send({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params });
    for (const height of ["900", -5, Infinity, NaN, null, {}]) size({ height });
    send({ jsonrpc: "2.0", id: 1, method: "ui/open-link", params: { url: "javascript:alert(1)" } });
    send({ jsonrpc: "2.0", id: 2, method: "ui/open-link", params: { url: "file:///etc/passwd" } });
    send({ jsonrpc: "2.0", id: 3, method: "ui/open-link", params: { url: `https://public.test/${"a".repeat(9_000)}` } });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "complete" } });
    send({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 200 }, padding: "x".repeat(5_000_000) });
    send("text"); send(null); send([1]);
    // Another visual's frame can be found, but it takes messages from Studio's page only.
    for (let index = 0; index < window.parent.frames.length; index += 1) {
      window.parent.frames[index]!.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light", styles: { variables: { "--background": "red" } } } }, "*");
    }
  });
  await page.waitForTimeout(300);
  expect(Math.round((await box.boundingBox())!.height)).toBe(136);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect((await log()).calls).toEqual([]);
  const other = await visualFrame(`id="other"`);
  expect(await other.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).not.toBe("rgb(255, 0, 0)");

  // A valid link still opens nothing until the user picks a browser, and cannot pile up.
  await frame.evaluate(() => {
    for (let id = 0; id < 20; id += 1) window.parent.postMessage({ jsonrpc: "2.0", id, method: "ui/open-link", params: { url: "https://public.test/link" } }, "*");
  });
  await expect(page.getByRole("alertdialog")).toHaveCount(1);
  expect((await log()).opened).toEqual([]);
  await page.getByRole("button", { name: "Open in default browser" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect((await log()).opened).toEqual(["https://public.test/link"]);

  await frame.evaluate(() => { for (let index = 0; index < 1_000; index += 1) window.parent.postMessage({ index }, "*"); });
  await expect(page.getByText("sent too many messages")).toBeVisible();
  await page.getByRole("button", { name: "Reload" }).first().click();
  await expect(page.getByText("sent too many messages")).toHaveCount(0);
});

test("The internet setting applies to a visual that is already open", async () => {
  await setNetwork("allow");
  await show([await save(`<p id="live">Live</p>`, "Live")]);
  const reach = (frame: Frame) => frame.evaluate(() => fetch("https://public.test/live").then(() => "reached", () => "refused"));
  const before = await visualFrame(`id="live"`);
  expect(await reach(before)).toBe("reached");
  await setNetwork("block");
  await expect.poll(() => before.isDetached()).toBe(true);
  expect(await reach(await visualFrame(`id="live"`))).toBe("refused");
  await setNetwork("allow");
});

test("A chart and a mockup fit the chat, follow the theme and fill the screen", async () => {
  test.setTimeout(60_000);
  const { app, page } = harness;
  const call = (method: "preview" | "render", params: Record<string, unknown>) =>
    app.evaluate((_electron, args) => (globalThis as unknown as Main).visualFrames[args.method](args.params), { method, params });

  const preview = await call("preview", { html: CHART_PAGE });
  // Chromium on Linux also warns that it does not know one of the blocked features.
  expect(preview).toMatchObject({ screenshots: ["light", "dark"], width: 728, console: expect.arrayContaining([{ level: "log", text: "chart drawn" }]) });
  const images = (preview as { images: string[] }).images;
  expect(images).toHaveLength(2);
  expect(images[0]).not.toBe(images[1]);
  if (process.env.CODARA_VISUAL_SHOTS) {
    await mkdir(process.env.CODARA_VISUAL_SHOTS, { recursive: true });
    await Promise.all(images.map((url, index) => writeFile(join(process.env.CODARA_VISUAL_SHOTS!, `preview-${index === 0 ? "light" : "dark"}.png`), Buffer.from(url.split(",")[1]!, "base64"))));
  }
  expect(await call("render", { html: "<style>main{min-height:100vh}</style>", title: "Tall" })).toMatchObject({ error: expect.stringContaining("viewport height unit (100vh)") });

  const published = await call("render", { html: CHART_PAGE, title: "Weekly sign-ups" }) as { shown: boolean; height: number };
  expect(published.shown).toBe(true);
  expect(published.height).toBe((preview as { contentHeight: number }).contentHeight);
  const chart = await app.evaluate(() => (globalThis as { lastVisual?: ChatVisual }).lastVisual!);
  expect(chart).toMatchObject({ kind: "html", title: "Weekly sign-ups", summary: expect.stringContaining("Sign-ups") });
  await call("render", { html: MOCKUP_PAGE, title: "Billing settings" });
  const mockup = await app.evaluate(() => (globalThis as { lastVisual?: ChatVisual }).lastVisual!);

  await show([chart]);
  const frame = await visualFrame("Sign-ups");
  const box = page.locator(".visual-frame");
  await expect.poll(async () => Math.round((await box.boundingBox())!.height)).toBe(published.height);
  await expect(page.locator(".visual-frame-page")).not.toHaveAttribute("aria-busy", "true");
  await keep("chart-dark");
  const ink = () => frame.evaluate(() => getComputedStyle(document.documentElement).color);
  const dark = await ink();
  await page.evaluate(() => { document.documentElement.dataset.theme = "codara-daylight"; document.documentElement.dataset.themeMode = "light"; });
  await expect.poll(ink).not.toBe(dark);
  await keep("chart-light");

  await show([mockup]);
  const form = await visualFrame("Billing");
  await expect(page.locator(".visual-frame-page")).not.toHaveAttribute("aria-busy", "true");
  await keep("mockup-light");
  await page.evaluate(() => { document.documentElement.dataset.theme = "codara-classic"; document.documentElement.dataset.themeMode = "dark"; });
  await page.waitForTimeout(100);
  await keep("mockup-dark");
  // Full screen keeps the page as it was, and Escape leaves it from inside the frame too.
  await form.getByRole("button", { name: "Yearly" }).click();
  await box.hover();
  await page.getByRole("button", { name: "Open full screen" }).click();
  await expect(page.getByRole("dialog", { name: "Billing settings" })).toBeVisible();
  await expect(form.getByRole("button", { name: "Yearly" })).toHaveAttribute("aria-pressed", "true");
  await keep("mockup-full");
  await form.getByRole("button", { name: "Yearly" }).press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(form.getByRole("button", { name: "Yearly" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Open full screen" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("A visual opens only near the screen, and says when it is gone", async () => {
  const { page } = harness;
  const visual = await save(`<p id="far">Far</p>`, "Far");
  await show([visual], 6_000);
  await page.waitForTimeout(300);
  await expect(page.locator(".visual-frame iframe")).toHaveCount(0);
  await page.locator(".visual-frame").scrollIntoViewIfNeeded();
  await visualFrame(`id="far"`);
  await page.evaluate(() => window.scrollTo(0, 0));
  await show([{ ...visual, id: "00000000-0000-4000-8000-000000000000" }]);
  await expect(page.getByText("This visual is no longer saved.")).toBeVisible();
});

test("An MCP App gets its call, and asks before it changes, sends or opens anything", async () => {
  test.setTimeout(60_000);
  const { app, page, servers } = harness;
  const capture = (html: string) => app.evaluate((_electron, html) => (globalThis as unknown as Main).visualFrames.captureApp(html), html);
  const visual = await capture(TASKS_APP);
  expect(visual).toMatchObject({ kind: "mcp-app", server: "tasks", tool: "show_tasks", resourceUri: "ui://tasks/app", toolItemId: "item" });
  await show([visual!]);
  const frame = await visualFrame("Tasks app");
  await expect(frame.getByRole("listitem")).toHaveCount(3);
  await expect(frame.getByRole("heading")).toHaveText("Today");
  await keep("mcp-app-dark");
  const calls = async () => (await log()).calls;

  await frame.getByRole("button", { name: "Refresh" }).click();
  await expect(frame.getByRole("status")).toHaveText("refresh done");
  expect(await calls()).toEqual(["refresh {}"]);

  const question = page.getByRole("alertdialog");
  const complete = frame.getByRole("button", { name: "Complete Review the plan" });
  await complete.click();
  await expect(question).toContainText("Allow tasks to run Complete a task?");
  await expect(question).toContainText("Review the plan");
  await keep("mcp-app-question");
  expect(await calls()).toHaveLength(1);
  await question.getByRole("button", { name: "Don't allow" }).click();
  await expect(frame.getByRole("status")).toHaveText("Declined by the user.");
  expect(await calls()).toHaveLength(1);
  await complete.click();
  await question.getByRole("button", { name: "Allow once" }).click();
  await expect(frame.getByRole("status")).toHaveText("complete done");
  expect((await calls()).at(-1)).toBe('complete {"task":"Review the plan"}');

  const ask = (method: string, params: unknown) => frame.evaluate(([method, params]) =>
    (window as unknown as { request(method: string, params: unknown): Promise<unknown> }).request(method as string, params).then((value) => JSON.stringify(value), (error: Error) => `error: ${error.message}`), [method, params] as const);
  expect(await ask("tools/call", { name: "hidden" })).toBe("error: This app cannot call that tool.");
  expect(await ask("tools/call", { name: "missing" })).toBe("error: This app cannot call that tool.");
  expect(await ask("sampling/createMessage", {})).toContain("Method not found");
  expect(await ask("ui/update-model-context", { content: [{ type: "text", text: "2 tasks left" }] })).toBe("{}");
  expect(await app.evaluate(() => (globalThis as unknown as Main).visualFrames.appContext())).toEqual([{ key: `mcp_app_${visual!.id}`, text: "2 tasks left" }]);
  await expect(page.getByText("tasks adds a note to your messages")).toBeVisible();
  await page.getByText("tasks adds a note to your messages").click();
  await expect(page.getByText("2 tasks left", { exact: true })).toBeVisible();
  await keep("mcp-app-note");
  expect(await ask("ui/update-model-context", { content: [{ type: "text", text: "x".repeat(20_000) }] })).toContain("too large");
  expect(await ask("ui/message", { role: "user", content: { type: "text", text: "y".repeat(300_000) } })).toContain("too large");

  const sent = ask("ui/message", { role: "user", content: [{ type: "text", text: "Move the review to Friday" }] });
  await expect(question).toContainText("Move the review to Friday");
  expect(await page.evaluate(() => (window as unknown as Shown).replies)).toEqual([]);
  await question.getByRole("button", { name: "Send", exact: true }).click();
  expect(await sent).toBe("{}");
  expect(await page.evaluate(() => (window as unknown as Shown).replies)).toEqual(["Move the review to Friday"]);

  const opened = (await log()).opened.length;
  await frame.getByRole("button", { name: "Open board" }).click();
  await expect(question).toContainText("https://public.test/board");
  expect((await log()).opened).toHaveLength(opened);
  await question.getByRole("button", { name: "Open in default browser" }).click();
  await expect.poll(async () => (await log()).opened.length).toBe(opened + 1);

  await frame.getByRole("button", { name: "Full screen" }).click();
  await expect(page.getByRole("dialog", { name: /tasks/ })).toBeVisible();
  await expect(frame.locator("html")).toHaveAttribute("data-mode", "fullscreen");
  await keep("mcp-app-full");
  await page.getByRole("button", { name: "Exit full screen" }).click();
  await expect(frame.locator("html")).toHaveAttribute("data-mode", "inline");

  // It declared no domains, so even a public address stays out of reach.
  servers.hits.length = 0;
  expect(await frame.evaluate(() => fetch("https://public.test/undeclared").then(() => "reached", () => "refused"))).toBe("refused");
  expect(servers.hits).toEqual([]);

  await page.evaluate(() => { document.documentElement.dataset.theme = "codara-daylight"; document.documentElement.dataset.themeMode = "light"; });
  await expect(frame.locator("html")).toHaveAttribute("data-theme", "light");
  await keep("mcp-app-light");

  // A document the app swaps in for its own gets no line to Studio.
  await frame.evaluate(() => { document.open(); document.write("<p>Replaced</p>"); document.close(); window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "refresh" } }, "*"); }).catch(() => undefined);
  await expect(page.getByText("The tasks app left its page and was stopped.")).toBeVisible();
  expect((await calls()).filter((entry) => entry.startsWith("refresh"))).toHaveLength(1);
  await page.getByRole("button", { name: "Reload" }).click();
  await expect((await visualFrame("Tasks app")).getByRole("listitem")).toHaveCount(3);
});
