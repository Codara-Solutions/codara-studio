#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The real PaneChat across a sleep and a wake: who holds the keyboard, what a
// sleeping pane without a transcript says, and where a reader is left.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const HARNESS = `
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./components/Terminal/pane-chat.css";
  import PaneChat from "./components/Terminal/PaneChat";
  let root;
  let props;
  window.show = change => {
    const { asleep, ...rest } = props = { ...props, ...change };
    flushSync(() => root.render(<PaneChat {...rest} sleepCard={asleep ? <button>Resume</button> : undefined}
      onUserInput={() => {}} onPaneAgentView={() => {
        window.show({ open: false, visible: false });
        // The terminal decides here, before the browser blurs a hidden field.
        window.focusAtHandoff = document.activeElement.tagName;
      }} />));
  };
  window.mount = change => {
    root?.unmount();
    root = createRoot(document.querySelector("main"));
    window.requests = [];
    window.focusAtHandoff = null;
    props = { paneId: "a", runtime: "claude", sessionId: "a", cwd: "/repo", open: true, visible: true, active: true };
    window.show(change);
  };
`;

const said = (role, text) => ({ role, text, at: 1 });
const live = (identity, revision, messages) => ({ identity, state: "idle", refusal: null, activity: null, revision, messages });
const gone = { identity: null, state: "done", refusal: "gone", activity: null };

async function main() {
  const { outputFiles } = await esbuild.build({
    stdin: { loader: "tsx", resolveDir: path.resolve(__dirname, "../src/renderer/src"), contents: HARNESS },
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "@shared": path.resolve(__dirname, "../src/shared") },
    external: ["./RecordedDiff", "mermaid"], loader: { ".svg": "dataurl", ".woff2": "dataurl", ".woff": "dataurl" },
    jsx: "automatic", bundle: true, minify: true, write: false, outfile: "pane.js",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
    page.setDefaultTimeout(5000);
    await page.setContent('<!DOCTYPE html><style>main { position: relative; height: 400px }</style><input id="other"><main></main>');
    await page.evaluate(() => {
      window.spark = {
        paneChat: {
          read: async request => { window.requests.push(request); return window.reply; },
          act: async action => { window.lastAction = action; return null; },
          info: async () => null, tasks: async () => [], discover: async () => { await window.discovery; return { entries: window.entries ?? [], ownReport: !!window.ownReport }; },
        },
      };
    });
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith(".css")).text });
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith(".js")).text });
    const call = (name, change, reply) => page.evaluate(([name, change, reply]) => {
      window.reply = reply;
      window[name](change);
    }, [name, change, reply]);
    const composer = page.locator("[data-pane-chat-composer]");
    const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
    const hello = [said("user", "hello")];

    await call("mount", { paneId: "feedback" }, live("report", 1, hello));
    await page.getByText("hello").waitFor();
    const sentAction = async () => (await page.waitForFunction(() => window.lastAction)).jsonValue();
    const delayDiscovery = entries => page.evaluate(items => {
      window.lastAction = null;
      window.ownReport = items.length > 0;
      window.entries = items;
      window.discovery = new Promise(resolve => { window.finishDiscovery = resolve; });
    }, entries);
    for (const command of ["/report", "/report Search is slow"]) {
      await page.evaluate(() => { window.lastAction = null; });
      await composer.fill(command);
      if (command === "/report") await page.getByText("Ask the agent to report Studio issues to Codara").waitFor();
      await composer.press("Enter");
      const request = await sentAction();
      assert.equal(request.kind, "send");
      assert.match(request.text, /^Use codara_feedback_send/);
      assert.ok(request.text.endsWith(command.slice(7)));
      assert.equal(await page.evaluate(() => window.focusAtHandoff), null);
    }
    // A project's own command keeps its name, even when Enter beats discovery.
    await composer.fill("");
    await delayDiscovery([{ name: "report", description: "Quarterly numbers", kind: "command", insertText: "/report", scope: "project" }]);
    await composer.fill("/report Q3 sales");
    await composer.press("Enter");
    assert.equal(await page.evaluate(() => window.lastAction), null);
    await page.evaluate(() => window.finishDiscovery());
    const own = await sentAction();
    assert.deepEqual([own.kind, own.text], ["command", "/report Q3 sales"]);
    await call("show", { open: true, visible: true }, live("report", 1, hello));
    await composer.fill("/report");
    await page.getByText("Quarterly numbers").waitFor();
    assert.equal(await page.getByText("Ask the agent to report Studio issues to Codara").count(), 0);
    await composer.press("Enter");
    assert.equal(await composer.inputValue(), "/report ");
    await composer.fill("");
    // Discovery can know the name is taken without being able to list it.
    await page.evaluate(() => { window.lastAction = null; window.entries = []; });
    await composer.fill("/report Q3 sales");
    await composer.press("Enter");
    assert.equal((await sentAction()).kind, "command");
    await call("show", { open: true, visible: true }, live("report", 1, hello));
    // Enter before discovery ends must not leave the command menu armed.
    await composer.fill("");
    await delayDiscovery([]);
    await composer.fill("/report");
    await composer.press("Enter");
    await page.evaluate(() => window.finishDiscovery());
    await page.waitForFunction(() => window.lastAction && !document.querySelector("[data-pane-chat-composer]").value);
    assert.equal(await page.evaluate(() => window.lastAction.kind), "send");
    assert.equal(await page.getByRole("listbox").count(), 0);
    await page.evaluate(() => { window.lastAction = null; });
    await composer.fill("/report " + "x".repeat(31_900));
    await composer.press("Enter");
    await page.getByText(/Shorten the report by \d+ characters/).waitFor();
    assert.equal(await page.evaluate(() => window.lastAction), null);

    await call("mount", { paneId: "handoff", asleep: true }, { ...gone, revision: 1, messages: hello });
    await page.getByText("hello").waitFor();
    assert.equal(await composer.count(), 0);
    await page.getByRole("button", { name: "Resume" }).focus();
    await call("show", { asleep: false }, live("new", 1, hello));
    assert.equal(await focused(), "TEXTAREA", "a wake hands the keyboard to the draft");
    await composer.fill("/status");
    await page.locator('.pane-chat-editor button[aria-label="Choose command"]:enabled, .pane-chat-editor button[aria-label="Run in Terminal"]:enabled').first().waitFor();
    await composer.press("Enter");
    await page.waitForFunction(() => window.focusAtHandoff);
    assert.equal(await page.evaluate(() => window.focusAtHandoff), "BODY", "a command leaves no focused editor to hold the terminal back");

    await call("mount", { paneId: "moved", asleep: true }, { ...gone, revision: 1, messages: hello });
    await page.locator("#other").focus();
    await call("show", { asleep: false }, live("new", 1, hello));
    await composer.waitFor();
    assert.equal(await focused(), "other", "a late wake leaves the keyboard where the user moved it");
    await call("show", { visible: false }, live("new", 1, hello));
    await call("show", { visible: true }, live("new", 1, hello));
    assert.equal(await focused(), "TEXTAREA", "opening Chat still focuses its draft");

    await call("mount", { paneId: "inside", asleep: true }, { ...gone, revision: 1, messages: hello });
    await page.locator(".pane-chat").evaluate(chat => {
      const field = document.createElement("input");
      field.type = "number";
      field.id = "answer-control";
      chat.append(field);
      field.focus();
    });
    await call("show", { asleep: false }, live("new", 1, hello));
    await composer.waitFor();
    assert.equal(await focused(), "answer-control", "a wake respects an input inside the same Chat");

    await call("mount", { paneId: "empty", runtime: "grok", sessionCwd: "/repo/started-here", asleep: true },
      { ...gone, revision: 0, messages: [] });
    await page.getByText("Open Terminal to see this session’s output.").waitFor();
    assert.equal(await page.evaluate(() => window.requests[0].savedCwd), "/repo/started-here");
    await call("show", { asleep: false }, live("new", 0, []));
    await page.getByText("Send a message to continue this session.").waitFor();
    assert.equal(await page.evaluate(() => window.requests.at(-1).savedCwd), undefined, "an awake pane is asked for its own folder");

    await call("mount", { paneId: "recover", runtime: "pi" }, live("pi-session", 1, hello));
    await page.getByText("hello").waitFor();
    await composer.fill("still here");
    const send = page.getByRole("button", { name: "Send message" });
    await page.evaluate(() => {
      const chat = window.spark.paneChat;
      window.onlineRead = chat.read;
      window.originalAct = chat.act;
      window.lastAction = null;
      chat.read = async () => { throw new Error("unavailable"); };
      chat.act = async action => { window.lastAction = action; return null; };
    });
    await page.getByText("Can’t reach Pi. Retrying…").waitFor();
    assert.ok(await send.isDisabled());
    await composer.press("Enter");
    assert.ok(await page.getByText("hello").isVisible());
    assert.equal(await composer.inputValue(), "still here");
    await page.evaluate(() => { window.spark.paneChat.read = window.onlineRead; });
    await page.waitForFunction(() => document.querySelector('button[aria-label="Send message"]:enabled'));
    assert.equal(await page.evaluate(() => window.lastAction), null, "never retry a send automatically");
    await send.click();
    await page.waitForFunction(() => window.lastAction?.text === "still here");
    await page.evaluate(() => { window.spark.paneChat.act = window.originalAct; });
    await page.evaluate(reply => { window.reply = reply; }, live("pi-session", 2, [...hello, said("assistant", "recovered")]));
    await page.getByText("recovered").waitFor();

    // A menu left open in the CLI is closed from Chat, with the draft kept.
    const menuOpen = { ...live("menu", 1, hello), refusal: "A menu is open in Terminal.", menu: true };
    await call("mount", { paneId: "menu" }, menuOpen);
    await page.getByText("A menu is open in Terminal.").waitFor();
    await composer.fill("my draft");
    assert.ok(await send.isDisabled());
    await page.evaluate(() => { window.lastAction = null; });
    if (process.env.PANE_CHAT_SHOTS) await page.screenshot({ path: path.join(process.env.PANE_CHAT_SHOTS, "menu.png") });
    await page.evaluate(reply => {
      window.spark.paneChat.act = async action => { window.lastAction = action; window.reply = reply; return null; };
    }, live("menu", 1, hello));
    await page.getByRole("button", { name: "Close menu" }).click();
    await page.waitForFunction(() => document.querySelector('button[aria-label="Send message"]:enabled'));
    assert.equal(await page.evaluate(() => window.lastAction.kind), "close-menu");
    assert.equal(await composer.inputValue(), "my draft");
    assert.equal(await page.getByRole("button", { name: "Close menu" }).count(), 0);

    // Images that did not attach stay in the draft.
    await page.evaluate(() => {
      window.spark.paneChat.act = async action => { window.lastAction = action; return "The images didn’t attach, so nothing was sent."; };
    });
    await page.locator('input[type="file"]').first().setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("fake") });
    await page.getByRole("button", { name: /Remove/ }).waitFor();
    await send.click();
    await page.getByText("The images didn’t attach").waitFor();
    assert.equal(await page.evaluate(() => window.lastAction.images.length), 1);
    assert.equal(await composer.inputValue(), "my draft [Image #1]");
    assert.equal(await page.getByRole("button", { name: /Remove/ }).count(), 1);

    // Codex's fast mode has nothing to finish in Terminal, so Chat stays open.
    await call("mount", { paneId: "fast", runtime: "codex" }, live("fast", 1, hello));
    await page.evaluate(() => {
      window.lastAction = null;
      window.fast = false;
      window.spark.paneChat.toggleFast = async () => ({ fast: window.fast = !window.fast, refusal: null });
    });
    await composer.fill("/fast");
    await page.getByText("Turn fast mode on or off").waitFor();
    await composer.press("Enter");
    await page.getByText("Fast mode is on.").waitFor();
    if (process.env.PANE_CHAT_SHOTS) await page.screenshot({ path: path.join(process.env.PANE_CHAT_SHOTS, "fast.png") });
    assert.equal(await composer.inputValue(), "");
    assert.equal(await page.evaluate(() => window.lastAction), null);
    assert.ok(await composer.isVisible());
    await page.evaluate(() => {
      window.spark.paneChat.toggleFast = () => new Promise(resolve => { window.finishFast = resolve; });
    });
    await composer.fill("/fast");
    await composer.press("Enter");
    await page.getByText("Changing fast mode…").waitFor();
    await call("mount", { paneId: "fast", runtime: "codex" }, live("replacement", 1, hello));
    await page.evaluate(() => window.finishFast({ fast: false, refusal: null }));
    await page.waitForFunction(() => !document.body.innerText.includes("Changing fast mode"));
    assert.equal(await page.getByText("Fast mode is off.").count(), 0);
    await page.evaluate(() => { window.spark.paneChat.act = window.originalAct; });

    const long = Array.from({ length: 20 }, (_, i) => said(i % 2 ? "assistant" : "user", "Message " + i + "\n\nmore\n\nmore"));
    await call("mount", { paneId: "reader" }, live("old", 1, long));
    await page.getByText("Message 19").waitFor();
    // The last message can render before the resize observer scrolls to it.
    await page.waitForFunction(() => {
      const log = document.querySelector(".pane-chat-log");
      return log.scrollTop > 40 && Math.abs(log.scrollHeight - log.clientHeight - log.scrollTop) <= 1;
    });
    const log = page.locator(".pane-chat-log");
    await log.hover();
    await page.mouse.wheel(0, 40 - await log.evaluate(el => el.scrollTop));
    await page.waitForFunction(() => document.querySelector(".pane-chat-log").scrollTop === 40);
    const latest = page.getByRole("button", { name: "↓ Latest" });
    await latest.waitFor();
    await call("show", { visible: false }, live("old", 1, long));
    await call("show", { asleep: true }, live("old", 1, long));
    await call("show", { visible: true }, { ...gone, revision: 2, reuse: { start: 0, count: 20 }, messages: [said("assistant", "Last words")] });
    await page.getByText("Last words").waitFor();
    assert.equal(await log.evaluate(el => el.scrollTop), 40, "a last turn does not move the reader");
    assert.ok(await latest.isVisible());
    console.log("Chat keeps focus, history and reading place across a sleep and a wake");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
