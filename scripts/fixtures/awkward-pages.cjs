"use strict";
// The awkward things the web does to an agent, one small page each. Every
// page records what really happened to it in window.log, so a check never
// takes a tool's word for it. `other` is a second site (localhost against
// 127.0.0.1), for frames and popups that leave the page's own.

const http = require("node:http");

const LOG = `<script>window.log = []; const note = (text) => log.push(text);</script>`;
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>${LOG}${body}`;

const PAGES = {
  "/frames": (other) => page("Frames", `<h1>Frames</h1><div style="height:300px"></div><iframe id="outer" src="/frame-outer" width="500" height="300"></iframe>
    <iframe id="foreign" title="Payment" src="${other}/frame-foreign" width="300" height="120"></iframe><div style="height:900px"></div>`),
  "/frame-outer": () => page("Outer", `<p>Outer frame</p><iframe src="/frame-inner" width="400" height="200"></iframe>`),
  "/frame-inner": () => page("Inner", `<label>City <input id="city" oninput="top.log.push('city ' + value)"></label>
    <select id="size" onchange="top.log.push('size ' + value)"><option value="s">Small</option><option value="l">Large</option></select>
    <div id="note" contenteditable="true" aria-label="Note" oninput="top.log.push('note ' + textContent)"></div>
    <button onclick="top.log.push('inner clicked')">Pay now</button>`),
  "/frame-foreign": () => page("Foreign", `<style>body{margin:0}input{width:280px;height:40px}</style><input oninput="document.title=value;fetch('/note?card '+value)">`),
  "/shadow": () => page("Shadow", `<my-shop></my-shop><my-vault style="display:block;width:200px;height:50px"></my-vault><script>
    customElements.define("my-field", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<label>Coupon <input id="coupon"></label>'; } });
    customElements.define("my-shop", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<h2>Shop</h2><my-field></my-field><button id="buy"><slot></slot>Buy it</button><my-card><span>Slotted text</span></my-card>'; } });
    customElements.define("my-card", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<section><slot></slot></section>'; } });
    customElements.define("my-vault", class extends HTMLElement { constructor() { super(); const root = this.attachShadow({ mode: "closed" }); root.innerHTML = '<button style="width:200px;height:50px">Vault</button>'; root.firstChild.onclick = () => note("vault"); } });
    // As a framework does: one listener on the document for clicks inside components.
    document.addEventListener("mousedown", (event) => note("down " + event.composedPath()[0].id));
    document.addEventListener("click", (event) => note("click " + event.composedPath()[0].id));
    document.addEventListener("input", (event) => note("input " + event.composedPath()[0].value));</script>`),
  "/canvas": () => page("Canvas", `<p>Draw</p><canvas id="board" width="300" height="150" style="border:1px solid"></canvas><script>
    const c = board.getContext("2d"); c.fillRect(200, 100, 60, 30);
    board.onclick = (event) => note(event.offsetX > 200 && event.offsetX < 260 && event.offsetY > 100 && event.offsetY < 130 ? "drawn button" : "canvas");</script>`),
  "/dialogs": () => page("Dialogs", `<button id="a" onclick="alert('Saved'); note('alert closed')">Alert</button>
    <button id="c" onclick="note('confirm ' + confirm('Delete it?'))">Delete</button><button id="p" onclick="note('prompt ' + prompt('Name?'))">Rename</button>
    <button id="l" onclick="window.onbeforeunload = (event) => { event.preventDefault(); event.returnValue = 'x'; }; note('armed')">Arm</button>`),
  "/virtual": () => page("Virtual", `<div id="list" style="height:200px;overflow:auto;border:1px solid"><div id="space" style="height:20000px;position:relative"></div></div><script>
    const draw = () => { const first = Math.floor(list.scrollTop / 20); space.replaceChildren(...Array.from({ length: 14 }, (_, i) => { const row = document.createElement("div"); row.textContent = "Row " + (first + i);
      row.setAttribute("role", "button"); row.style.cssText = "position:absolute;height:20px;top:" + (first + i) * 20 + "px"; row.onclick = () => note(row.textContent); return row; })); };
    list.onscroll = draw; draw();</script>`),
  "/strict": () => page("Strict", `<label>Name <input id="name"></label><button id="go">Send</button><script nonce="n">go.onclick = () => note("sent " + document.querySelector("#name").value);</script>`).replace("<script>", '<script nonce="n">'),
  "/files": () => page("Files", `<label for="file" style="padding:8px;border:1px solid">Choose a file</label><input id="file" type="file" style="display:none" onchange="files[0].text().then((text) => note(files[0].name + ' ' + text))">`),
  // A rich editor that owns its model: it cancels beforeinput and draws from the model.
  "/editor": () => page("Editor", `<div id="ed" contenteditable="true" role="textbox" aria-label="Message" style="min-height:40px;border:1px solid"><p>Hello</p></div><script>
    ed.addEventListener("beforeinput", (event) => { event.preventDefault(); if (event.inputType !== "insertText") return; const s = getSelection(); const all = s.toString().trim() === ed.textContent.trim() && ed.textContent;
      const range = s.getRangeAt(0); const before = document.createRange(); before.selectNodeContents(ed); before.setEnd(range.startContainer, range.startOffset); const at = before.toString().length; const old = ed.textContent;
      const next = all ? event.data : old.slice(0, at) + event.data + old.slice(at); const p = document.createElement("p"); p.textContent = next; ed.replaceChildren(p); s.collapse(p.firstChild, all ? next.length : at + event.data.length); note("editor " + next); });</script>`),
  "/pickers": () => page("Pickers", `<label>Country <select id="country" onchange="note('country ' + value)"><option value="">Pick</option>${Array.from({ length: 240 }, (_, i) => `<option value="c${i}">Country number ${i}</option>`).join("")}</select></label>
    <label>Day <input id="day" type="date" onchange="note('day ' + value)"></label>
    <div id="combo" role="combobox" tabindex="0" aria-label="Fruit" aria-expanded="false" style="width:120px;border:1px solid">Pick a fruit</div><ul id="menu" hidden></ul>
    <label><input id="terms" type="checkbox" style="position:absolute;opacity:0;pointer-events:none" onchange="note('terms ' + checked)"><span style="display:inline-block;width:16px;height:16px;border:1px solid"></span> I accept</label><div style="cursor:pointer" onclick="note('plain')"><b>Plain</b> choice</div><script>
    combo.onpointerdown = () => { menu.hidden = false; combo.setAttribute("aria-expanded", "true"); menu.innerHTML = ["Apple", "Pear"].map((name) => '<li role="option">' + name + "</li>").join(""); };
    menu.onmousedown = (event) => { event.preventDefault(); note("fruit " + event.target.textContent); combo.textContent = event.target.textContent; menu.hidden = true; };</script>`),
  "/hover": () => page("Hover", `<style>.sub{display:none}.top:hover .sub{display:block}</style><div class="top" style="width:160px"><span id="products">Products</span><div class="sub"><a href="#tables" onclick="note('tables')">Tables</a></div></div>
    <div id="tip" tabindex="0" onmouseover="this.textContent='Tip shown'">Point here</div>`),
  "/drag": () => page("Drag", `<div id="card" draggable="true" style="width:80px;height:30px;background:#ccc">Card</div><div id="done" style="width:200px;height:80px;border:1px solid">Done</div>
    <div id="knob" style="position:absolute;left:300px;top:20px;width:30px;height:30px;background:#999;touch-action:none"></div><script>
    card.ondragstart = (event) => event.dataTransfer.setData("text/plain", "card"); done.ondragover = (event) => event.preventDefault(); done.ondrop = (event) => note("dropped " + event.dataTransfer.getData("text/plain"));
    knob.onpointerdown = (event) => { knob.setPointerCapture(event.pointerId); knob.onpointermove = (move) => { knob.style.left = move.clientX - 15 + "px"; }; knob.onpointerup = () => { knob.onpointermove = null; note("knob " + knob.style.left); }; };</script>`),
  "/popup": (other) => page("Popup", `<button id="open" onclick="window.open('/opened', '_blank')">Open report</button><a id="blank" target="_blank" href="${other}/opened">Terms</a>`),
  "/opened": () => page("Opened", `<h1>Opened page</h1><button onclick="note('opened')">Inside</button>`),
  "/spa": () => page("Spa", `<a id="next" href="/spa/two">Two</a><main>One</main><script>next.onclick = (event) => { event.preventDefault(); setTimeout(() => { history.pushState(null, "", "/spa/two"); document.title = "Two"; document.querySelector("main").innerHTML = "<h1>View two</h1>"; }, 60); };</script>`),
  "/covered": () => page("Covered", `<header style="position:fixed;top:0;left:0;right:0;height:60px;background:#eee">Sticky bar</header><div style="height:900px"></div><button id="under" onclick="note('under')">Under the bar</button><div style="height:20px"></div>
    <div id="consent" style="position:fixed;inset:0;background:#0008"><div style="background:#fff;margin:40px;padding:20px">We use cookies <button onclick="note('accepted'); consent.remove()">Accept all</button></div></div>`),
  // The button's middle sits under a badge that takes the pointer; its edges do not.
  "/badge": () => page("Badge", `<div style="position:relative;width:200px"><button id="wide" style="width:200px;height:40px" onclick="note('wide')">Messages</button><span id="badge" style="position:absolute;left:85px;top:5px;width:30px;height:30px;background:red">3</span></div>`),
  "/big": () => page("Big", `<h1>Big</h1><div id="rows"></div><button id="last" onclick="note('last')">Last button</button><script>
    rows.innerHTML = Array.from({ length: 12000 }, (_, i) => '<div class="row"><span>Item ' + i + '</span><a href="/item/' + i + '">Open ' + i + '</a><i></i></div>').join("");</script>`),
  "/busy": () => page("Busy", `<h1>Never idle</h1><button onclick="note('busy')">Press</button><img src="/never" alt=""><script>setInterval(() => fetch("/note?"), 100);</script>`),
  "/rerender": () => page("Rerender", `<p id="tick"></p><div id="app"></div><script>let n = 0; const draw = () => { n++; tick.textContent = "Tick " + n; app.innerHTML = '<form><label>Email <input name="email"></label><button type="button" class="b">Subscribe</button></form><ul><li>Ann <button>Remove</button></li>' + (window.gone ? "" : "<li>Bob <button>Remove</button></li>") + "</ul>"; };
    app.onclick = (event) => event.target.tagName === "BUTTON" && note(event.target.parentElement.tagName === "LI" ? "removed " + event.target.parentElement.firstChild.data.trim() : "subscribed"); draw();</script>`),
  "/rtl": () => page("RTL", `<div dir="rtl" lang="ar"><h1>مرحبا</h1><label>الاسم <input id="n"></label><button onclick="note('rtl ' + n.value)">إرسال الطلب</button></div>`),
  "/trusted": () => page("Trusted", `<button id="real" onclick="event.isTrusted &amp;&amp; note('real press')">Play</button>`),
  "/small": () => page("Small", `<h1>Sign in</h1><label>Email <input id="email"></label><label>Password <input id="pw" type="password"></label><button id="in" onclick="note('in')">Sign in</button><a href="/forgot">Forgot it?</a>`),
};

async function startAwkwardSite() {
  const notes = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/note") {
      if (url.search) notes.push(decodeURIComponent(url.search.slice(1)));
      return response.writeHead(204).end();
    }
    // Headers and no end: the page showing it never finishes loading.
    if (url.pathname === "/never") return response.writeHead(200, { "content-type": "image/png" }).flushHeaders();
    const body = PAGES[url.pathname];
    if (!body) return response.writeHead(404, { "content-type": "text/html" }).end("<title>404</title>");
    const headers = { "content-type": "text/html; charset=utf-8" };
    if (url.pathname === "/strict") headers["content-security-policy"] = "default-src 'none'; script-src 'nonce-n'; require-trusted-types-for 'script'";
    return response.writeHead(200, headers).end(body(`http://localhost:${server.address().port}`));
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return {
    url: (pathname) => `http://127.0.0.1:${port}${pathname}`,
    notes,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

module.exports = { startAwkwardSite };
