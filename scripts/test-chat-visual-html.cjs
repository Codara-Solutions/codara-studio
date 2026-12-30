#!/usr/bin/env node
"use strict";
// HTML visuals in Chat, without Electron: what a page must be before it is
// shown (one source, no viewport heights, local images inlined by their bytes,
// files only from the agent's own folders), the theme and scripts put into it,
// its messages, the height follower, the policies, and which addresses count
// as public. The page rules' cases come from T3 Code's tests (MIT, (c) T3
// Tools Inc.). tests/e2e/chat-visual-frames.spec.ts covers the live frame.
//
//   node scripts/test-chat-visual-html.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TMP, load, check, finish } = require("./fixtures/chat-visuals-bundle.cjs");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

(async () => {
  const [shared, page, network, frame] = await Promise.all([
    load("src/shared/chat-html.ts"),
    load("src/main/chat-visuals/html-page.ts"),
    load("src/main/chat-visuals/html-network.ts"),
    load("src/main/chat-visuals/html-frame.ts"),
  ]);
  const dir = fs.mkdtempSync(path.join(TMP, "work-"));
  // Outside both the caller's folder and the temporary folder.
  const outside = fs.mkdtempSync(path.join(path.resolve(__dirname, ".."), "node_modules", ".visual-test-"));
  process.on("exit", () => fs.rmSync(outside, { recursive: true, force: true }));
  const at = (name, content) => {
    const file = path.join(dir, name);
    if (content !== undefined) fs.writeFileSync(file, content);
    return file;
  };
  const prepare = (input) => page.prepareVisualPage(typeof input === "string" ? { html: input } : input, dir);
  const refuses = async (input, pattern) => {
    await assert.rejects(prepare(input), (error) => {
      assert.ok(error instanceof page.VisualPageError, String(error.stack));
      assert.match(error.message, pattern);
      return true;
    }, JSON.stringify(input).slice(0, 200));
  };

  await check("a page comes from exactly one of html and path", async () => {
    await refuses({}, /exactly one/);
    await refuses({ html: "<p>x</p>", path: at("x.html") }, /exactly one/);
    await refuses({ html: "x".repeat(512_001) }, /limit is 512000/);
    const file = at("page.html", "<!doctype html><p>From a file</p>");
    assert.equal((await prepare({ path: file, html: " " })).html, "<!doctype html><p>From a file</p>");
  });

  await check("viewport heights are refused wherever CSS can hold them", async () => {
    for (const html of [
      "<style>main{min-height:100vh}</style>",
      "<style media=screen>main{height: calc(100dvh - 2rem)}",
      '<style media="(width > 400px)">main{height:100vh}</style>',
      "<div style='top:.5svh'></div>",
      "<div style=height:100vh></div>",
      "<style>main{min-height:100vmax}</style>",
      "<div style='height:calc(100dvmax - 1rem)'></div>",
      "<style>main{block-size:100vb}</style>",
      "<div style='margin-top:-50vh'></div>",
      "<style-guide style='height:100vh'><p>hi</p></style-guide>",
      "<script>box.innerHTML = \"<div style='height:100vh'></div>\";</script>",
      '<script type="text/plain" style="display:block;height:100vh">example</script>',
      `<div title=it's style="height:100vh">hi</div>`,
      '<div data-x=foo="bar style="height:100vh">hi</div>',
      "<main style='min-height:+100vh'></main>",
      "<main style='min-height:1e2vh'></main>",
      "<style>main{min-height:1e+2vh}</style>",
      '<style>p::after{content:"\\\\"}main{height:100vh}</style>',
      "<style>/* don't */main{height:100vh}/* it's */</style>",
      "<style>main{height:/* full */100vh}</style>",
      "<style>p{font:14px/3vh sans-serif}</style>",
      `<main style="height:/* full */100vh">x</main>`,
      "<style>main{background:url(https://example.com/*);height:100vh}</style>",
      "<style>.x\\'y{height:100vh;--label:'ok'}</style>",
      `<main style="--a:&quot;'&quot;;height:100vh;--b:&quot;'&quot;">x</main>`,
      `<script>document.write("<style>" + 'main{height:100vh}' + "</style>");</script>`,
    ]) await refuses(html, /viewport height unit/);
  });

  await check("the same text elsewhere is no viewport height, and no input makes the search slow", async () => {
    const started = Date.now();
    for (const html of [
      '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC"><div style="background:url(&quot;data:image/png;base64,AB1vh+2vh/3vhC&quot;)"></div>',
      '<style>.h-100vmax,.min-h-100vb,.h\\+100vh,.h\\/100vh{height:200px}</style><main class="h-100vmax">hi</main>',
      "<p>Avoid 100vh here.</p><!-- <div style=\"height:100vh\"></div> --><script>const unit = '100vh';</script>",
      "<!doctype html><html><body><style-guide><p>Avoid 100vh here.</p></style-guide></body></html>",
      "<style-guide title=\"Example style='height:100vh'\">ok</style-guide>",
      "<script>const markup = '<!-- <div style=\"height:100vh\"></div> -->';</script>",
      `<style>${"1".repeat(200_000)}vx</style>`,
      `<style>p::after{content:"\\"100vh\\""}</style><p>Unit: </p>`,
      `<${"a".repeat(500_000)}<p>`,
    ]) await prepare(html);
    assert.ok(Date.now() - started < 5_000);
  });

  await check("local images are inlined by absolute path, and text about them is left alone", async () => {
    const png = at("shot.png", PNG);
    at("a&b.png", PNG);
    const percent = at("100%25.png", PNG);
    const svg = at("logo.svg", "<svg/>");
    const uri = `data:image/png;base64,${PNG.toString("base64")}`;
    const svgUri = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    const quiet = [
      `<!-- <img src="/missing/shot.png"> -->`,
      `<p>Saved as "${png}"; delete '/missing/old.png' first.</p>`,
      `<div title="Saved as '${png}' or url(/missing/old.png)" alt="/missing/whole.png">Done</div>`,
      `<title>Shots "${png}" and '/missing/title.png'</title>`,
      `<textarea>Saved as "${png}"</textarea>`,
      `<img src="https://example.com/a.png"><img src="//cdn.example.com/b.png"><img src="./c.png"><img src="data:image/png;base64,AAAA">`,
    ];
    const { html, missing } = await prepare([
      ...quiet,
      `<img src="${path.join(dir, "sh&#111;t.png")}"><img src="${path.join(dir, "sh%6Ft.png")}"><img src="${path.join(dir, "a&amp;b.png")}">`,
      `<img src="${svg}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svg}#mark)"></div>`,
      `<style data-base=/assets/>.hero{background:url(${png})}</style>`,
      `<svg><title>Icon</svg><img alt="after" src="${png}">`,
      `<script>const marker = '<!--'; const shots = ['${png}', \`${svg}\`, '${percent}'];</script>`,
      `<img src="file://${png}">`,
    ].join(""));
    assert.deepEqual(missing, []);
    for (const text of quiet) assert.ok(html.includes(text), text);
    assert.ok(html.includes(`<img src="${uri}"><img src="${uri}"><img src="${uri}">`));
    assert.ok(html.includes(`<img src="${svgUri}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svgUri}#mark)">`));
    assert.ok(html.includes(`.hero{background:url(${uri})}`));
    assert.ok(html.includes(`<img alt="after" src="${uri}">`));
    assert.ok(html.includes(`['${uri}', \`${svgUri}\`, '${uri}']`));
    assert.ok(html.endsWith(`<img src="${uri}">`));
  });

  await check("a file that only looks like an image, or is not the agent's, is never inlined", async () => {
    const secret = "API_KEY=FAKE_abc123";
    const files = [
      at("secret.png", secret),
      at("report.svg", `<!doctype html><body><svg></svg>${secret}`),
      at("config.svg", `<!DOCTYPE config [<!ENTITY a "a"><!ENTITY b "]><svg/>">]><config>${secret}</config>`),
      at("stalling.svg", `${"<?p?>".repeat(40)}<config><svg/></config>`),
      at("unclosed.svg", '<!DOCTYPE svg [<!ENTITY a "x><svg/>'),
      at("upper.svg", `<SVG/>${secret}`),
      at("missing.jpg"),
    ];
    fs.mkdirSync(at("folder.png"));
    files.push(at("folder.png"), "C:\\nope\\shot.webp", "/%2Fattacker/share/shot.png");
    fs.writeFileSync(path.join(outside, "private.png"), PNG);
    files.push(path.join(outside, "private.png"));
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(outside, "private.png"), at("link.png"));
      files.push(at("link.png"));
    }
    const { html, missing } = await prepare(files.map((file) => `<img src="${file}">`).join(""));
    assert.deepEqual(missing, files);
    assert.ok(!html.includes("base64"));
    assert.match(page.missingImagesError(missing).message, /secret\.png/);
  });

  await check("a path is a regular, singly linked HTML document in the agent's folders", async () => {
    const good = at("good.html", "<!doctype html><p>linked</p>");
    fs.linkSync(good, at("linked.html"));
    fs.mkdirSync(at("folder.html"));
    fs.writeFileSync(path.join(outside, "page.html"), "<!doctype html><p>internal</p>");
    for (const file of ["page.html", "//attacker/share/page.html", at("id_rsa", "PRIVATE"), at("linked.html"),
      at("renamed.html", "API_KEY=FAKE_abc123\n"), at("fragment.html", "<p>hi</p>"), at("folder.html"), path.join(outside, "page.html")]) {
      await refuses({ path: file }, /not a readable HTML document/);
    }
    if (process.platform !== "win32") {
      fs.symlinkSync(at("id_rsa"), at("symlinked.html"));
      await refuses({ path: at("symlinked.html") }, /not a readable HTML document/);
    }
    await refuses({ path: at("none.html") }, /does not exist/);
    await refuses({ path: "ssh://host/page.html" }, /another machine/);
    fs.writeFileSync(at("huge.html"), "");
    fs.truncateSync(at("huge.html"), page.MAX_PAGE_BYTES + 1);
    await refuses({ path: at("huge.html") }, /is 4\.1 MiB; a page must be at most 4\.0 MiB/);
    const large = at("large.png", Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]));
    await refuses(`<img src="${large}"><img src="${large}">`, /With its images inlined the page is .* smaller images/);
  });

  await check("the theme and scripts go ahead of the page's own head", () => {
    const theme = shared.visualTheme("dark");
    const inject = (html) => shared.injectVisualBootstrap(html, theme);
    const full = inject("<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>");
    const themeAt = full.indexOf('<style id="codara-theme">');
    assert.ok(full.startsWith("<!doctype html><head>") && themeAt < full.indexOf(":root{--background:red}"));
    assert.ok(full.includes('<meta charset="utf-8">') && full.includes('name="viewport"'));
    const fragment = inject('<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>');
    assert.ok(fragment.startsWith("<!doctype html><head>") && fragment.endsWith("<p>hi</p>"));
    assert.equal(fragment.match(/charset/g).length, 1);
    assert.equal(fragment.match(/name="viewport"/g).length, 1);
    const early = "<!doctype html><script>first()</script><head></head>";
    assert.ok(inject(early).endsWith(early), "nothing of the page runs ahead of the guard");
    assert.ok(inject("\uFEFF<p>hi</p>").endsWith("</script><p>hi</p>"));
    for (const comment of ["<!-->", "<!--->", "<!-- x --!>"]) {
      const html = `${comment}<html><head><meta name="viewport" content="width=1"></head><body><!-- --></body></html>`;
      const injected = inject(html);
      assert.ok(injected.startsWith('<!doctype html><head><meta charset="utf-8">') && injected.endsWith(html));
      assert.equal(injected.match(/name="viewport"/g).length, 1);
    }
  });

  await check("a theme from the renderer keeps known names and harmless values only", () => {
    const theme = shared.readVisualTheme({ appearance: "light", variables: {
      "--background": "#123456", "--card": "red;} body{display:none", "--border": "url(https://x.test)", "--unknown": "1", "--primary": 5, "--muted": "</style>",
    } });
    const plain = shared.visualTheme("light");
    assert.equal(theme.variables["--background"], "#123456");
    for (const name of ["--card", "--border", "--primary", "--muted"]) assert.equal(theme.variables[name], plain.variables[name]);
    assert.ok(!("--unknown" in theme.variables));
    assert.equal(shared.readVisualTheme(null).appearance, "dark");
  });

  await check("messages are read by shape", () => {
    const link = (url, extra = { id: 1 }) => ({ jsonrpc: "2.0", ...extra, method: "ui/open-link", params: { url } });
    assert.deepEqual(shared.readVisualLink(link("https://example.com/a")), { id: 1, url: "https://example.com/a" });
    for (const bad of [link("javascript:alert(1)"), link("file:///etc/passwd"), link(5), link(`https://x.test/${"a".repeat(9_000)}`),
      link("https://example.com", {}), { type: "link", url: "https://example.com" }, null, "x"]) assert.equal(shared.readVisualLink(bad), undefined);
    const size = (params) => shared.readVisualSize({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params });
    assert.deepEqual(size({ height: 10.5, width: 700 }), { height: 10.5, width: 700 });
    assert.deepEqual(size({ height: 10, width: -1 }), { height: 10, width: undefined });
    const said = (method, params) => ({ jsonrpc: "2.0", method: `codara/visual/${method}`, params });
    assert.equal(shared.readVisualState(said("state", { state: '{"a":1}' })), '{"a":1}');
    for (const state of ["[]", "{", 5, `{"a":"${"x".repeat(16_384)}"}`]) assert.equal(shared.readVisualState(said("state", { state })), undefined);
    assert.equal(shared.readVisualAsk(said("ask", { text: " Use A\u202E\u0007\nplease " })), "Use A\nplease", "nothing the user cannot see");
    for (const text of ["", "\u200B", 5, "x".repeat(2_001)]) assert.equal(shared.readVisualAsk(said("ask", { text })), undefined);
    for (const params of [{ height: "9" }, { height: -1 }, { height: Infinity }, { height: 0 }, null]) assert.equal(size(params), undefined);
  });

  await check("a page that grows with its frame, or flips, is stopped", async () => {
    const grow = shared.visualHeightFollower();
    // Each height it is given makes the page 40 taller, as 100% plus a margin does.
    let shown = 100;
    for (let before = 0; before !== shown;) {
      before = shown;
      grow(shown + 40, 700, (height) => { shown = height; });
    }
    assert.ok(shown < 1_000, `it stopped at ${shown}`);
    const flip = shared.visualHeightFollower();
    const heights = [];
    for (let step = 0; step < 40; step += 1) flip(step % 2 ? 300 : 400, 700, (height) => heights.push(height));
    assert.deepEqual([...new Set(heights.slice(-20))], [400]);
    let normal = 0;
    shared.visualHeightFollower()(5, 700, (height) => { normal = height; });
    assert.equal(normal, shared.VISUAL_MIN_HEIGHT);
  });

  await check("only public addresses pass, whatever carries them", () => {
    const own = () => ({ en0: [{ address: "198.51.100.7", family: "IPv4" }, { address: "2606:4700::7", family: "IPv6" }] });
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::1", "::", "::7f00:1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1", "2002:7f00:1::1", "2001::1", "fd00::1", "fe80::1", "ff02::1",
      "198.51.100.7", "::ffff:198.51.100.7", "64:ff9b::c633:6407", "2606:4700::7", "nonsense", ""]) {
      assert.equal(network.isPublicAddress(address, own), false, address);
    }
    for (const address of ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "64:ff9b::101:101", "2002:101:101::1"]) {
      assert.equal(network.isPublicAddress(address, own), true, address);
    }
  });

  await check("a URL needs https or wss and a name whose every address is public", async () => {
    const names = { "public.test": ["93.184.216.34"], "mixed.test": ["93.184.216.34", "10.0.0.1"], "private.test": ["10.0.0.1"], "localhost": ["93.184.216.34"] };
    const asked = [];
    const allowed = (url) => network.isPublicUrl(url, async (host) => { asked.push(host); if (!names[host]) throw new Error("no such name"); return names[host]; });
    for (const url of ["https://public.test/a", "wss://public.test", "https://1.1.1.1/", "https://[2606:4700:4700::1111]/"]) assert.equal(await allowed(url), true, url);
    for (const url of ["http://public.test", "ws://public.test", "ftp://public.test", "https://mixed.test", "https://private.test", "https://unknown.test", "https://127.0.0.1", "https://[::1]",
      "https://2130706433/", "https://0x7f.1/", "https://localhost", "https://a.localhost.", "https://printer.local", "https://metadata.google.internal", "file:///etc/hosts", "nonsense"]) {
      assert.equal(await allowed(url), false, url);
    }
    assert.ok(!asked.includes("localhost"));
  });

  await check("the policies name no origin of Studio's, and lose the internet when it is blocked", () => {
    for (const policy of [frame.htmlVisualPolicy(true), frame.htmlVisualPolicy(false), frame.mcpAppPolicy(undefined, true)]) {
      for (const part of ["default-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "sandbox allow-scripts allow-forms"]) assert.ok(policy.includes(part), part);
      assert.ok(!/'self'|\*|file:|http:|allow-same-origin|allow-popups|allow-top/.test(policy), policy);
    }
    assert.match(frame.htmlVisualPolicy(true), /connect-src data: blob: https: wss:;/);
    assert.ok(!/https:|wss:/.test(frame.htmlVisualPolicy(false)));
  });

  await check("a page that is still written runs only Studio's script, and reaches nothing", () => {
    const policy = Object.fromEntries(frame.drawingPolicy("abc").split("; ").map((part) => [part.split(" ")[0], part]));
    assert.equal(policy["script-src"], "script-src 'nonce-abc' 'unsafe-eval'");
    for (const name of ["connect-src", "worker-src", "frame-src", "object-src"]) assert.equal(policy[name], `${name} 'none'`);
    assert.ok(!/https:|wss:/.test(Object.values(policy).join()), "no internet");
    assert.deepEqual(Object.keys(policy).sort(), frame.htmlVisualPolicy(false).split("; ").map((part) => part.split(" ")[0]).sort());
  });

  await check("a visual loads only its own live document, and Studio's window never becomes one", () => {
    const opened = frame.openVisualDocument("<p>x</p>", "default-src 'none'");
    const other = { url: "file:///index.html", origin: "file://", parent: null };
    const visual = { url: opened.url, origin: "null", parent: other };
    const go = frame.visualNavigation;
    assert.match(opened.url, /^codara-visual:\/\/[0-9a-f]{48}\/$/);
    assert.equal(go(opened.url, other, false), "allow");
    assert.equal(go(opened.url, other, true), "refuse");
    assert.equal(go(`${opened.url}other`, other, false), "refuse");
    assert.equal(go("codara-visual://guess/", other, false), "refuse");
    assert.equal(go("https://example.com", visual, false), "refuse");
    assert.equal(go("blob:null/1", { url: "about:blank", origin: "null", parent: visual }, false), "refuse");
    assert.equal(go("https://example.com", other, false), null);
    frame.closeVisualDocument(opened.token);
    assert.equal(go(opened.url, other, false), "refuse");
  });

  finish();
})();
