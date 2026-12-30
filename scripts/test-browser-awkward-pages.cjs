// test-runner: heavy (launches Chromium through Playwright, and Firefox when there is one)
"use strict";
// The browser tools on the awkward pages of the web, in the user's own
// browser: the real extension in a headless Chromium (and Firefox 153 or
// later when CODARA_E2E_FIREFOX or PATH has one), paired with Codara's link
// server, driven by the calls the agent socket makes
// (scripts/fixtures/user-browser-rig.cjs, awkward-pages.cjs). Each page keeps
// its own record of what happened. --bench prints times and sizes instead.
//
//   node scripts/test-browser-awkward-pages.cjs [--bench] [chrome|firefox] [case]

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startAwkwardSite } = require("./fixtures/awkward-pages.cjs");
const { startRig, until } = require("./fixtures/user-browser-rig.cjs");

const [only, which] = process.argv.slice(2).filter((arg) => arg !== "--bench");
const bench = process.argv.includes("--bench");

// Each case gets `t`: the tools on one tab, the page's own log, and the snapshot's lines.
const CASES = {
  async "same-site frames, nested"(t) {
    await t.go("/frames");
    await until(async () => /Pay now/.test(await t.read()), "the inner frame");
    await t.click(await t.ref(/button .*"Pay now"/));
    await t.type(await t.ref(/textbox .*"City"/), "Oslo");
    await t.type(await t.ref(/combobox .*"?s"?/), "l");
    await t.type(await t.ref(/"Note"/), "hi");
    assert.deepEqual(await t.log(), ["inner clicked", "city Oslo", "size l", "note hi"]);
    const found = await t.tool("find", { query: "pay now button" });
    assert.equal(found.candidates[0]?.name, "Pay now");
  },
  async "a frame of another site"(t) {
    await t.go("/frames");
    // The other site's frame gets its place a moment after the page has loaded.
    const [, x, y, width, height] = await until(async () => /"Payment".* at (-?\d+),(-?\d+) (\d+)x(\d+)/.exec(await t.read()), "the frame's box");
    assert.ok(width > 0 && height > 0);
    if (t.kind === "firefox") return;
    await t.tool("scroll", { x: 5, y: 5, deltaY: 400 });
    const nowY = await until(async () => { const at = /"Payment".* at -?\d+,(-?\d+) /.exec(await t.read())?.[1]; return at !== y && at; }, "the box to follow the scroll");
    await t.tool("mouse", { x: Number(x) + 60, y: Number(nowY) + 20 });
    for (const key of "42") await t.tool("key", { key });
    await until(() => t.site.notes.includes("card 42"), "typing in the other site's frame");
  },
  async "open shadow roots"(t) {
    await t.go("/shadow");
    assert.match(await t.read(), /"Slotted text"/);
    await t.type(await t.ref(/textbox .*"Coupon"/), "SAVE");
    await t.click(await t.ref(/button .*"Buy it"/));
    await t.click("#buy");
    const log = await t.log();
    assert.ok(log.includes("input SAVE"), log.join());
    assert.equal(log.filter((entry) => entry === "click buy").length, 2);
    assert.equal(log.filter((entry) => entry === "down buy").length, 2, "the page's own listeners outside the component hear the press");
    assert.equal((await t.tool("find", { query: "buy button" })).candidates[0]?.name, "Buy it");
    await t.tool("wait_for", { selector: "#coupon", timeoutMs: 5_000 }).then((result) => assert.equal(result.ok, true, JSON.stringify(result)));
  },
  async "a closed shadow root"(t) {
    await t.go("/shadow");
    const [, x, y] = /my-vault.* at (\d+),(\d+) /.exec(await t.read()) ?? assert.fail(await t.read());
    await t.tool("mouse", { x: Number(x) + 20, y: Number(y) + 20 });
    if (t.kind === "chrome") await until(async () => (await t.log()).includes("vault"), "the press in the closed component");
  },
  async "controls drawn on a canvas"(t) {
    await t.go("/canvas");
    const [, x, y] = /canvas .*#board.* at (\d+),(\d+) 30\dx15\d/.exec(await t.read()) ?? assert.fail(await t.read());
    await t.tool("mouse", { x: Number(x) + 230, y: Number(y) + 115 });
    await until(async () => (await t.log()).length, "the press on the canvas");
    assert.deepEqual(await t.log(), ["drawn button"]);
  },
  async "page dialogs"(t) {
    if (t.kind === "firefox") return;
    await t.go("/dialogs");
    let answered = 0;
    const answer = async (selector, reply) => {
      const opened = await t.tool("click", { selector });
      assert.ok(opened.dialogs?.length, JSON.stringify(opened));
      await t.tool("dialog", reply);
      answered += 1;
      await until(async () => (await t.log()).length >= answered, "the page after its dialog");
    };
    await answer("#a", { accept: true });
    await answer("#c", { accept: true });
    await answer("#p", { accept: true, promptText: "Ada" });
    assert.deepEqual(await t.log(), ["alert closed", "confirm true", "prompt Ada"]);
    await t.click("#l", { trusted: true });
    const leaving = await t.tool("navigate", { url: t.site.url("/small") });
    assert.ok(leaving.dialogs?.length, JSON.stringify(leaving));
    await t.tool("dialog", { accept: true });
    await until(async () => (await t.tool("url")).title === "Small", "the page after the leave dialog");
  },
  async "a virtualized list"(t) {
    await t.go("/virtual");
    for (let turn = 0; turn < 4; turn += 1) await t.tool("scroll", { selector: "#list", deltaY: 500 });
    await until(async () => /"Row 100"/.test(await t.read()), "row 100");
    await t.click(await t.ref(/"Row 100"/));
    assert.deepEqual(await t.log(), ["Row 100"]);
  },
  async "a strict content policy with Trusted Types"(t) {
    await t.go("/strict");
    await t.type(await t.ref(/textbox .*"Name"/), "Ada");
    await t.click(await t.ref(/button .*"Send"/));
    assert.deepEqual(await t.log(), ["sent Ada"]);
  },
  async "a hidden file input"(t) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-awkward-")), "note.txt");
    fs.writeFileSync(file, "contents");
    try {
      await t.go("/files");
      await t.tool("upload", { selector: "#file", paths: [file] });
      await until(async () => (await t.log()).includes("note.txt contents"), "the uploaded file");
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true });
    }
  },
  async "an editor with its own model"(t) {
    await t.go("/editor");
    const editor = await t.ref(/textbox .*"Message"/);
    await t.type(editor, " world");
    assert.equal((await t.log()).at(-1), "editor Hello world", "text goes after what is there");
    await t.type(editor, "Bye", { clearFirst: true });
    assert.equal((await t.log()).at(-1), "editor Bye");
  },
  async "native and custom pickers"(t) {
    await t.go("/pickers");
    const outline = await t.read();
    assert.ok(outline.length < 3_000, `a long select stays short in the outline (${outline.length})`);
    await t.type("#country", "Country number 200");
    await t.type("#day", "2027-02-03");
    await assert.rejects(t.type("#day", "3 February"), /YYYY-MM-DD/);
    await t.click(await t.ref(/combobox .*"Fruit"/));
    await t.click(await t.ref(/option .*"Pear"/));
    await t.click("#terms");
    await t.click(await t.ref(/control .*"Plain choice"/));
    assert.deepEqual((await t.log()).filter((entry) => entry !== "day "), ["country c200", "day 2027-02-03", "fruit Pear", "terms true", "plain"]);
  },
  async "menus that open on hover"(t) {
    await t.go("/hover");
    await t.tool("hover", { selector: "#tip" });
    assert.match(await t.read(), /Tip shown/);
    if (t.kind === "firefox") return;
    await t.tool("hover", { selector: "#products" });
    await t.click(await t.ref(/link .*"Tables"/), { trusted: true });
    assert.deepEqual(await t.log(), ["tables"]);
  },
  async "drag and drop"(t) {
    await t.go("/drag");
    await t.tool("drag", { from: { selector: "#card" }, to: { selector: "#done" } });
    await until(async () => (await t.log()).includes("dropped card"), "the dropped card");
    if (t.kind === "firefox") return;
    await t.tool("drag", { from: { selector: "#knob" }, to: { x: 500, y: 35 } });
    assert.equal((await t.log()).at(-1), "knob 485px");
  },
  async "links and scripts that open a tab"(t) {
    if (t.kind === "firefox") return;
    // From a tab the user shared, the new tab stays the user's: the agent hears of it.
    await t.go("/popup");
    await t.ask({ type: "setReach", reach: "tabs" });
    await t.ask({ type: "shareTab", tabId: Number(t.tab.split(":")[1]), on: true });
    try {
      const shared = await t.tool("click", { selector: "#open" });
      assert.equal(shared.openedTab?.tabId, undefined);
      assert.match(shared.openedTab?.note ?? "", /not shared/, JSON.stringify(shared));
      let closed;
      // From a tab an agent opened, it is the agent's too, in the same group.
      const own = await t.tool("chrome", { action: "open", url: t.site.url("/popup") });
      for (const selector of ["#open", "#blank"]) {
        const clicked = await t.tool("click", { tabId: own.tabId, selector });
        assert.match(clicked.openedTab?.tabId ?? "", /^chrome:\d+$/, JSON.stringify(clicked));
        assert.match((await t.tool("snapshot", { tabId: clicked.openedTab.tabId })).snapshot, /Opened page/);
        closed = clicked.openedTab.tabId;
        await t.tool("close", { tabId: closed });
      }
      // A tab the user opens from there is the user's.
      const ids = async () => (await t.tabs()).map((tab) => tab.id).sort();
      const before = await until(async () => { const now = await ids(); return !now.includes(closed) && now; }, "the closed tab to leave the list");
      await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.site.url("/small"))}, openerTabId: ${own.tabId.split(":")[1]} }).then(() => 1)`);
      await t.settle(600);
      assert.deepEqual(await ids(), before);
      await t.tool("close", { tabId: own.tabId });
    } finally {
      await t.ask({ type: "setReach", reach: "all" });
    }
  },
  async "a single page app's own navigation"(t) {
    await t.go("/spa");
    const clicked = await t.tool("click", { selector: "#next" });
    assert.match(clicked.change, /spa\/two/);
    assert.match(await t.read(), /"View two"/);
  },
  async "sticky bars and a cookie banner"(t) {
    await t.go("/covered");
    const refused = await t.tool("click", { selector: "#under" }).then(() => assert.fail("clicked through the banner"), (error) => error.message);
    assert.match(refused, /covered by .*consent.*We use cookies/, refused);
    const accept = /"Accept all" \((@[^)]+)\)/.exec(refused);
    assert.ok(accept, `the error offers the banner's button: ${refused}`);
    await t.click(accept[1]);
    await t.click("#under");
    assert.deepEqual(await t.log(), ["accepted", "under"]);
    await t.go("/badge");
    await t.click("#wide");
    assert.deepEqual(await t.log(), ["wide"], "a control covered only in the middle is clicked beside it");
  },
  async "a very large page"(t) {
    await t.go("/big");
    const started = Date.now();
    const snapshot = await t.tool("snapshot");
    assert.ok(snapshot.truncated);
    assert.match(snapshot.hint ?? "", /codara_preview_find|selector/, "a cut outline says how to read on");
    await t.click(await t.tool("find", { query: "last button" }).then((found) => found.candidates[0]?.ref ?? assert.fail("find stops before the end of the page")));
    assert.deepEqual(await t.log(), ["last"]);
    assert.ok(Date.now() - started < 15_000);
  },
  async "a page that never stops loading"(t) {
    const started = Date.now();
    if (t.kind === "chrome") {
      const opened = await t.tool("chrome", { action: "open", url: t.site.url("/busy") });
      assert.ok(Date.now() - started < 6_000, `open waited ${Date.now() - started} ms`);
      await t.tool("click", { tabId: opened.tabId, selector: "button" });
      await t.tool("close", { tabId: opened.tabId });
    }
    await t.go("/busy");
    await t.click("button");
    assert.deepEqual(await t.log(), ["busy"]);
  },
  async "a page redrawn between reading and clicking"(t) {
    await t.go("/rerender");
    const outline = await t.read();
    const [subscribe, email] = [await t.ref(/"Subscribe"/), await t.ref(/"Email"/)];
    const removes = outline.split("\n").filter((line) => /"Remove"/.test(line)).map((line) => /@\S+/.exec(line)[0]);
    await t.page("draw(), 1");
    await t.click(subscribe);
    await t.type(email, "a@b.c");
    // Two same-named buttons, then one: never the other person's.
    await t.page("window.gone = true, draw(), 1");
    await assert.rejects(t.click(removes[1]), /snapshot/i);
    assert.deepEqual(await t.log(), ["subscribed"]);
  },
  async "right-to-left text"(t) {
    await t.go("/rtl");
    await t.type(await t.ref(/textbox .*"الاسم"/), "سارة");
    await t.click((await t.tool("find", { query: "إرسال الطلب" })).candidates[0].ref);
    assert.deepEqual(await t.log(), ["rtl سارة"]);
  },
  async "a control that wants a real press"(t) {
    if (t.kind === "firefox") return;
    await t.go("/trusted");
    const clicked = await t.tool("click", { selector: "#real" });
    assert.match(clicked.change, /trusted:\s*true/, clicked.change);
    await t.click("#real", { trusted: true });
    assert.deepEqual(await t.log(), ["real press"]);
  },
  async "a listed tab that moves to a page agents may not use"(t) {
    if (t.kind === "firefox") return;
    // An address of its own: the list can still show the last case's for a moment.
    const url = t.site.url("/rtl?listed");
    const id = await t.open(url);
    await t.context.pages().find((page) => page.url() === url).goto("chrome://version");
    await until(async () => !(await t.tabs()).some((tab) => tab.id === id), "the tab to leave the list");
  },
};

function tab(rig, site, id) {
  const tool = (name, params = {}) => rig.tool(name, { tabId: id, ...params });
  const checked = async (call) => {
    const result = await call;
    if (result?.ok === false) throw new Error(result.error);
    return result;
  };
  const t = {
    ...rig,
    site,
    tab: id,
    tool,
    async go(pathname) {
      await tool("dialog", { accept: true }).catch(() => {});
      const load = () => checked(tool("navigate", { url: site.url(pathname), reload: true }));
      // A crowded machine can miss the browser's own limit once; what is tested is the page.
      await load().catch((error) => /did not start showing the page/.test(error.message) ? load() : Promise.reject(error));
    },
    // codara_preview_click with trusted: true is the mouse tool (server.js).
    click: (selector, { trusted } = {}) => checked(tool(trusted ? "mouse" : "click", { selector })),
    type: (selector, text, more = {}) => checked(tool("type", { selector, text, ...more })),
    read: async () => (await tool("snapshot")).snapshot,
    async ref(pattern) {
      const outline = await t.read();
      const line = outline.split("\n").find((entry) => pattern.test(entry) && /@\S+/.test(entry));
      return line ? /@\S+/.exec(line)[0] : assert.fail(`nothing like ${pattern} in:\n${outline.slice(0, 1500)}`);
    },
    page: async (code) => (await tool("evaluate", { code })).value,
    log: () => t.page("window.log"),
    settle: (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  return t;
}

/** Median time and answer size per tool on a small and a very large page, and what the extension costs with no agent at work. */
async function measure(rig, t) {
  const rows = [];
  for (const [label, pathname, last] of [["small", "/small", "#in"], ["large", "/big", "#last"]]) {
    rig.calls.length = 0;
    for (let turn = 0; turn < 5; turn += 1) {
      await t.go(pathname);
      await t.tool("snapshot");
      await t.tool("find", { query: "sign in or last button" });
      await t.tool("click", { selector: last });
      if (label === "small") await t.tool("type", { selector: "#email", text: "ada@example.com", clearFirst: true });
      await t.tool("screenshot");
    }
    for (const name of new Set(rig.calls.map((call) => call.name))) {
      const calls = rig.calls.filter((call) => call.name === name);
      const median = (key) => calls.map((call) => call[key]).sort((a, b) => a - b)[Math.floor(calls.length / 2)];
      if (name !== "dialog") rows.push({ page: label, tool: name, ms: Math.round(median("ms")), bytes: median("bytes") });
    }
  }
  console.table(rows);
  if (rig.kind !== "chrome") return;
  // 40 tabs the user keeps to themselves, one of them changing its title 4 times a second, as mail and chat do.
  await rig.ask({ type: "setReach", reach: "tabs" });
  for (let count = 0; count < 40; count += 1) await rig.context.newPage();
  const noisy = await rig.context.newPage();
  await noisy.goto(t.site.url("/small"));
  await noisy.evaluate("setInterval(() => { document.title = 'Mail ' + Date.now(); }, 250)");
  await t.settle(1_000);
  const cost = () => {
    // CPU seconds and memory of the extension's own process in this rig's browser.
    const rows = execFileSync("ps", ["-axo", "pid=,ppid=,time=,rss=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").map((row) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(row)).filter(Boolean);
    const browser = rows.find((row) => row[5].includes(rig.root) && !row[5].includes("--type="));
    const own = rows.find((row) => row[2] === browser?.[1] && row[5].includes("--extension-process"));
    return own ? { cpu: own[3].split(":").reduce((sum, part) => sum * 60 + Number(part), 0), mb: Math.round(own[4] / 1024) } : { cpu: NaN, mb: NaN };
  };
  await rig.extension(`(() => { globalThis.apiCalls = 0; const count = (object, name) => { const real = object[name].bind(object); object[name] = (...args) => (globalThis.apiCalls++, real(...args)); };
    count(chrome.action, "setBadgeText"); count(chrome.action, "setTitle"); count(chrome.action, "setBadgeBackgroundColor"); count(chrome.tabs, "query"); count(codara.link, "send"); })()`);
  const before = cost();
  await t.settle(20_000);
  const after = cost();
  console.log(`idle, 20 s, 41 unshared tabs, one changing its title: ${await rig.extension("apiCalls")} browser calls and messages, ${(after.cpu - before.cpu).toFixed(2)} s CPU, ${after.mb} MB`);
}

async function runBrowser(kind) {
  const rig = await startRig(kind);
  if (!rig) {
    console.log(`SKIP ${kind}: ${kind === "firefox" ? "no Firefox 153 or later" : "no full Chromium installed (npx playwright install chromium)"}`);
    return 0;
  }
  const site = await startAwkwardSite();
  const failed = [];
  try {
    const t = tab(rig, site, await rig.open(site.url("/small")));
    if (bench) return await measure(rig, t), 0;
    for (const [name, run] of Object.entries(CASES)) {
      if (which && !name.includes(which)) continue;
      const started = Date.now();
      try {
        await run(t);
        console.log(`ok - ${kind}: ${name} (${Date.now() - started} ms)`);
      } catch (error) {
        failed.push(name);
        console.log(`not ok - ${kind}: ${name}: ${String(error.message).split("\n").slice(0, 12).join("\n    ")}`);
      }
    }
  } finally {
    await rig.close();
    site.close();
  }
  return failed.length;
}

(async () => {
  let failures = 0;
  for (const kind of only === "chrome" || only === "firefox" ? [only] : ["chrome", "firefox"]) failures += await runBrowser(kind);
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
