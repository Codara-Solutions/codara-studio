#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// Every Studio card in headless Chromium: what it shows, its keyboard and copy
// actions, a choice that goes back as a reply, and nothing wider than a 320px
// chat in either theme. CARD_SHOTS=<folder> also saves a picture of each.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const HARNESS = `
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./styles.css";
  import ChatVisualView from "./components/chat-visuals/ChatVisualView";
  import { AnswerScope, TerminalAnswers } from "./components/Terminal/InlineAnswer";
  let root;
  const quiet = () => ({ dispose() {} });
  const terminal = { current: { registerMarker: () => ({ line: 0, isDisposed: false, dispose() {} }), onScroll: quiet, onResize: quiet, onWriteParsed: quiet } };
  window.showTerminal = () => {
    root?.unmount();
    root = createRoot(document.querySelector("main"));
    flushSync(() => root.render(<AnswerScope paneId="p"><TerminalAnswers paneId="p" terminal={terminal} /></AnswerScope>));
  };
  window.show = (visual, reply) => {
    root?.unmount();
    root = createRoot(document.querySelector("main"));
    window.replies = [];
    flushSync(() => root.render(<ChatVisualView visual={visual} chatId="chat"
      onReply={reply === "none" ? undefined : async text => { window.replies.push(text); return reply ?? null; }} />));
  };
`;

// A plain two-tone PNG, so pictures need no fixture files.
function png(width, height, top, bottom) {
  const crc = buffer => {
    let c = ~0;
    for (const byte of buffer) { c ^= byte; for (let k = 0; k < 8; k++) c = c & 1 ? c >>> 1 ^ 0xedb88320 : c >>> 1; }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Array.from({ length: height }, (_, y) =>
    Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => y < height / 4 ? top : bottom).flat())]));
  return "data:image/png;base64," + Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const days = Array.from({ length: 30 }, (_, i) => `Dec ${i + 1}`);
const wave = (base, size, shift) => days.map((_, i) => Math.round(base + size * Math.sin(i / 4 + shift) + i * 3));
const CARDS = {
  calculator: ["Monthly cost by plan", { type: "numbers", answer: { title: "Monthly cost by plan", unit: "USD", columns: ["Seats", "Builds"],
    rows: [{ label: "Team", values: [12, 0.02] }, { label: "Business", values: [20, 0.01] }, { label: "Self-hosted", values: [4, 0.05] }], quantities: [10, 2000] } }],
  bar: ["Build time by package", { type: "chart", chart: "bar", unit: "s", x: ["main", "preload", "renderer", "worker"], series: [{ name: "Seconds", values: [12.4, 1.8, 41.2, 6.1] }] }],
  "bar-groups": ["Requests by region", { type: "chart", chart: "bar", x: ["Q1", "Q2", "Q3", "Q4"], series: [
    { name: "Europe", values: [12000, 15400, 18100, 21000] }, { name: "Americas", values: [9800, 11200, 16400, 19900] }, { name: "Asia", values: [4100, 6900, null, 12800] }] }],
  "bar-rows": ["Change in bundle size since the last release", { type: "chart", chart: "bar", unit: "kB",
    x: ["src/renderer/src/App.tsx", "src/main/ipc.ts", "src/main/pty-manager.ts", "Markdown", "Settings"], series: [{ name: "Change", values: [14.2, 3.1, -6.8, 1.4, -2.2] }] }],
  line: ["Response time over December", { type: "chart", chart: "line", unit: "ms", x: days, series: [
    { name: "p50", values: wave(120, 20, 0) }, { name: "p95", values: wave(310, 50, 1) }, { name: "p99", values: wave(560, 90, 2).map((v, i) => i > 11 && i < 15 ? null : v) }] }],
  area: ["Memory while indexing", { type: "chart", chart: "area", unit: "MB", x: days, series: [{ name: "Memory", values: wave(400, 160, 0) }] }],
  pie: ["Where the time goes", { type: "chart", chart: "pie", unit: "min", x: ["Tests", "Build", "Install", "Lint"], series: [{ name: "Minutes", values: [42, 28, 17, 6] }] }],
  table: ["Agents and what they support", { type: "table", columns: ["Agent", "Images", "Resume", "Context"], rows: [
    ["Claude Code", "Inside the message", "claude --resume", "1,000,000"], ["Codex", "Inside the message", "codex resume", "400,000"], ["Pi", "As a file path", "Not supported", "200,000"]] }],
  diagram: ["How a chat message travels", { type: "diagram", mermaid: "flowchart LR\n  UI[Chat] --> E{Engine}\n  E -->|Codex| C[app-server]\n  E -->|Claude| S[Agent SDK]\n  C --> H[(History)]\n  S --> H" }],
  gallery: ["Three directions for the header", { type: "gallery", images: [{ path: "/w/a.png", caption: "Compact" }, { path: "/w/b.png", caption: "Roomy, with a second line of detail" }, { path: "/w/gone.png" }] }],
  compare: ["Sidebar spacing", { type: "compare", before: { path: "/w/a.png" }, after: { path: "/w/b.png", label: "New spacing" } }],
  choices: ["Storage", { type: "choices", prompt: "Where should drafts be kept?", options: [
    { id: "1", label: "SQLite", description: "One file, survives a crash, needs a migration." }, { id: "2", label: "JSON files", description: "Easy to read, one file for each chat." }, { id: "3", label: "Memory only" }] }],
  secret: ["Secret: PAYMENTS_API_KEY", { type: "secret", name: "PAYMENTS_API_KEY", reason: "To create test payments while I build the checkout page.",
    file: "/home/sam/shop/.env.local", shown: ".env.local", outside: false, link: "https://dashboard.example.com/keys" }],
  "secret-outside": ["Secret: PAYMENTS_API_KEY", { type: "secret", name: "PAYMENTS_API_KEY", reason: "To create test payments while I build the checkout page.",
    file: "/home/sam/shared/payments.env", shown: "/home/sam/shared/payments.env", outside: true }],
  "secret-saved": ["Secret: PAYMENTS_API_KEY", { type: "secret", name: "PAYMENTS_API_KEY", reason: "x", file: "/home/sam/shop/.env.local", shown: ".env.local", outside: false, outcome: "saved" }],
};

async function main() {
  const { outputFiles } = await esbuild.build({
    stdin: { loader: "tsx", resolveDir: path.resolve(__dirname, "../src/renderer/src"), contents: HARNESS },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.glob": "noFrames" },
    banner: { js: "var noFrames = () => ({});" },
    alias: { "@shared": path.resolve(__dirname, "../src/shared") },
    loader: { ".svg": "dataurl", ".woff2": "dataurl", ".woff": "dataurl", ".png": "dataurl" },
    jsx: "automatic", bundle: true, minify: true, write: false, outfile: "cards.js", logLevel: "error",
  });
  const shots = process.env.CARD_SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: shots ? 2 : 1 });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setContent('<!DOCTYPE html><html><body style="overflow:auto"><main style="padding:12px"></main></body></html>');
    await page.evaluate(images => {
      window.copied = [];
      window.asked = [];
      window.answers = [];
      window.openSecrets = ["secret", "secret-outside"];
      window.secretAnswer = { ok: false, error: "The file could not be written." };
      window.spark = {
        paneAgent: { onAnswer: listener => { window.toTerminal = visual => listener({ paneId: "p", visual }); return () => {}; } },
        clipboard: { writeText: async text => { window.copied.push(text); } },
        chatVisuals: { list: async () => [], openSecrets: async () => window.openSecrets, answerSecret: async (id, value) => { window.answers.push([id, value]); return window.secretAnswer; }, image: async (id, index) => { window.asked.push([id, index]); return images[index]; } },
      };
    }, [png(320, 200, [70, 110, 190], [226, 230, 238]), png(320, 200, [190, 90, 70], [238, 232, 224]), null]);
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith(".css")).text });
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith(".js")).text });

    const visual = name => ({ id: name, title: CARDS[name][0], at: 1, kind: "card", card: CARDS[name][1] });
    const show = (name, reply) => page.evaluate(([value, reply]) => window.show(value, reply), [visual(name), reply]);
    const settled = async name => {
      if (name === "diagram") await page.locator(".chat-visual-diagram img").waitFor();
      if (["bar", "line", "area", "pie"].includes(name.split("-")[0])) await page.locator(".chat-chart svg").waitFor();
      if (name === "gallery") await page.locator(".chat-visual-missing[role=img]").waitFor();
      if (name === "secret" || name === "secret-outside") await page.locator(".secret-prompt").waitFor();
      if (name === "compare") await page.locator(".chat-visual-stage").waitFor();
    };

    for (const [theme, mode] of [["graphite", "dark"], ["graphite-light", "light"]]) {
      await page.evaluate(([theme, mode]) => Object.assign(document.documentElement.dataset, { theme, themeMode: mode }), [theme, mode]);
      for (const width of [320, 760]) {
        await page.setViewportSize({ width, height: 900 });
        for (const name of Object.keys(CARDS)) {
          await show(name);
          await settled(name);
          const spill = await page.evaluate(() => {
            const card = document.querySelector(".chat-visual");
            return Math.max(document.documentElement.scrollWidth - innerWidth, card.scrollWidth - card.clientWidth);
          });
          assert.ok(spill <= 0, `${name} spills ${spill}px at ${width}px in ${mode}`);
          if (shots) {
            if (name === "line") await page.locator(".chat-chart-plot").hover({ position: { x: width / 2, y: 60 } });
            await page.locator(".chat-visual").screenshot({ path: path.join(shots, `${name}-${mode}-${width}.png`) });
          }
        }
      }
    }

    const card = page.locator("main .chat-visual");
    await show("bar-groups");
    const plot = page.locator(".chat-chart-plot");
    assert.match(await plot.getAttribute("aria-label"), /^Bar chart, Requests by region\. Europe, Americas, Asia for 4 entries, Q1 to Q4\./);
    await plot.focus();
    await plot.press("End");
    assert.match(await page.getByRole("status").innerText(), /Q4[\s\S]*21,000[\s\S]*Europe[\s\S]*12,800/);
    await plot.press("ArrowLeft");
    assert.match(await page.getByRole("status").innerText(), /Q3[\s\S]*No data/);
    await plot.press("Escape");
    assert.equal(await page.getByRole("status").count(), 0);
    await card.getByRole("button", { name: "Show as table" }).click();
    assert.equal(await card.getByRole("row").count(), 5);
    await card.getByRole("button", { name: "Copy as CSV" }).click();
    assert.equal((await page.evaluate(() => window.copied)).at(-1).split("\n")[3], "Q3,18100,16400,");
    await card.getByRole("button", { name: "Copied" }).waitFor();

    const full = page.getByRole("dialog");
    for (const name of ["table", "bar", "diagram", "compare"]) {
      await show(name);
      await settled(name);
      const open = card.getByRole("button", { name: "Open full size" });
      await open.click();
      await full.waitFor();
      if (name === "diagram") await full.locator("[data-image-viewport] img").waitFor();
      if (shots && name !== "table") await page.screenshot({ path: path.join(shots, `full-${name}.png`) });
      await page.keyboard.press("Escape");
      await full.waitFor({ state: "detached" });
      assert.equal(await open.evaluate(node => node === document.activeElement), true, `${name} gives the focus back`);
    }

    await show("gallery");
    await card.getByRole("button", { name: "Open Roomy" }).click();
    await full.getByText("2 of 3").waitFor();
    await full.getByRole("button", { name: "Next image" }).focus();
    await page.keyboard.press("ArrowRight");
    await full.getByText("3 of 3").waitFor();
    await page.keyboard.press("ArrowRight");
    await full.getByText("1 of 3").waitFor();
    await full.getByRole("button", { name: "Close full size" }).click();
    assert.ok((await page.evaluate(() => window.asked)).every(([id, index]) => id && Number.isInteger(index)), "a picture is asked for by place, never by path");

    await show("compare");
    await settled("compare");
    const slider = card.getByRole("slider");
    await slider.focus();
    await slider.press("End");
    assert.equal(await page.locator(".chat-visual-stage").evaluate(node => node.style.getPropertyValue("--split")), "100%");
    await card.getByRole("button", { name: "Side by side" }).click();
    assert.equal(await card.getByRole("img").count(), 2);

    await show("choices", "Wait for the agent.");
    const sqlite = card.getByRole("button", { name: /^SQLite/ });
    await sqlite.click();
    await card.getByRole("alert").waitFor();
    assert.equal(await sqlite.getAttribute("aria-pressed"), "false", "a refused answer can be given again");
    await show("choices");
    await sqlite.press("Enter");
    await card.getByRole("button", { name: /^JSON files/ }).click({ force: true });
    assert.deepEqual(await page.evaluate(() => window.replies), ["Storage: SQLite"], "one answer, once");
    await show("choices");
    assert.equal(await sqlite.getAttribute("aria-pressed"), "true", "the answer survives a remount");

    await show("secret");
    const secret = card.getByLabel("PAYMENTS_API_KEY", { exact: true });
    await card.getByRole("button", { name: "Find it at dashboard.example.com", exact: true }).waitFor();
    await secret.evaluate(node => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "FAKE_line1\nFAKE_line2");
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await card.getByText(/several lines/).waitFor();
    await secret.fill("FAKE_typed_canary");
    await secret.press("Enter");
    await card.getByText("The file could not be written.").waitFor();
    assert.equal(await secret.inputValue(), "FAKE_typed_canary", "a failed save can be tried again");
    await page.evaluate(() => { window.secretAnswer = { ok: false, gone: true, error: "Nobody waits." }; });
    await card.getByRole("button", { name: "Save" }).click();
    await card.getByText("The agent stopped waiting. Nothing was saved.").waitFor();
    assert.equal(await secret.inputValue(), "", "a box nobody waits for holds nothing");
    await card.getByRole("button", { name: "Dismiss" }).click();
    await secret.waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.answers), [["secret", "FAKE_typed_canary"], ["secret", "FAKE_typed_canary"]]);
    assert.deepEqual(await page.evaluate(() => window.replies), [], "nothing goes to the agent as a reply");
    assert.ok(!(await page.content()).includes("FAKE_typed_canary"), "the value never enters the page's markup");

    // In a terminal later cards wait behind an open box, then the next secret comes up.
    const arrive = (name, outcome) => page.evaluate(value => window.toTerminal(value),
      { ...visual(name), card: { ...CARDS[name][1], ...(outcome ? { outcome } : {}) } });
    await page.evaluate(() => window.showTerminal());
    await arrive("secret");
    await secret.fill("FAKE_half");
    await arrive("table");
    await arrive("secret-outside");
    assert.equal(await secret.inputValue(), "FAKE_half", "a later card leaves the box and what is in it");
    await page.evaluate(() => { window.openSecrets = ["secret-outside"]; });
    await arrive("secret", "saved");
    await card.getByText("outside the agent's workspace").waitFor();

    await page.evaluate(value => window.show(value), { ...visual("diagram"), card: { type: "diagram", mermaid: "flowchart LR\n  A -->" } });
    await card.getByText(/This diagram has an error/).waitFor();
    assert.ok(await card.getByText("A -->").isVisible(), "a broken diagram still shows its source");
    await page.evaluate(() => window.show({ id: "gone", title: "Old page", at: 1, kind: "html" }));
    await card.getByText("This visual is no longer saved.").waitFor();

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
  console.log("chat visual cards passed");
}

main().catch(error => { console.error(error); process.exit(1); });
