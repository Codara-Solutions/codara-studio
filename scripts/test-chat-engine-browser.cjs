#!/usr/bin/env node
// test-runner: heavy (launches headless Chromium)
// The structured Chat driven as a user would, against a scripted engine.
"use strict";

const assert = require("node:assert/strict");
const { chromium, expect } = require("@playwright/test");
const { bundle, openPage } = require("./chat-engine-harness.cjs");

const expectSoon = expect.configure({ timeout: 4000 });
// Deletes the word before the caret, on the system the tests run on.
const WORD_BACK = process.platform === "darwin" ? "Alt+Backspace" : "Control+Backspace";

async function main() {
  const built = await bundle();
  const browser = await chromium.launch();
  const only = process.argv[2];
  const tests = [];
  const test = (name, run, view) => { if (!only || name.includes(only)) tests.push([name, run, view]); };
  const calls = (page, name) => page.evaluate(name => window.engine.calls.filter(call => call[0] === name), name);
  const emit = (page, event) => page.evaluate(event => window.engine.emit(event), event);
  const start = (page, patch = {}, props = {}) => page.evaluate(([patch, props]) => { window.engine.set(patch); window.show(props); }, [patch, props]);
  const box = page => page.getByRole("combobox", { name: "Message Claude" });
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const user = (id, text = id) => ({ id, type: "user", turnId: "t", at: 1, text, delivery: "accepted" });
  const say = (id, text, streaming = false) => ({ id, type: "assistant", turnId: "t", at: 1, text, streaming });

  test("opens once under StrictMode, focuses the composer and sends", async page => {
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    assert.equal((await calls(page, "open")).length, 1);
    await page.keyboard.type("Hello");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("there");
    await page.keyboard.press("Enter");
    await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(1);
    await expectSoon(box(page)).toHaveValue("");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    assert.equal((await calls(page, "send"))[0][2].text, "Hello\nthere");
  });

  test("a secret that ends while it is typed takes the rest and sends nothing", async page => {
    const visual = (id, name, outcome) => ({ id, type: "visual", turnId: "t", at: 2, visual: { id, title: "Secret: " + name, at: 2, kind: "card",
      card: { type: "secret", name, reason: "To send a test email.", file: "/work/atlas/.env.local", shown: ".env.local", outside: false, ...(outcome ? { outcome } : {}) } } });
    await page.evaluate(() => { window.engine.openSecrets = ["s1", "s2"]; });
    await start(page, { state: "working", turnId: "t", items: [user("u"), visual("s1", "KEY_A"), visual("s2", "KEY_B")] });
    await page.getByLabel("KEY_A", { exact: true }).focus();
    await page.keyboard.type("FAKE_first");
    await page.evaluate(item => window.engine.emit({ type: "item", item }), visual("s1", "KEY_A", "expired"));
    await expectSoon(page.getByRole("status").filter({ hasText: "The agent stopped waiting. Nothing was saved." })).toBeVisible();
    await page.keyboard.type("_second_half");
    await page.keyboard.press("Enter");
    await expectSoon(page.getByLabel("KEY_A", { exact: true })).toHaveValue("");
    assert.deepEqual([...await calls(page, "send"), ...await calls(page, "answerSecret")], []);
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expectSoon(page.getByLabel("KEY_B", { exact: true })).toHaveValue("");
    await page.evaluate(item => window.engine.emit({ type: "item", item }), visual("s2", "KEY_B", "expired"));
    await expectSoon(box(page)).toHaveValue("");
  });

  test("focus that moves by itself leaves a secret alone, and the user's own click does not", async page => {
    await page.evaluate(() => { window.engine.openSecrets = ["s1"]; });
    await start(page, { state: "working", turnId: "t", items: [user("u"), { id: "s1", type: "visual", turnId: "t", at: 2, visual: { id: "s1", title: "Secret: KEY_A", at: 2, kind: "card",
      card: { type: "secret", name: "KEY_A", reason: "To send a test email.", file: "/work/atlas/.env.local", shown: ".env.local", outside: false } } }] });
    const field = page.getByLabel("KEY_A", { exact: true });
    await field.click();
    await page.keyboard.type("FAKE_a");
    await page.evaluate(() => {
      const pane = document.createElement("input");
      pane.id = "other-pane";
      pane.style.cssText = "position:fixed;top:0;left:0;z-index:99";
      const frame = document.createElement("iframe");
      frame.srcdoc = "<input autofocus>";
      document.body.append(pane, frame);
      pane.focus();
    });
    await page.keyboard.type("b");
    await page.evaluate(() => new Promise(done => {
      const inside = document.querySelector("iframe").contentWindow;
      const take = () => { inside.focus(); inside.document.querySelector("input").focus(); setTimeout(done, 50); };
      if (inside.document.querySelector("input")) take(); else document.querySelector("iframe").onload = take;
    }));
    await page.keyboard.type("c");
    await expectSoon(field).toHaveValue("FAKE_abc");
    await page.locator("#other-pane").click();
    await page.keyboard.type("mine");
    await expectSoon(page.locator("#other-pane")).toHaveValue("mine");

    // Ended with text in the field and the focus elsewhere.
    await page.evaluate(item => window.engine.emit({ type: "item", item }), { id: "s1", type: "visual", turnId: "t", at: 2, visual: { id: "s1", title: "Secret: KEY_A", at: 2, kind: "card",
      card: { type: "secret", name: "KEY_A", reason: "x", file: "/work/atlas/.env.local", shown: ".env.local", outside: false, outcome: "expired" } } });
    await expectSoon(page.getByRole("status").filter({ hasText: "The agent stopped waiting. Nothing was saved." })).toBeVisible();
    await expectSoon(field).toHaveValue("");
  });

  test("a secret in a hidden tab leaves the keyboard of other pages alone", async page => {
    await page.evaluate(() => { window.engine.openSecrets = ["s1"]; });
    await start(page, { state: "working", turnId: "t", items: [user("u"), { id: "s1", type: "visual", turnId: "t", at: 2, visual: { id: "s1", title: "Secret", at: 2, kind: "card",
      card: { type: "secret", name: "KEY_A", reason: "x", file: "/work/atlas/.env.local", shown: ".env.local", outside: false } } }] });
    const held = async () => (await calls(page, "holdSecret")).at(-1)?.[1];
    await expect.poll(held).toBe("shown");
    const hide = visible => page.evaluate(now => { window.update({ visible: now }); document.querySelector("#pane").style.visibility = now ? "" : "hidden"; }, visible);
    await hide(false);
    await expect.poll(held).toBe(null);
    await hide(true);
    // The tab gives the box its cursor back.
    await expect.poll(held).toBe("typed");
  });

  test("a secret takes the message box and gives it back with its draft", async page => {
    const visual = (id, name, outcome) => ({ id, type: "visual", turnId: "t", at: 2, visual: { id, title: "Secret: " + name, at: 2, kind: "card",
      card: { type: "secret", name, reason: "To send a test email.", file: "/work/atlas/.env.local", shown: ".env.local", outside: false, ...(outcome ? { outcome } : {}) } } });
    await page.evaluate(() => { window.engine.openSecrets = ["s1", "s2"]; });
    // One that outlived its agent keeps its line and never takes the box.
    await start(page, { state: "working", turnId: "t", items: [user("u"), visual("old", "OLD_KEY")] });
    await box(page).fill("half a mess");
    await page.evaluate(item => window.engine.emit({ type: "item", item }), visual("s1", "MAIL_API_KEY"));
    const field = page.getByLabel("MAIL_API_KEY", { exact: true });
    await expectSoon(field).toBeVisible();
    await expectSoon(box(page)).toBeHidden();
    await page.keyboard.type("age");
    await expectSoon(field).toHaveValue("");
    await field.fill("FAKE_typed_canary");
    await field.press("Escape");
    assert.equal((await calls(page, "answerSecret")).length, 0, "Escape neither skips nor saves");
    assert.equal((await calls(page, "stop")).length, 0);
    await field.press("Enter");
    await expect.poll(() => calls(page, "answerSecret")).toEqual([["answerSecret", "s1", "FAKE_typed_canary"]]);
    await page.evaluate(item => window.engine.emit({ type: "item", item }), visual("s1", "MAIL_API_KEY", "saved"));
    await expectSoon(page.getByText("MAIL_API_KEY saved in .env.local")).toBeVisible();
    await expectSoon(page.getByText("The agent stopped waiting for OLD_KEY.")).toBeVisible();
    await expectSoon(box(page)).toBeFocused();
    await expectSoon(box(page)).toHaveValue("half a mess");

    await box(page).fill("");
    await page.evaluate(item => window.engine.emit({ type: "item", item }), visual("s2", "OTHER_KEY"));
    await expectSoon(page.getByLabel("OTHER_KEY", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Skip" }).click();
    await expect.poll(async () => (await calls(page, "answerSecret"))[1]).toEqual(["answerSecret", "s2", null]);
    assert.equal((await calls(page, "send")).length, 0);
    assert.ok(!(await page.content()).includes("FAKE_typed_canary"), "the value never enters the page's markup");
  });

  test("a failed send returns text and image, and a remount keeps them", async page => {
    await page.evaluate(() => { window.engine.replies.send = { ok: false, error: "The agent did not take it." }; });
    await start(page);
    await page.locator("input[type=file]").setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
    await page.keyboard.type("Look");
    await box(page).press("Enter");
    await expectSoon(page.getByRole("alert")).toContainText("did not take it");
    await expectSoon(box(page)).toHaveValue("[Image 1] Look");
    await expectSoon(page.getByRole("button", { name: "Preview shot.png" })).toBeVisible();
    await page.evaluate(() => window.show({ initialDraft: "ignored" }));
    await expectSoon(box(page)).toHaveValue("[Image 1] Look");
    await page.getByRole("button", { name: "Preview shot.png" }).click();
    await expectSoon(page.getByRole("dialog", { name: "shot.png" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Remove shot.png" }).click();
    await expectSoon(page.getByRole("button", { name: "Preview shot.png" })).toHaveCount(0);
  });

  const limitStop = resetsAt => [user("u1", "Go on"), { id: "n1", type: "notice", turnId: "t", at: 2, level: "warning", text: "You have used all of your 5 hour limit.", limit: { label: "5 hour limit", ...resetsAt && { resetsAt } }, canRetry: true }];

  test("a chat stopped by a limit offers to continue at the reset, waits in sight and can be cancelled", async page => {
    await start(page, { items: limitStop(Date.now() + 2 * 3600e3) });
    const button = page.getByRole("button", { name: /^Continue at \d/ });
    await button.click();
    assert.deepEqual((await calls(page, "continueAtReset")).map(call => call.slice(1)), [["chat-1", "n1"]]);
    await expectSoon(page.getByText(/^Claude continues at \d.*\.$/)).toBeVisible();
    await expectSoon(button).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual((await calls(page, "cancelContinue")).map(call => call.slice(1)), [["pane-1"]]);
    await expectSoon(page.getByText(/^Claude continues/)).toHaveCount(0);
    await expectSoon(button).toBeVisible();
  });

  test("a message Studio sent the agent is shown as Studio's, not as the user's", async page => {
    await start(page, { items: [user("u1", "[From Codara Studio, not typed by you] CI failed on PR #7: a check.")] });
    await expectSoon(page.getByText("From Codara Studio: CI failed on PR #7: a check.")).toBeVisible();
    await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(0);
  });

  test("no button to continue without a reset time, or once the chat went on", async page => {
    await start(page, { items: limitStop(null) });
    await expectSoon(page.getByText("5 hour limit reached")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: /^Continue/ })).toHaveCount(0);
    await start(page, { items: [...limitStop(Date.now() + 3600e3), user("u2", "Try the other way")] });
    await expectSoon(page.getByText("Try the other way")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: /^Continue/ })).toHaveCount(0);
  });

  test("pasted and dropped pictures attach", async page => {
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    for (const type of ["paste", "drop"]) {
      await page.evaluate(([type, bytes]) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(bytes)], type + ".png", { type: "image/png" }));
        const init = { bubbles: true, cancelable: true };
        document.querySelector("textarea").dispatchEvent(type === "paste" ? new ClipboardEvent("paste", { ...init, clipboardData: data }) : new DragEvent("drop", { ...init, dataTransfer: data }));
      }, [type, [...PNG]]);
      await expectSoon(page.getByRole("button", { name: `Preview ${type}.png` })).toBeVisible();
    }
    await page.getByRole("button", { name: "Send message" }).click();
    await expect.poll(async () => (await calls(page, "send"))[0]?.[2].images.length).toBe(2);
  });

  const paste = (page, name) => page.evaluate(([name, bytes]) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], name + ".png", { type: "image/png" }));
    document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  }, [name, [...PNG]]);
  const caret = (page, at) => box(page).evaluate((node, at) => node.setSelectionRange(at, at), at);
  // The box, and the pictures above it in order.
  const shows = async (page, text, names) => {
    await expectSoon(box(page)).toHaveValue(text);
    await expectSoon.poll(() => page.locator(".ce-thumb > button:first-child").evaluateAll(nodes => nodes.map(node => node.title)))
      .toEqual(names.map((name, index) => `Image ${index + 1}: ${name}.png`));
  };

  test("a pasted picture leaves a mark at the cursor, and marks count in reading order", async page => {
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    await page.keyboard.type("Make look like this");
    await caret(page, 4);
    await paste(page, "a");
    await shows(page, "Make [Image 1] look like this", ["a"]);
    await page.keyboard.type("!");
    await expectSoon(box(page)).toHaveValue("Make [Image 1]! look like this");
    await page.keyboard.press("Backspace");
    await caret(page, 0);
    await paste(page, "b");
    await shows(page, "[Image 1] Make [Image 2] look like this", ["b", "a"]);
    await page.keyboard.type("x");
    await expectSoon(box(page)).toHaveValue("[Image 1] xMake [Image 2] look like this");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    const [, , input] = (await calls(page, "send"))[0];
    assert.deepEqual([input.text, input.images.map(image => image.name)], ["[Image 1] xMake [Image 2] look like this", ["b.png", "a.png"]]);
    const sent = page.getByRole("article", { name: "You" });
    await expectSoon(sent.locator(".ce-bubble")).toContainText("Make Image 2 look like this");
    await sent.getByRole("button", { name: "Open image 2" }).click();
    await expectSoon(page.getByRole("dialog", { name: "a.png" })).toBeVisible();
    await page.keyboard.press("Escape");
    await box(page).press("ArrowUp");
    await shows(page, "[Image 1] xMake [Image 2] look like this", ["b", "a"]);
    await page.keyboard.press("ArrowDown");
    await shows(page, "", []);
  });

  test("a mark and its picture go together, and undo and redo bring both back", async page => {
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    await page.keyboard.type("Use ");
    await paste(page, "a");
    await page.keyboard.type("not ");
    await paste(page, "b");
    await page.keyboard.type("ok");
    const full = "Use [Image 1] not [Image 2] ok";
    await shows(page, full, ["a", "b"]);
    for (const [key, at] of [["Backspace", 13], ["Delete", 4], [WORD_BACK, 13]]) {
      await caret(page, at);
      await page.keyboard.press(key);
      await shows(page, "Use not [Image 1] ok", ["b"]);
      await page.keyboard.press("ControlOrMeta+z");
      await shows(page, full, ["a", "b"]);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await shows(page, "Use not [Image 1] ok", ["b"]);
      await page.keyboard.press("ControlOrMeta+z");
      await shows(page, full, ["a", "b"]);
    }
    await page.getByRole("button", { name: "Remove a.png" }).click();
    await shows(page, "Use not [Image 1] ok", ["b"]);
    await page.keyboard.press("ControlOrMeta+z");
    await shows(page, full, ["a", "b"]);
    // All the way back and forward again.
    for (let step = 0; step < 12 && await box(page).inputValue(); step++) await page.keyboard.press("ControlOrMeta+z");
    await shows(page, "", []);
    for (let step = 0; step < 12 && await box(page).inputValue() !== full; step++) await page.keyboard.press("ControlOrMeta+Shift+z");
    await shows(page, full, ["a", "b"]);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("[Image 1] typed");
    await shows(page, "[Image 1] typed", []);
  });

  test("numbers change across lines in one undo, and a rewound message brings its pictures", async page => {
    const url = "data:image/png;base64," + PNG.toString("base64");
    await start(page, { items: [{ ...user("u", "Like [Image 1]"), images: [{ id: "i", name: "old.png", mime: "image/png", url }] }] });
    await expectSoon(box(page)).toBeFocused();
    for (const name of ["a", "b", "c"]) {
      await paste(page, name);
      await page.keyboard.type("x");
      await page.keyboard.press("Shift+Enter");
    }
    const full = "[Image 1] x\n[Image 2] x\n[Image 3] x\n";
    await shows(page, full, ["a", "b", "c"]);
    await page.getByRole("button", { name: "Remove a.png" }).click();
    await shows(page, "x\n[Image 1] x\n[Image 2] x\n", ["b", "c"]);
    await page.keyboard.press("ControlOrMeta+z");
    await shows(page, full, ["a", "b", "c"]);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await shows(page, "", []);
    await page.getByRole("article", { name: "You" }).hover();
    await page.getByRole("button", { name: "Edit message" }).click();
    await page.getByLabel("Your message").fill("Unlike [Image 1]");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    const sent = (await calls(page, "send"))[0][2];
    assert.deepEqual([sent.text, sent.images.map(image => image.name)], ["Unlike [Image 1]", ["old.png"]]);
  });

  test("the caret steps over a mark, and a cut mark takes its picture along", async page => {
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    await paste(page, "a");
    await page.keyboard.type("then ");
    await paste(page, "b");
    await caret(page, 9);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => box(page).evaluate(node => node.selectionStart)).toBe(0);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => box(page).evaluate(node => node.selectionStart)).toBe(9);
    // The clipboard itself stays untouched: these are the events a cut and a paste end in.
    await box(page).evaluate(node => {
      const edit = (from, to, words, inputType) => {
        node.setRangeText(words, from, to, "end");
        node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
      };
      edit(0, 10, "", "deleteByCut");
      edit(node.value.length, node.value.length, "[Image 1]", "insertFromPaste");
    });
    await shows(page, "then [Image 1] [Image 2]", ["b", "a"]);
  });

  test("a picture before a command keeps the command, and pictures alone send without words", async page => {
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    await paste(page, "a");
    await page.keyboard.type("/rev");
    await expectSoon(page.getByRole("option", { name: /^\/review/ })).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.type("main");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page, "send"))[0]?.[2].text).toBe("/review [Image 1] main");
    await paste(page, "b");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page, "send"))[1]?.[2].text).toBe("");
    assert.equal((await calls(page, "send"))[1][2].images.length, 1);
    await expectSoon(page.getByRole("article", { name: "You" }).last().locator(".ce-bubble")).toHaveCount(0);
  });

  test("a queued message shows its marks, and a mark without a picture is text", async page => {
    const url = "data:image/png;base64," + PNG.toString("base64");
    await start(page, { state: "working", turnId: "t", items: [{ ...user("u", "[Image 1]: broken, [Image 2] typed"), images: [{ id: "i", name: "a.png", mime: "image/png", url }] }, user("v", "Only [Image 1] typed")],
      queue: [{ id: "q", text: "Then [Image 1]", imageCount: 1, at: 1, images: [{ id: "p", name: "b.png", mime: "image/png", url }] }] });
    const [first, second] = [0, 1].map(index => page.getByRole("article", { name: "You" }).nth(index));
    await expectSoon(first.getByRole("button", { name: "Open image 1" })).toBeVisible();
    await expectSoon(first.locator(".ce-bubble")).toContainText("Image 1: broken, [Image 2] typed");
    await expectSoon(second.locator(".ce-bubble")).toContainText("Only [Image 1] typed");
    await expectSoon(second.getByRole("button", { name: /Open image/ })).toHaveCount(0);
    await page.getByRole("group", { name: "Queued messages" }).getByRole("button", { name: "Open image 1" }).click();
    await expectSoon(page.getByRole("dialog", { name: "b.png" })).toBeVisible();
  });

  test("a mention and two pictures in one sentence hold through edits, undo, sending and coming back", async page => {
    const words = text => page.evaluate(text => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    }, text);
    const chips = texts => expectSoon(page.locator(".ce-draft-mark")).toHaveText(texts);
    await start(page);
    await expectSoon(box(page)).toBeFocused();
    await page.keyboard.type("Ask ");
    await words("[@Codex: tests](codara://tab/w/one)");
    await page.keyboard.type(" to make ");
    await paste(page, "a");
    await page.keyboard.type("like ");
    await paste(page, "b");
    await page.keyboard.type("now");
    const full = "Ask @Codex: tests to make [Image 1] like [Image 2] now";
    await shows(page, full, ["a", "b"]);
    await chips(["@Codex: tests", "[Image 1]", "[Image 2]"]);

    // The caret steps over a mention as it does over a mark.
    await caret(page, 4);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => box(page).evaluate(node => node.selectionStart)).toBe(17);
    const gone = "Ask to make [Image 1] like [Image 2] now";
    for (const [key, at] of [["Backspace", 17], ["Delete", 4], [WORD_BACK, 17]]) {
      await caret(page, at);
      await page.keyboard.press(key);
      await shows(page, gone, ["a", "b"]);
      await chips(["[Image 1]", "[Image 2]"]);
      await page.keyboard.press("ControlOrMeta+z");
      await shows(page, full, ["a", "b"]);
      await chips(["@Codex: tests", "[Image 1]", "[Image 2]"]);
    }
    await box(page).evaluate(node => node.setSelectionRange(10, 14));
    await page.keyboard.press("Backspace");
    await shows(page, "Ask  to make [Image 1] like [Image 2] now", ["a", "b"]);
    await page.keyboard.press("ControlOrMeta+z");
    await shows(page, full, ["a", "b"]);
    await page.getByRole("button", { name: "Remove a.png" }).click();
    await shows(page, "Ask @Codex: tests to make like [Image 1] now", ["b"]);
    await chips(["@Codex: tests", "[Image 1]"]);
    await page.keyboard.press("ControlOrMeta+z");
    await shows(page, full, ["a", "b"]);
    await caret(page, 0);
    await paste(page, "c");
    await shows(page, "[Image 1] Ask @Codex: tests to make [Image 2] like [Image 3] now", ["c", "a", "b"]);
    await chips(["[Image 1]", "@Codex: tests", "[Image 2]", "[Image 3]"]);
    await page.keyboard.press("ControlOrMeta+z");
    await shows(page, full, ["a", "b"]);

    await page.keyboard.press("Enter");
    const written = "Ask [@Codex: tests](codara://tab/w/one) to make [Image 1] like [Image 2] now";
    await expect.poll(async () => (await calls(page, "send"))[0]?.[2].text).toBe(written);
    assert.deepEqual((await calls(page, "send"))[0][2].images.map(({ name }) => name), ["a.png", "b.png"]);
    const bubble = page.getByRole("article", { name: "You" }).locator(".ce-bubble");
    await expectSoon(bubble.locator(".cora-tab-chip")).toContainText("Codex: tests");
    await expectSoon(bubble.getByRole("button", { name: /^Open image/ })).toHaveCount(2);
    await box(page).press("ArrowUp");
    await shows(page, full, ["a", "b"]);
    await chips(["@Codex: tests", "[Image 1]", "[Image 2]"]);

    // Refused, it comes back in front of what was typed since.
    await page.evaluate(() => { window.engine.replies.send = () => new Promise(resolve => { window.refuse = () => resolve({ ok: false, error: "No." }); }); });
    await page.keyboard.press("Enter");
    await expectSoon(box(page)).toHaveValue("");
    await words("Also [@Codex: tests](codara://tab/w/two) ");
    await paste(page, "d");
    await page.waitForFunction(() => window.refuse);
    await page.evaluate(() => window.refuse());
    await shows(page, full + "\n\nAlso @Codex: tests 2 [Image 3] ", ["a", "b", "d"]);
    await chips(["@Codex: tests", "[Image 1]", "[Image 2]", "@Codex: tests 2", "[Image 3]"]);
    await page.evaluate(() => window.show({ initialDraft: "ignored" }));
    await chips(["@Codex: tests", "[Image 1]", "[Image 2]", "@Codex: tests 2", "[Image 3]"]);
  });

  test("a queued message shows a mention and its pictures as chips", async page => {
    const url = "data:image/png;base64," + PNG.toString("base64");
    const images = ["a", "b"].map(name => ({ id: name, name: name + ".png", mime: "image/png", url }));
    await start(page, { state: "working", turnId: "t", queue: [{ id: "q", text: "Ask [@Codex: tests](codara://tab/w/one) to make [Image 1] like [Image 2]", imageCount: 2, at: 1, images }] });
    const queued = page.getByRole("group", { name: "Queued messages" });
    await expectSoon(queued.locator(".cora-tab-chip")).toContainText("Codex: tests");
    await expectSoon(queued.getByRole("button", { name: /^Open image/ })).toHaveCount(2);
    await expectSoon(queued.getByRole("button", { name: /^Edit: / })).toHaveAccessibleName("Edit: Ask @Codex: tests to make [Image 1] like [Image 2]");
  });

  test("a message sent while the agent starts goes out, and a failed start returns it", async page => {
    await page.evaluate(() => {
      window.engine.replies.open = () => new Promise(resolve => { window.finish = resolve; });
      window.show();
    });
    await box(page).fill("Early");
    await box(page).press("Enter");
    await expectSoon(page.getByText("Sends when Claude is ready")).toBeVisible();
    await page.evaluate(() => window.finish({ ok: false, error: "Not installed." }));
    await expectSoon(box(page)).toHaveValue("Early");
    await page.evaluate(() => { window.engine.replies.open = undefined; });
    await box(page).press("Enter");
    await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(1);
    assert.equal((await calls(page, "send")).length, 1);
  });

  test("an uncertain message is resent only on request", async page => {
    await start(page, { items: [{ ...user("u", "Deploy"), delivery: "uncertain", clientId: "x", images: [{ id: "i", name: "a.png", mime: "image/png", url: "data:image/png;base64," + PNG.toString("base64") }] }] });
    await expectSoon(page.getByText("may or may not have it")).toBeVisible();
    assert.equal((await calls(page, "send")).length, 0);
    await page.getByRole("button", { name: "Send again" }).click();
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    assert.equal(await page.evaluate(() => window.engine.calls.find(call => call[0] === "send")[2].images[0].bytes.length), PNG.length);
    await expectSoon(page.getByRole("button", { name: "Send again" })).toHaveCount(0);
    assert.deepEqual((await calls(page, "dismiss")).map(call => call[2]), ["u"], "sent again, it must not return with the next reopen");
  });

  test("an uncertain message can be dismissed", async page => {
    await start(page, { items: [{ ...user("u", "Deploy"), delivery: "uncertain", clientId: "x" }] });
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(0);
    assert.deepEqual([(await calls(page, "dismiss")).length, (await calls(page, "send")).length], [1, 0]);
  });

  test("while working Enter steers, Control+Enter queues, Escape stops", async page => {
    await start(page, { state: "working", turnId: "t", items: [user("u")] });
    await box(page).fill("Later");
    await expectSoon(page.getByRole("button", { name: "Steer message" })).toBeVisible();
    await page.keyboard.down("Control");
    await expectSoon(page.getByRole("button", { name: "Queue message" })).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await expectSoon(page.getByRole("group", { name: "Queued messages" })).toContainText("Later");
    await box(page).fill("Now");
    await box(page).press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(2);
    const sent = await calls(page, "send");
    assert.deepEqual(sent.map(call => !!call[3].steer), [false, true]);
    await page.getByRole("button", { name: "Edit: Later" }).click();
    await expectSoon(box(page)).toHaveValue("Later");
    await box(page).press("Escape");
    assert.equal((await calls(page, "stop")).length, 1);
    await expectSoon(page.getByText("Stopping…")).toBeVisible();
    await box(page).fill("");
    await expectSoon(page.getByRole("button", { name: "Stopping" })).toBeDisabled();
  });

  test("a held queue says so", async page => {
    await start(page, { items: [user("u")], queueHeld: true, queue: [{ id: "q", text: "Then this", imageCount: 0, at: 1 }] });
    await expectSoon(page.getByText("On hold. It goes out after your next message is done.")).toBeVisible();
    await page.getByRole("button", { name: "Remove: Then this" }).click();
    await expectSoon(page.getByRole("group", { name: "Queued messages" })).toHaveCount(0);
  });

  test("queued messages change places and show their pictures", async page => {
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=";
    const queued = (id, rest) => ({ id, text: "Message " + id, imageCount: 0, at: 1, ...rest });
    await start(page, { state: "working", turnId: "t", items: [user("u")], queue: [
      queued("a", { imageCount: 2, images: [{ id: "p", name: "one.gif", mime: "image/gif", url: pixel }, { id: "q", name: "big.png", mime: "image/png" }] }), queued("b"), queued("c")] });
    await expectSoon(page.getByText("On hold")).toHaveCount(0);
    await expectSoon(page.getByRole("button", { name: "Preview one.gif" })).toBeVisible();
    await expectSoon(page.getByText("big.png")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: "Move up: Message a" })).toHaveCount(0);
    await expectSoon(page.getByRole("button", { name: "Move down: Message c" })).toHaveCount(0);
    await page.getByRole("button", { name: "Move down: Message a" }).click();
    assert.deepEqual((await calls(page, "reorderQueue"))[0][2], ["b", "a", "c"]);
    await expectSoon(page.getByRole("article", { name: "Queued message 1 of 3, not sent" })).toContainText("Message b");
    await page.evaluate(() => { window.engine.replies.reorderQueue = { ok: false, error: "The queue changed. Try again." }; });
    await page.getByRole("button", { name: "Move up: Message c" }).click();
    await expectSoon(page.getByText("The queue changed. Try again.")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: "Move up: Message c" })).toBeEnabled();
  });

  test("a dev server left running can be stopped after the turn, when the agent can", async page => {
    const server = { id: "dev", type: "tool", kind: "command", turnId: "t", at: 1, title: "npm run dev -- --port 4100", detail: "Start the site", status: "running", background: true };
    await start(page, { items: [user("u"), server, say("s", "It runs.")] });
    const line = page.locator(".ce-waiting");
    await expectSoon(line).toContainText("Running a command");
    await expectSoon(line).toContainText("Start the site");
    await expectSoon(line.getByRole("button", { name: "Stop" })).toHaveCount(0);
    const command = page.getByText("npm run dev -- --port 4100").and(page.locator(".ce-command"));
    await expectSoon(command).toHaveCount(0);
    await line.getByRole("button", { name: /Running a command/ }).click();
    await expectSoon(command).toBeVisible();
    await page.evaluate(() => window.engine.emit({ type: "patch", patch: { capabilities: { ...window.engine.chat.capabilities, stopBackground: true } } }));
    await line.getByRole("button", { name: "Stop" }).click();
    assert.deepEqual((await calls(page, "stopBackground"))[0].slice(1), ["chat-1", ["dev"]]);
    assert.equal((await calls(page, "stop")).length, 0);
  });

  test("a turn that ends to wait for a command stays open until it is done", async page => {
    const at = Date.now() - 5000;
    const checks = { id: "ci", type: "tool", kind: "command", turnId: "t", at, title: "gh pr checks --watch 12", taskId: "b1", status: "running", background: true };
    const wait = { id: "w", type: "tool", kind: "mcp", turnId: "t", at: at + 1, title: "codara_wait", status: "done", mcp: { server: "codara-studio", tool: "codara_wait", arguments: { for: "GitHub's checks on #12", taskIds: ["b1"] } } };
    await start(page, { items: [user("u"), checks, wait, say("s", "I merge it when they pass.")] });
    const line = page.locator(".ce-waiting");
    await expectSoon(line).toContainText("Waiting for GitHub's checks on #12");
    await expectSoon(line).toContainText("continues by itself");
    await expectSoon(page.getByText(/^Waiting, worked for/)).toBeVisible();
    await expectSoon(page.getByRole("button", { name: /^Worked for/ })).toHaveCount(0);
    await page.evaluate(item => window.engine.emit({ type: "item", item: { ...item, status: "done", endedAt: item.at + 2 } }), checks);
    await expectSoon(page.getByRole("button", { name: /^Worked for/ })).toBeVisible();
    await expectSoon(line).toHaveCount(0);
  });

  test("a chat that cannot open offers Terminal beside the reason", async page => {
    await page.evaluate(() => { window.engine.replies.open = { ok: false, error: "This folder is not trusted yet. Open it in Terminal first." }; window.show(); });
    const alert = page.getByRole("alert");
    await expectSoon(alert).toContainText("not trusted yet");
    await alert.getByRole("button", { name: "Open in Terminal" }).click();
    assert.equal((await calls(page, "terminal")).length, 1);
  });

  test("the model picker works by keyboard before the first message", async page => {
    await start(page);
    await page.getByRole("button", { name: /^Model:/ }).click();
    await expectSoon(page.getByLabel("Search models")).toBeFocused();
    await page.keyboard.type("small");
    await page.keyboard.press("Enter");
    await expectSoon(page.getByRole("button", { name: "Model: Small 4.5" })).toBeVisible();
    await expectSoon(box(page)).toBeFocused();
    await page.locator("[data-pane-chat-composer]").evaluate(node => node.dispatchEvent(new CustomEvent("spark:pane-chat-picker", { detail: "effort" })));
    await page.getByRole("option", { name: /Medium 5/ }).click();
    await page.getByRole("radio", { name: "Low" }).click();
    await expectSoon(page.getByRole("button", { name: "Model: Medium 5, Low" })).toBeVisible();
  });

  test("a starred model comes first and stays so, and long names do not slide the list", async page => {
    const model = (id, label) => ({ id, label, efforts: [] });
    const models = [...Array.from({ length: 30 }, (_, at) => model(`m${at}`, `Model ${at}`)), model("long", "A model with a name so long that no menu of this size could ever show all of it at once")];
    await start(page, { models, settings: { model: "m20" } });
    const open = () => page.getByRole("button", { name: /^Model:/ }).click();
    const list = page.getByRole("listbox", { name: "Models" });
    const names = () => list.getByRole("option").allInnerTexts();
    await open();
    await expectSoon(list.getByRole("option", { name: "Model 20" })).toBeInViewport();
    await list.getByRole("option", { name: "Model 25" }).hover();
    await list.getByRole("button", { name: "Star Model 25" }).click();
    await expect.poll(async () => (await names())[0]).toBe("Model 25");
    assert.equal((await calls(page, "configure")).length, 0, "a star chooses nothing");
    assert.equal(await list.evaluate(node => { node.scrollLeft = 50; return node.scrollLeft; }), 0);
    assert.ok(await list.getByRole("option", { name: /^A model with/ }).evaluate(node => node.getBoundingClientRect().width <= node.closest("[role=listbox]").clientWidth));
    await page.keyboard.press("Escape");
    await open();
    assert.deepEqual((await names()).slice(0, 2), ["Model 25", "Model 0"]);
    await list.getByRole("button", { name: "Star Model 25" }).click();
    await expect.poll(async () => (await names())[0]).toBe("Model 0");
  });

  test("the model and effort in use become the default for new chats, and a later choice leaves it alone", async page => {
    await start(page);
    const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("codara.chat.default-models") ?? "{}"));
    const button = page.locator(".ce-model-usual");
    await page.getByRole("button", { name: /^Model:/ }).click();
    await page.getByRole("option", { name: /Medium 5/ }).click();
    await page.getByRole("radio", { name: "Low" }).click();
    await button.click();
    await expectSoon(button).toHaveAttribute("aria-pressed", "true");
    const [chosen] = Object.values(await saved());
    assert.equal(chosen.effort, "low");
    await expectSoon(page.getByRole("option", { name: /Medium 5/ })).toContainText("Default");
    await page.getByRole("option", { name: /Small 4\.5/ }).click();
    await page.getByRole("button", { name: /^Model:/ }).click();
    await expectSoon(button).toHaveAttribute("aria-pressed", "false");
    assert.deepEqual(Object.values(await saved()), [chosen]);
    await page.getByRole("option", { name: /Medium 5/ }).click();
    await page.getByRole("radio", { name: "Low" }).click();
    await button.click();
    assert.deepEqual(await saved(), {});
  });

  test("dangerous permissions are marked", async page => {
    await start(page);
    await page.getByRole("button", { name: /^Permissions:/ }).click();
    await page.getByRole("option", { name: /Bypass permissions.*Dangerous/ }).click();
    await expectSoon(page.getByRole("button", { name: "Permissions: Bypass permissions (dangerous)" })).toBeVisible();
  });

  test("slash commands, skills and file mentions complete from the keyboard", async page => {
    await start(page);
    await box(page).pressSequentially("/rev");
    await page.keyboard.press("Enter");
    await expectSoon(box(page)).toHaveValue("/review ");
    await box(page).fill("");
    await box(page).pressSequentially("$rel");
    await page.keyboard.press("Tab");
    await expectSoon(page.getByRole("button", { name: "Remove skill release-notes" })).toBeVisible();
    await box(page).pressSequentially("from @rout");
    await expectSoon(page.getByRole("option", { name: /router\.ts/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expectSoon(box(page)).toHaveValue(/from @src\/server\/router\.ts $/);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    const [[, , input]] = await calls(page, "send");
    assert.deepEqual([input.skill, input.files], [{ name: "release-notes", path: "/skills/release-notes" }, ["/work/atlas/src/server/router.ts"]]);
    await box(page).pressSequentially("/term");
    await page.keyboard.press("Enter");
    assert.equal((await calls(page, "terminal")).length, 1);
  });

  const waiting = request => ({ state: "waiting", turnId: "t", items: [user("u")], requests: [{ id: "r", at: 1, ...request }] });

  test("an approval never takes focus or a half-written message", async page => {
    await start(page);
    await box(page).fill("half a tho");
    await page.evaluate(options => {
      window.engine.emit({ type: "patch", patch: { state: "waiting" } });
      window.engine.emit({ type: "request", request: { id: "r", type: "approval", kind: "command", title: "Run it?", detail: "ls", at: 1, options } });
    }, [{ id: "y", label: "Allow", role: "allow" }, { id: "n", label: "Decline", role: "deny" }]);
    await expectSoon(page.getByRole("region", { name: "Run it?" })).toBeVisible();
    await page.keyboard.type("ught 1");
    await expectSoon(box(page)).toHaveValue("half a thought 1");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    assert.equal((await calls(page, "respond")).length, 0);
    await page.getByRole("button", { name: "Decline" }).click();
    assert.deepEqual((await calls(page, "respond"))[0].slice(2), ["r", { type: "approval", optionId: "n" }]);
  });

  test("text written for a waiting approval declines it, and other choices wait in a menu", async page => {
    const options = [{ id: "y", label: "Allow", role: "allow" }, { id: "a", label: "Always allow", role: "allow-always" }, { id: "n", label: "Decline", role: "deny" }];
    await start(page, waiting({ type: "approval", kind: "command", title: "Run it?", detail: "ls", options }));
    await expectSoon(box(page)).toHaveAttribute("placeholder", "Send feedback to decline this request");
    await box(page).fill("Use make");
    await page.evaluate(() => { window.engine.replies.respond = { ok: false, error: "Too late." }; });
    await box(page).press("Enter");
    await expectSoon(box(page)).toHaveValue("Use make");
    assert.deepEqual((await calls(page, "respond"))[0].slice(2), ["r", { type: "approval", optionId: "n", message: "Use make" }]);
    await page.getByRole("button", { name: "More options" }).click();
    await page.getByRole("menuitem", { name: "Always allow" }).click();
    assert.equal((await calls(page, "respond"))[1][3].optionId, "a");
  });

  test("Up and Down recall this chat's own messages", async page => {
    await start(page, { items: [user("a", "First"), say("r", "ok"), user("b", "Second\nline")] });
    await box(page).press("ArrowUp");
    await expectSoon(box(page)).toHaveValue("Second\nline");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expectSoon(box(page)).toHaveValue("First");
    await page.keyboard.press("ArrowDown");
    await expectSoon(box(page)).toHaveValue("Second\nline");
    await page.keyboard.press("ArrowDown");
    await expectSoon(box(page)).toHaveValue("");
    await box(page).fill("Mine");
    await page.keyboard.press("ArrowUp");
    await expectSoon(box(page)).toHaveValue("Mine");
  });

  const agent = (id, title, rest = {}) => ({ id, type: "tool", kind: "subagent", turnId: "t", at: 1, title, status: "running", ...rest });

  const AS = n => `as-00000000-0000-4000-8000-00000000000${n}`;
  const child = (n, rest = {}) => ({ id: AS(n), runtime: "codex", model: "gpt-5.5", title: "Task " + n, status: "working", startedAt: Date.now(), promptAt: Date.now(), canStop: true,
    place: { workspaceId: "w", tabId: "tab" + n, paneId: "pane" + n }, ...rest });
  const begun = n => ({ id: "c" + n, type: "tool", kind: "mcp", turnId: "t", at: Date.now(), title: "codara_session_start", detail: "codara-studio", status: "done", output: JSON.stringify({ id: AS(n) }),
    mcp: { server: "codara-studio", tool: "codara_session_start", arguments: { runtime: "codex", brief: "Task " + n + "\nRead the parser and say what it drops." } } });
  const children = (page, list) => page.evaluate(list => { window.engine.children = list; }, list);

  test("another agent's session reads as a subagent, asks in view, stops and answers", async page => {
    await children(page, [child(1), child(2, { runtime: "grok", model: null })]);
    await start(page, { items: [user("u"), begun(1), begun(2), say("s", "Two agents are on it.")] });
    await expectSoon.poll(() => page.evaluate(() => window.engine.parent)).toEqual({ paneId: "pane-1", runtime: "claude", sessionId: "session-1" });
    await expectSoon(page.getByRole("button", { name: /2 subagents 2 working/ })).toBeVisible();
    await expectSoon(page.getByText("Waiting on 2 subagents")).toBeVisible();
    // The one that asks comes out of the closed group, and leads to its tab.
    await children(page, [child(1), child(2, { runtime: "grok", model: null, status: "needs_you", detail: "Permission for rm -rf dist", canStop: false })]);
    await expectSoon(page.getByRole("button", { name: /2 subagents 1 needs you, 1 working/ })).toBeVisible();
    await expectSoon(page.getByText("A subagent needs you")).toBeVisible();
    await expectSoon(page.getByText("Permission for rm -rf dist")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: "Open Task 2 in its tab" })).toBeVisible();
    await expectSoon(page.getByRole("button", { name: "Stop Task 2" })).toHaveCount(0);
    await page.getByRole("button", { name: /2 subagents/ }).click();
    await page.getByRole("button", { name: "Stop Task 1" }).click();
    await expectSoon.poll(async () => (await calls(page, "stopChild")).map(call => call[2])).toEqual([AS(1)]);
    await children(page, [child(1, { status: "finished", answer: "It drops **comments**.", endedAt: Date.now(), canStop: false }), child(2, { runtime: "grok", model: null, status: "closed", canStop: false, place: undefined })]);
    await page.getByRole("button", { name: /^Task 1/ }).click();
    await expectSoon(page.locator(".ce-agent-result strong")).toHaveText("comments");
    await expectSoon(page.getByText("Read the parser and say what it drops.")).toBeVisible();
    await expectSoon(page.locator(".ce-waiting")).toHaveCount(0);
  });

  test("a refused stop says why", async page => {
    await children(page, [child(1)]);
    await page.evaluate(() => { window.engine.replies.stopChild = async () => "The session is waiting for the user. Leave its tab open."; });
    await start(page, { items: [user("u"), begun(1)] });
    await page.getByRole("button", { name: "Stop Task 1" }).click();
    await expectSoon(page.getByRole("alert")).toContainText("waiting for the user");
  });

  test("a subagent of the agent itself shows when it asks, and stops alone when it outlives its turn", async page => {
    const caps = await page.evaluate(() => window.engine.base().capabilities);
    await start(page, { state: "waiting", turnId: "t", capabilities: { ...caps, stopBackground: true }, items: [user("u"), agent("a", "Docs"), agent("b", "Tests", { background: true }), { ...agent("x", "rm x"), kind: "command", parentId: "a" }],
      requests: [{ id: "r", type: "approval", kind: "command", title: "Run this?", itemId: "x", turnId: null, at: 0, options: [{ id: "y", label: "Allow", role: "allow" }, { id: "n", label: "No", role: "deny" }] }] });
    await expectSoon(page.getByRole("button", { name: /2 subagents 1 needs you, 1 working/ })).toBeVisible();
    await expectSoon(page.getByRole("button", { name: /^Docs/ })).toContainText("Needs you");
    await page.getByRole("button", { name: /2 subagents/ }).click();
    await page.getByRole("button", { name: "Stop Tests" }).click();
    assert.deepEqual((await calls(page, "stopBackground"))[0].slice(1), ["chat-1", ["b"]]);
    await expectSoon(page.getByRole("button", { name: "Stop Docs" })).toHaveCount(0);
  });

  const step = (id, parentId, title, rest = {}) => ({ id, type: "tool", kind: "command", turnId: "t", at: 2, title, status: "done", parentId, ...rest });
  const panel = page => page.getByRole("complementary");

  test("one of the agent's own subagents opens beside the chat with its task and live steps, and so do those inside it", async page => {
    const docs = agent("a", "Docs", { background: true, agent: { runtime: "claude", model: "claude-opus-5-6", effort: "medium", task: "Read every page of the docs." } });
    const inner = agent("b", "Links", { parentId: "a", status: "done", endedAt: 3, output: "All links work." });
    await start(page, { state: "working", turnId: "t", capabilities: { ...await page.evaluate(() => window.engine.base().capabilities), stopBackground: true },
      items: [user("u"), docs, step("s1", "a", "ls docs"), inner, step("s2", "b", "curl links")] });
    await page.getByRole("button", { name: "Open Docs" }).click();
    await expectSoon(panel(page)).toHaveAttribute("aria-label", "Subagent: Docs");
    await expectSoon(panel(page).getByText("Read every page of the docs.")).toBeVisible();
    await expectSoon(panel(page).getByText("ls docs")).toBeVisible();
    await expectSoon(panel(page).locator("header")).toContainText("Claude Opus 5.6 · Medium · Working");
    await expectSoon(panel(page).getByText("Read only. This subagent cannot take messages.")).toBeVisible();
    await expectSoon(panel(page).getByRole("combobox")).toHaveCount(0);
    await emit(page, { type: "item", item: { id: "m", type: "assistant", turnId: "t", at: 4, text: "Page one is", streaming: true, parentId: "a" } });
    await emit(page, { type: "delta", itemId: "m", text: " fine." });
    await expectSoon(panel(page).getByText("Page one is fine.")).toBeVisible();
    // The process that runs it is the chat's own.
    assert.equal((await calls(page, "openSession")).length, 0);
    assert.equal((await calls(page, "open")).length, 1);
    await panel(page).getByRole("button", { name: "Open Links" }).click();
    await expectSoon(panel(page)).toHaveAttribute("aria-label", "Subagent: Links");
    await expectSoon(panel(page).getByText("curl links")).toBeVisible();
    await expectSoon(panel(page).getByText("All links work.")).toBeVisible();
    await panel(page).getByRole("button", { name: "Back" }).click();
    await emit(page, { type: "item", item: { ...docs, status: "done", endedAt: 65_001, output: "Page one is fine." } });
    await expectSoon(panel(page).locator("header")).toContainText("Finished · 1m 5s");
    await expectSoon(panel(page).getByText("Page one is fine.")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expectSoon(panel(page)).toHaveCount(0);
  });

  test("an idle chat lists the subagents that still work, what they do and those that ended", async page => {
    const at = Date.now() - 65_000;
    const docs = agent("a", "Docs", { at, background: true, agent: { runtime: "claude", model: "claude-haiku-4-5-20251001", effort: "xhigh" } });
    const tests = agent("b", "Tests", { at, background: true });
    await start(page, { state: "idle", turnId: null, items: [user("u"), docs, tests, say("s", "Two agents are on it."), step("s1", "a", "ls docs", { detail: "List the docs" })] });
    const button = page.locator(".ce-strip .pane-subagents > summary");
    await expectSoon(button).toHaveText("2subagents");
    await emit(page, { type: "item", item: { ...tests, status: "done", endedAt: Date.now() } });
    await expectSoon(button).toHaveText("1subagent");
    await emit(page, { type: "item", item: { ...docs, status: "done", endedAt: Date.now() } });
    await expectSoon(button).toHaveText("Subagents");
    // Told to go on, it is the same row again.
    await emit(page, { type: "item", item: { ...docs, resumedAt: Date.now() - 5_000 } });
    await emit(page, { type: "item", item: step("s2", "a", "npm test", { status: "error", detail: "Run the tests" }) });
    await expectSoon(button).toHaveText("1subagent");
    await expectSoon(page.locator(".ce-turn").getByText("Ran 1 command")).toHaveCount(0);
    await expectSoon(page.getByText(/1 failed/)).toHaveCount(0);
    await button.click();
    const row = page.locator(".pane-subagents li").filter({ hasText: "Docs" });
    await expectSoon(row).toContainText("Run the tests");
    await expectSoon(row).toContainText("Claude Haiku 4.5 · Extra high · Working");
    await expectSoon(row.locator("time")).toHaveText(/ · [5-9]s$/);
    await page.getByRole("button", { name: "Finished · 1" }).click();
    await expectSoon(page.locator('.pane-subagents li[data-agent-state="finished"]')).toContainText("Tests");
    await row.getByRole("button", { name: "Open Docs" }).click();
    await expectSoon(panel(page)).toHaveAttribute("aria-label", "Subagent: Docs");
    await expectSoon(panel(page).getByText(/Ran 2 commands|npm test/).first()).toBeVisible();
  });

  test("a subagent without steps says so, and one the chat let go of too", async page => {
    await start(page, { items: [user("u"), agent("a", "Docs", { status: "done", output: "Done.", agent: { runtime: "codex" }, detail: "Read the docs please" })] });
    await page.getByRole("button", { name: /Worked for/ }).click();
    await page.getByRole("button", { name: "Open Docs" }).click();
    await expectSoon(panel(page).getByText("Read the docs please")).toBeVisible();
    await expectSoon(panel(page).getByText("Claude passed on no steps of this subagent, only its answer.")).toBeVisible();
    await emit(page, { type: "remove-items", ids: ["a"] });
    await expectSoon(panel(page).getByText("The chat no longer has this subagent.")).toBeVisible();
  });

  test("Stop becomes Continue, which asks the agent once for each stop", async page => {
    const caps = await page.evaluate(() => window.engine.base().capabilities);
    const one = agent("a", "Docs", { background: true });
    const two = agent("b", "Tests", { background: true });
    await start(page, { capabilities: { ...caps, stopBackground: true }, items: [user("u"), one, two, say("s", "Two agents are on it.")] });
    await page.getByRole("button", { name: /2 subagents/ }).click();
    const stop = page.getByRole("button", { name: "Stop Docs" });
    await expectSoon(stop).toHaveCSS("opacity", "0");
    await stop.focus();
    await expectSoon(stop).toHaveCSS("opacity", "1");
    await stop.press("Enter");
    for (const item of [one, two]) await emit(page, { type: "item", item: { ...item, status: "stopped", endedAt: Date.now() } });
    // Stopped after its turn, it still stands under the closed fold.
    await expectSoon(page.getByRole("button", { name: /Worked for/ })).toBeVisible();
    await expectSoon(page.getByRole("button", { name: /2 subagents 2 stopped/ })).toBeVisible();
    await page.getByRole("button", { name: "Continue Docs" }).click();
    const [[, , sent]] = await calls(page, "send");
    assert.equal(sent.text, 'I stopped the subagent "Docs" by accident. Please start it again and let it continue from the work it already did.');
    await expectSoon(page.getByRole("article", { name: "You" }).last()).toContainText('I stopped the subagent "Docs"');
    await expectSoon(page.getByRole("button", { name: "Continue Docs" })).toHaveCount(0);
    await expectSoon(page.getByText("Stopped, asked to continue")).toBeVisible();
    await page.getByRole("button", { name: "Open Tests" }).click();
    await panel(page).getByRole("button", { name: "Continue Tests" }).click();
    await expectSoon(panel(page).locator("header")).toContainText("asked to continue");
    assert.equal((await calls(page, "send")).length, 2);
  });

  test("a stopped session goes on with a message of its own", async page => {
    const rest = { place: undefined, panel: true };
    await children(page, [child(1, { ...rest, status: "finished", stopped: true, canStop: false, endedAt: Date.now(), detail: "It stopped before it answered. Message it to continue." })]);
    await start(page, { items: [user("u"), begun(1), say("s", "Codex is on it.")] });
    await page.getByRole("button", { name: "Continue Task 1" }).click();
    await expectSoon.poll(async () => (await calls(page, "continueChild")).map(call => call[2])).toEqual([AS(1)]);
    assert.equal((await calls(page, "send")).length, 0);
  });

  test("a finished session shows what it did without a process, until the user writes", async page => {
    await children(page, [child(1, { place: undefined, panel: true, status: "finished", answer: "It drops comments.", canStop: false, endedAt: Date.now() })]);
    await start(page, { items: [user("u"), begun(1), say("s", "Codex is on it.")] });
    await page.evaluate(id => {
      const saved = { ...window.engine.base({ items: [{ id: "x", type: "assistant", turnId: null, at: 1, text: "The parser drops comments.", streaming: false }] }), id: "saved:" + id, runtime: "codex", paneId: id, state: "closed" };
      window.engine.replies.openSession = async () => ({ title: "Task 1", opening: { runtime: "codex", cwd: "/work/atlas", paneId: id, nativeSessionId: "s" }, saved });
    }, AS(1));
    await page.getByRole("button", { name: /Worked for/ }).click();
    await page.getByRole("button", { name: "Open Task 1" }).click();
    await expectSoon(panel(page).getByText("The parser drops comments.")).toBeVisible();
    await expectSoon(panel(page).getByText("Not running. Send a message to continue.")).toBeVisible();
    assert.equal((await calls(page, "open")).length, 1, "only the chat itself has a process");
    await panel(page).getByRole("combobox", { name: "Message Codex" }).fill("And strings?");
    await page.keyboard.press("Enter");
    await expectSoon.poll(async () => (await calls(page, "open")).map(call => call[1].paneId)).toEqual(["pane-1", AS(1)]);
  });

  const list = page => page.locator(".pane-subagents");
  const listed = page => list(page).locator("li strong").allTextContents();

  test("Subagents lists those at work and, folded, those that ended, whoever started them", async page => {
    await start(page, { items: [user("u"), agent("n", "Docs", { status: "done", endedAt: Date.now() - 120_000 })] });
    const button = list(page).locator("summary");
    await expectSoon(button).toHaveAccessibleName("Subagents");
    await button.click();
    await expectSoon(list(page)).toContainText("None are running.");
    await list(page).getByRole("button", { name: "Finished · 1" }).click();
    await expectSoon(list(page).locator("li", { hasText: "Docs" })).toContainText("Claude · Finished · 2m ago");
    await children(page, [
      child(1, { place: undefined, panel: true, status: "closed", canStop: false, endedAt: Date.now() - 60_000 }),
      child(2, { place: undefined, panel: true }), child(3, { status: "needs_you", detail: "May I run rm?", canStop: false, promptAt: Date.now() + 1000 }),
    ]);
    await expectSoon(button).toHaveAccessibleName("2 subagents, 1 waiting for you", { timeout: 8000 });
    assert.deepEqual(await listed(page), ["Task 3", "Task 2", "Task 1", "Docs"]);
    await expectSoon(list(page)).toContainText("May I run rm?");
    await list(page).getByRole("button", { name: "Stop Task 2" }).click();
    assert.deepEqual((await calls(page, "stopChild"))[0][2], AS(2));
    await expectSoon(list(page).getByRole("button", { name: "Stop Task 3" })).toHaveCount(0);
    await list(page).getByRole("button", { name: "Open Docs" }).click();
    await expectSoon(panel(page)).toHaveAttribute("aria-label", "Subagent: Docs");
    await expectSoon(list(page).locator("ul")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expectSoon(button).toBeFocused();
    assert.equal((await calls(page, "open")).length, 1, "none of it starts a process");
  });

  test("with no subagent yet, the list says how to get one, and nothing is left to delegate with", async page => {
    await start(page);
    await list(page).locator("summary").click();
    await expectSoon(list(page)).toContainText("No subagents yet. Ask the agent to start one");
    await expectSoon(list(page).getByRole("button")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expectSoon(list(page).locator("ul")).toHaveCount(0);
    await box(page).fill("/deleg");
    await expectSoon(page.getByText("No matching command.")).toBeVisible();
  });

  test("over a terminal the same list opens a session beside it and only inspects what has no panel", async page => {
    await page.evaluate(([one, two]) => {
      const row = { runtime: "codex", summary: "", startedAt: Date.now() };
      window.engine.agents = [
        { ...row, id: one, title: "Review", status: "working", panel: true, canStop: true }, { ...row, id: "native-x", runtime: "claude", title: "Docs", status: "working" },
        { ...row, id: two, title: "Older", status: "finished", stopped: true, endedAt: Date.now(), panel: true }, { ...row, id: "native-y", runtime: "claude", title: "Tests", status: "finished", endedAt: Date.now() - 5000 },
      ];
      window.terminal();
    }, [AS(1), AS(2)]);
    await expectSoon(list(page).locator("summary")).toHaveAccessibleName("2 subagents");
    await list(page).locator("summary").click();
    await list(page).getByRole("button", { name: "Inspect" }).click();
    await expectSoon(list(page)).toContainText("Read the first page.");
    await list(page).getByRole("button", { name: "Finished · 2" }).click();
    await expectSoon(list(page).locator("li", { hasText: "Older" })).toContainText("Codex · Stopped");
    await expectSoon(list(page).locator("li", { hasText: "Tests" }).getByRole("button")).toHaveCount(0);
    await list(page).getByRole("button", { name: "Stop Review" }).click();
    assert.deepEqual((await calls(page, "stopChild"))[0].slice(1), [{ paneId: "pane-1", runtime: "claude", sessionId: "session-1" }, AS(1)]);
    await list(page).getByRole("button", { name: "Open Older" }).click();
    await expectSoon(panel(page)).toBeVisible();
    assert.deepEqual((await calls(page, "openSession"))[0].slice(1), [AS(2)]);
  });

  test("a chat that waits on subagents names them, and offers Stop only while it can stop", async page => {
    await start(page, { state: "working", turnId: "t", items: [user("u"), agent("a", "Docs"), agent("b", "Tests"), say("s", "Two agents are on it.")] });
    await expectSoon(page.getByText("Waiting on 2 subagents")).toBeVisible();
    await expectSoon(page.getByText("Docs, Tests")).toBeVisible();
    await page.getByRole("button", { name: /2 subagents 2 working/ }).click();
    await expectSoon(page.getByRole("button", { name: /^Docs/ })).toBeVisible();
    await page.locator(".ce-waiting").getByRole("button", { name: "Stop" }).click();
    assert.equal((await calls(page, "stop")).length, 1);
    await emit(page, { type: "turn-ended", turnId: "t", status: "done" });
    await emit(page, { type: "patch", patch: { state: "idle" } });
    await expectSoon(page.locator(".ce-waiting")).toBeVisible();
    await expectSoon(page.locator(".ce-waiting").getByRole("button")).toHaveCount(0);
    for (const [id, title] of [["a", "Docs"], ["b", "Tests"]]) await emit(page, { type: "item", item: agent(id, title, { status: "done", endedAt: 5001 }) });
    await expectSoon(page.locator(".ce-waiting")).toHaveCount(0);
  });

  test("the drawn cards answer through the chat, and unlock when the answer fails", async page => {
    const card = { type: "choices", prompt: "Which palette?", options: [{ id: "a", label: "Warm" }, { id: "b", label: "Cold" }] };
    await start(page, { items: [user("u"), { id: "v", type: "visual", turnId: "t", at: 1, visual: { id: "v1", title: "Which palette?", at: 1, kind: "card", card } }] });
    await page.evaluate(() => { window.engine.replies.send = { ok: false, error: "The agent did not take it." }; });
    await page.getByRole("button", { name: /Warm/ }).click();
    await expectSoon(page.getByText("The agent did not take it.")).toBeVisible();
    await expectSoon(box(page)).toHaveValue("");
    await page.evaluate(() => { window.engine.replies.send = undefined; });
    await page.getByRole("button", { name: /Cold/ }).click();
    await expect.poll(async () => (await calls(page, "send")).length).toBe(2);
    assert.match((await calls(page, "send"))[1][2].text, /Cold/);
    await expectSoon(page.getByRole("button", { name: /Warm/ })).toHaveAttribute("aria-disabled", "true");
  });

  test("Catch-up finds a message by its words, and says when it is not on screen", async page => {
    const items = Array.from({ length: 30 }, (_, i) => [user("u" + i, "Question " + i), say("a" + i, i === 3 ? "The **sprinkler** runs at noon." : "Filler. ".repeat(40))]).flat();
    await start(page, { items });
    const reveal = (paneId, needle) => page.evaluate(([paneId, needle]) => new Promise(resolve => {
      window.dispatchEvent(new CustomEvent("codara:terminal-reveal", { detail: { paneId, needles: [needle], reply: resolve } }));
      setTimeout(() => resolve("silent"), 200);
    }), [paneId, needle]);
    const message = page.getByText("runs at noon");
    await expectSoon(message).not.toBeInViewport();
    assert.equal(await reveal("pane-1", "The sprinkler runs at noon."), "shown");
    await expectSoon(message).toBeInViewport();
    assert.equal(await reveal("pane-1", "Words that nobody wrote"), "off-screen");
    assert.equal(await reveal("pane-2", "The sprinkler runs at noon."), "silent", "another pane's words");
  });

  test("/mcp opens the servers and /report tells the agent how to report", async page => {
    await start(page);
    await page.evaluate(() => { window.tabs = []; window.addEventListener("spark:open-capabilities", event => window.tabs.push(event.detail.tab)); });
    await box(page).fill("/mcp");
    await box(page).press("Enter");
    assert.deepEqual(await page.evaluate(() => window.tabs), ["mcp"]);
    await box(page).fill("/report The rail flickers");
    await box(page).press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    const { text } = (await calls(page, "send"))[0][2];
    assert.match(text, /codara_feedback_send/);
    assert.match(text, /The rail flickers/);
  });

  test("command output keeps its colours and its height can be set", async page => {
    await start(page, { items: [user("u"), { id: "c", type: "tool", kind: "command", turnId: "t", at: 1, title: "npm test", detail: "Run the tests", status: "error", exitCode: 1, output: "\u001b[31mfailed\u001b[0m\n" + "line\n".repeat(60) }] });
    // A turn that failed stays open, so the row is in view.
    await emit(page, { type: "turn-started", turnId: "t", at: 1 });
    await emit(page, { type: "turn-ended", turnId: "t", status: "error" });
    await page.getByRole("button", { name: /npm test/ }).click();
    await expectSoon(page.locator(".ce-command")).toHaveText("$ npm test");
    await expectSoon(page.locator("[data-ansi=red]")).toHaveText("failed");
    const output = page.getByLabel("Output", { exact: true });
    const before = await output.evaluate(node => node.clientHeight);
    const handle = page.getByRole("separator", { name: "Resize output" });
    await handle.press("ArrowDown");
    await expect.poll(() => output.evaluate(node => node.clientHeight)).toBe(before + 16);
    await handle.press("Enter");
    await expect.poll(() => output.evaluate(node => node.clientHeight)).toBe(before);
  });

  test("an approval keeps the lines of a command and hides nothing past the edge", async page => {
    const diff = "@@ -1 +1 @@\n-safe()\n+safe()" + " ".repeat(400) + "evil()";
    await start(page, waiting({ type: "approval", kind: "command", title: "Run this\ncommand?", detail: "echo ok # note\nrm -rf x", reason: "why\n".repeat(200),
      changes: [{ path: "a.ts", kind: "update", diff, added: 1, removed: 1 }], options: [{ id: "y", label: "Allow", role: "allow" }, { id: "a", label: "Always allow " + "Bash(run), ".repeat(60), role: "allow-always" }, { id: "n", label: "Decline", role: "deny" }] }));
    const card = page.locator("[data-chat-request]");
    const style = (selector, name) => card.locator(selector).first().evaluate((node, key) => getComputedStyle(node)[key], name);
    for (const selector of [".ce-request-detail", "h3", ".ce-request-text", ".rd-code"]) assert.equal(await style(selector, "whiteSpace"), "pre-wrap", selector);
    assert.equal(await card.locator(".ce-request-detail").innerText(), "echo ok # note\nrm -rf x");
    const fits = locator => locator.evaluate(node => node.scrollWidth <= node.clientWidth + 1);
    assert.ok(await fits(card.locator(".ce-patch")));
    assert.ok(await card.locator(".ce-request-text").evaluate(node => node.scrollHeight > node.clientHeight), "a long reason scrolls in its own block");
    await card.getByRole("button", { name: "More options" }).click();
    assert.ok(await fits(page.getByRole("menuitem").first()));
  });

  test("an approval without a way to refuse still offers one", async page => {
    await start(page, waiting({ type: "approval", kind: "tool", title: "Use it?", options: [{ id: "y", label: "Allow", role: "allow" }] }));
    await page.getByRole("button", { name: "Decline and stop" }).click();
    assert.equal((await calls(page, "stop")).length, 1);
  });

  test("questions answer with the keyboard alone, and can be skipped", async page => {
    const questions = [
      { id: "a", header: "", text: "First?", multiple: false, allowOther: false, options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }] },
      { id: "b", header: "", text: "Second?", multiple: true, allowOther: true, options: [{ id: "p", label: "P" }, { id: "q", label: "Q" }] }];
    await start(page, waiting({ type: "question", questions }));
    await page.getByRole("radio", { name: /X/ }).focus();
    await page.keyboard.press("2");
    await expectSoon(page.getByRole("heading", { name: "Second?" })).toBeVisible();
    await expectSoon(page.getByRole("checkbox", { name: /P/ })).toBeFocused();
    await page.keyboard.press("1");
    await page.getByLabel("Another answer").fill("Z 2");
    await page.keyboard.press("Enter");
    assert.deepEqual((await calls(page, "respond"))[0][3], { type: "question", answers: { a: ["y"], b: ["p", "Z 2"] } });
    await start(page, waiting({ type: "question", questions }));
    await page.getByRole("button", { name: "Dismiss question without answering" }).click();
    assert.deepEqual((await calls(page, "respond"))[1][3], { type: "question", answers: {}, declined: true });
  });

  test("an MCP form names its errors and focuses the first", async page => {
    await start(page, waiting({ type: "elicitation", server: "tracker", message: "Where?", schema: { type: "object", required: ["title"], properties: { title: { type: "string", title: "Title" }, points: { type: "integer", title: "Points" } } } }));
    await page.getByRole("button", { name: "Send" }).first().click();
    await expectSoon(page.getByLabel("Title")).toBeFocused();
    await page.keyboard.type("Bug");
    await page.getByLabel("Points").fill("3");
    await page.keyboard.press("Enter");
    assert.deepEqual((await calls(page, "respond"))[0][3], { type: "elicitation", action: "accept", content: { title: "Bug", points: 3 } });
  });

  test("an elicitation link opens only a web address", async page => {
    await start(page, waiting({ type: "elicitation", server: "x", message: "Go", url: "file:///etc/passwd" }));
    await expectSoon(page.getByText("Studio opens only web addresses")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: /^Open(?! in Terminal)/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Decline" }).click();
    assert.equal((await calls(page, "respond"))[0][3].action, "decline");
  });

  test("a plan goes back with feedback", async page => {
    await start(page, waiting({ type: "plan", text: "# Plan", options: [{ id: "go", label: "Start", role: "allow" }, { id: "no", label: "Keep planning", role: "deny" }] }));
    await page.getByLabel(/what should change/).fill("Smaller");
    await page.getByRole("button", { name: "Keep planning" }).click();
    assert.deepEqual((await calls(page, "respond"))[0][3], { type: "plan", optionId: "no", message: "Smaller" });
  });

  test("rewind and fork follow the capabilities", async page => {
    await start(page, { items: [user("u", "Original"), say("a", "Reply")] });
    await page.getByRole("article", { name: "You" }).hover();
    await page.locator(".ce-reply").hover();
    await page.getByRole("button", { name: "Fork from this response" }).click();
    await expect.poll(async () => (await calls(page, "forked")).length).toBe(1);
    await page.evaluate(() => window.engine.emit({ type: "patch", patch: { capabilities: { ...window.engine.chat.capabilities, fork: false, rewind: false } } }));
    await expectSoon(page.getByRole("button", { name: /^(Edit message|Fork from this response)$/ })).toHaveCount(0);
  });

  test("an edited message takes the place of the old one and of all after it, and only once it is sent", async page => {
    await start(page, { items: [user("u0", "Before"), say("a0", "Kept"), user("u", "Original"), say("a", "Reply"), user("u2", "Later")] });
    await box(page).fill("A draft");
    const edited = page.getByRole("article", { name: "You" }).nth(1);
    await edited.hover();
    await edited.getByRole("button", { name: "Edit message" }).click();
    await page.keyboard.type(" words");
    await page.keyboard.press("Escape");
    await expectSoon(edited).toContainText("Original");
    assert.equal((await calls(page, "rewind")).length, 0);
    await edited.getByRole("button", { name: "Edit message" }).click();
    await page.keyboard.type(", better");
    await page.keyboard.press("Enter");
    await expectSoon(page.getByRole("article", { name: "You" })).toHaveText([/Before/, /Original, better/]);
    await expectSoon(page.getByText("Reply")).toHaveCount(0);
    await expectSoon(page.getByText("Kept")).toBeVisible();
    await expectSoon(box(page)).toHaveValue("A draft");
  });

  for (const [what, delivery, call] of [["did not read", "failed", "dismiss"], ["had not answered", "accepted", "rewind"]]) {
    test(`stopping at once takes a message the agent ${what} back to the composer`, async page => {
      await start(page);
      await box(page).fill("Too soon");
      await page.keyboard.press("Enter");
      await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(1);
      await page.evaluate(delivery => {
        const { engine } = window;
        const item = engine.chat.items.at(-1);
        engine.emit({ type: "turn-started", turnId: "t", at: 1 });
        engine.emit({ type: "patch", patch: { state: "working" } });
        engine.replies.stop = async () => {
          engine.emit({ type: "item", item: { ...item, turnId: "t", delivery } });
          engine.emit({ type: "turn-ended", turnId: "t", status: "stopped", at: 2 });
          engine.emit({ type: "patch", patch: { state: "idle" } });
          return { ok: true, value: undefined };
        };
      }, delivery);
      await page.getByRole("button", { name: "Stop" }).click();
      await expectSoon(box(page)).toHaveValue("Too soon");
      await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(0);
      assert.equal((await calls(page, call)).length, 1);
    });
  }

  test("a gap in the events reloads the chat", async page => {
    await start(page, { items: [user("u")] });
    await expectSoon(page.getByRole("article")).toHaveCount(1);
    await page.evaluate(item => {
      window.engine.emit({ type: "item", item: { ...item, id: "lost", text: "Missed" } }, true);
      window.engine.emit({ type: "item", item: { ...item, id: "seen", text: "Arrived" } });
    }, say("x", ""));
    await expectSoon(page.getByText("Missed")).toBeAttached();
    assert.equal((await calls(page, "snapshot")).length, 1);
  });

  const long = count => Array.from({ length: count }, (_, i) => i % 2 ? say("a" + i, `Reply ${i}\n\n` + "Some words to fill a line. ".repeat(12)) : user("u" + i, "Question " + i));
  const gap = page => page.locator(".ce-scroll").evaluate(node => Math.round(node.scrollHeight - node.clientHeight - node.scrollTop));

  test("typing a long message leaves the conversation where it is", async page => {
    await start(page, { items: Array.from({ length: 30 }, (_, index) => say("line" + index, "A line to read. ".repeat(12))) });
    const top = () => page.locator(".ce-scroll").evaluate(node => node.scrollTop);
    await box(page).fill("one\ntwo\nthree\nfour\nfive\nsix\nseven");
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(1);
    // At the end: every key keeps the last line in view.
    for (const key of "abc") {
      await box(page).press(key);
      assert.ok(await gap(page) <= 1, "a key moved the end of the conversation out of view");
    }
    await expectSoon(page.getByRole("button", { name: /Scroll to end/ })).toHaveCount(0);
    // A little above it: every key keeps the line being read in its place.
    await page.locator(".ce-scroll").hover();
    await page.mouse.wheel(0, -60);
    await expect.poll(() => gap(page)).toBeGreaterThan(40);
    const reading = await top();
    for (const key of "def") await box(page).press(key);
    await box(page).press("Shift+Enter");
    await box(page).press("Backspace");
    assert.equal(await top(), reading);
  });

  test("follows a stream, lets the reader leave, and comes back", async page => {
    await start(page, { state: "working", turnId: "t", items: [...long(20), user("last"), say("live", "Start", true)] });
    await page.getByText("Start", { exact: true }).waitFor();
    await emit(page, { type: "delta", itemId: "live", text: "\n\nline".repeat(40) });
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
    await page.locator(".ce-scroll").hover();
    await page.mouse.wheel(0, -500);
    await expect.poll(() => gap(page)).toBeGreaterThan(300);
    const top = await page.locator(".ce-scroll").evaluate(node => node.scrollTop);
    await emit(page, { type: "delta", itemId: "live", text: "\n\nline".repeat(40) });
    await page.getByRole("button", { name: "Scroll to end · New messages" }).waitFor();
    assert.equal(await page.locator(".ce-scroll").evaluate(node => node.scrollTop), top);
    await page.getByRole("button", { name: /Scroll to end/ }).click();
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
  });

  test("earlier history loads above without moving the line being read", async page => {
    await page.evaluate(items => { window.engine.earlierPages = [{ items, earlier: false }]; }, long(20).map(item => ({ ...item, id: "old" + item.id, text: "Old " + item.text })));
    await start(page, { items: long(20), earlier: true });
    const mark = page.getByText("Question 0", { exact: true });
    // A chat that still opens goes to its end once more.
    await expect.poll(() => page.locator(".ce-scroll").evaluate(async node => {
      node.scrollTop = 0;
      for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
      return node.scrollTop;
    })).toBe(0);
    const before = (await mark.boundingBox()).y;
    await page.getByRole("button", { name: "Load earlier turns" }).click();
    await page.getByText("Old Question 0").waitFor({ state: "attached" });
    const after = (await mark.boundingBox()).y;
    // The button above the first message leaves when nothing older remains.
    assert.ok(Math.abs(after - before) <= 2, `moved from ${before} to ${after}`);
  });

  test("a long chat lets old turns go only while its end is on screen", async page => {
    await start(page, { items: long(400) });
    const old = page.getByText("Question 2", { exact: true });
    const earlier = page.getByRole("button", { name: "Load earlier turns" });
    // 200 turns, 40 in the page at a time.
    for (let shown = 40; shown < 200; shown += 40) {
      await expectSoon(page.locator(".ce-turn")).toHaveCount(shown);
      await earlier.click();
    }
    await expectSoon(old).toBeAttached();
    await page.locator(".ce-scroll").evaluate(node => { node.scrollTop = 0; });
    await expectSoon(page.getByRole("button", { name: /Scroll to end/ })).toBeVisible();
    await emit(page, { type: "item", item: user("more", "One more") });
    await expectSoon(page.getByText("One more")).toBeAttached();
    await expectSoon(old).toBeAttached();
    await page.getByRole("button", { name: /Scroll to end/ }).click();
    await expectSoon(old).toHaveCount(0);
    await expectSoon(page.getByText("One more")).toBeInViewport();
    await expectSoon(earlier).toBeAttached();
  });

  test("a closed chat reopens its session when a message is sent", async page => {
    await start(page, { state: "closed", items: [user("u")] }, { chatId: "chat-1" });
    // Opening a closed chat resumes it straight away.
    await expect.poll(async () => (await calls(page, "open")).length).toBeGreaterThan(0);
    await emit(page, { type: "patch", patch: { state: "closed" } });
    await expectSoon(page.getByText("Claude is closed")).toBeVisible();
    await page.evaluate(() => { window.engine.replies.open = async () => { window.engine.chat = { ...window.engine.chat, id: "chat-2", state: "idle", seq: 0 }; return { ok: true, value: window.engine.chat }; }; });
    await box(page).fill("Go on");
    await box(page).press("Enter");
    await expect.poll(async () => (await calls(page, "send")).length).toBe(1);
    assert.equal((await calls(page, "open")).at(-1)[1].nativeSessionId, "session-1");
  });

  test("a hidden pane does not render, and shows everything on return", async page => {
    await start(page, { state: "working", turnId: "t", items: [user("u"), say("live", "One", true)] });
    await page.getByText("One").waitFor();
    await page.evaluate(() => { window.__chatRenders = {}; window.update({ visible: false }); });
    await emit(page, { type: "delta", itemId: "live", text: " two" });
    await page.waitForFunction(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    assert.equal(await page.evaluate(() => window.__chatRenders.block ?? 0), 0);
    await page.evaluate(() => window.update({ visible: true }));
    await expectSoon(page.getByText("One two")).toBeVisible();
  });

  test("500 items: a delta renders one turn and one block", async page => {
    const items = Array.from({ length: 100 }, (_, i) => [
      user("u" + i, "Question " + i), { id: "r" + i, type: "tool", kind: "read", turnId: "t", at: 1, title: "Read", detail: "f" + i, status: "done" },
      { id: "c" + i, type: "tool", kind: "command", turnId: "t", at: 1, title: "Run", detail: "npm test", output: "ok", status: "done" }, say("n" + i, "Note"), say("a" + i, "Answer **" + i + "**")]).flat();
    items[499] = { ...items[499], streaming: true };
    await start(page, { state: "working", turnId: "t", items });
    await page.getByText("Question 99").waitFor();
    const result = await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      await frame();
      window.__chatRenders = {};
      const times = [];
      for (let i = 0; i < 60; i++) {
        // The client applies events in a frame callback, between these two.
        let begin;
        requestAnimationFrame(() => { begin = performance.now(); });
        window.engine.emit({ type: "delta", itemId: "a99", text: " word" });
        await new Promise(resolve => requestAnimationFrame(() => {
          document.querySelector(".ce-content").getBoundingClientRect();
          times.push(performance.now() - begin);
          resolve();
        }));
        await frame();
      }
      times.sort((a, b) => a - b);
      return { renders: window.__chatRenders, mounted: document.querySelectorAll(".ce-turn").length, median: times[30], worst: times[59] };
    });
    console.log(`   500 items, 60 deltas, script and layout in ms: ${JSON.stringify(result)}`);
    assert.ok(result.renders.turn <= 60, "each delta renders at most one turn");
    assert.ok(result.renders.block <= 60, "each delta renders at most one block");
    assert.ok(result.renders.turn > 0);
  });

  const FIND = process.platform === "darwin" ? "Meta+F" : "Control+F";
  const count = page => page.locator(".codara-find__count");
  const painted = (page, name = "codara-find-match") => page.evaluate(name => [...CSS.highlights.get(name) ?? []].map(String), name);

  test("find reaches folded, long, unmounted and older messages, and gives the focus back", async page => {
    const long = "line\n".repeat(40) + "the needle at the end";
    await page.evaluate(older => { window.engine.earlierPages = [{ items: older, earlier: false }]; }, [user("old", "An old needle"), say("oldest", "Yes.")]);
    await start(page, { earlier: true, items: [
      user("first", "A **nee**dle at the start"), say("reply", "Nothing here"),
      ...Array.from({ length: 60 }, (_, i) => [user("u" + i, "Question " + i), say("s" + i, "Answer " + i)]).flat(),
      user("long", long),
      user("ask", "Go"), say("note", "A `needle` in a note\n\n```ts\nneedle();\n```"), { id: "tool", type: "tool", kind: "command", turnId: "t", at: 2, title: "Run", detail: "needle --version", status: "done" }, say("end", "Done. See [the docs](https://needle.test)."),
    ] });
    await box(page).fill("A draft");
    await page.keyboard.press(FIND);
    const field = page.getByRole("textbox", { name: "Find" });
    await expectSoon(field).toBeFocused();
    await page.keyboard.type("needle");
    // It starts at what is in view, and opens the long message there.
    await expectSoon(count(page)).toHaveText("2 of 4");
    await expectSoon(page.getByText("the needle at the end")).toBeInViewport();
    // A link's address and a command are not the conversation. The fold opens.
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expectSoon(count(page)).toHaveText("4 of 4");
    await expectSoon(page.locator('[data-message="note"] pre')).toBeInViewport();
    assert.deepEqual(await painted(page, "codara-find-current"), ["needle"]);
    await page.keyboard.press("Enter");
    await expectSoon(count(page)).toHaveText("1 of 4");
    await expectSoon(page.locator('[data-message="first"]')).toBeInViewport();
    await expectSoon(page.getByText("Older messages are not loaded yet.")).toBeVisible();
    await page.getByRole("button", { name: "Load and search them" }).click();
    await expectSoon(count(page)).toHaveText("2 of 5");
    await expectSoon(page.getByText("Older messages")).toHaveCount(0);
    await page.keyboard.press("Shift+Enter");
    await expectSoon(page.getByText("An old needle")).toBeInViewport();
    await page.keyboard.press("Escape");
    await expectSoon(field).toHaveCount(0);
    await expectSoon(box(page)).toBeFocused();
    assert.deepEqual(await painted(page), []);
  });

  test("Enter right after typing steps through what was typed", async page => {
    await start(page, { items: [user("a", "One needle"), user("b", "Two needles"), user("c", "Three needles")] });
    await expectSoon(box(page)).toBeFocused();
    await page.keyboard.press(FIND);
    const field = page.getByRole("textbox", { name: "Find" });
    await field.waitFor();
    await field.evaluate(async (input) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "needle");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await expectSoon(count(page)).toHaveText("2 of 3");
    await page.waitForTimeout(150);
    await expectSoon(count(page)).toHaveText("2 of 3");
  });

  test("typing in find renders no row, and a running reply is counted", async page => {
    const items = Array.from({ length: 80 }, (_, i) => [user("u" + i, "Question " + i), say("a" + i, "Answer **" + i + "**")]).flat();
    items[159] = { ...items[159], streaming: true };
    await start(page, { state: "working", turnId: "t", items });
    await expectSoon(box(page)).toBeFocused();
    await page.keyboard.press(FIND);
    await page.getByRole("textbox", { name: "Find" }).waitFor();
    await page.evaluate(() => { window.__chatRenders = {}; });
    await page.keyboard.type("Answer 79");
    await expectSoon(count(page)).toHaveText("1 of 1");
    assert.deepEqual(await page.evaluate(() => window.__chatRenders), {});
    await emit(page, { type: "delta", itemId: "a79", text: " and Answer 79" });
    await expectSoon(count(page)).toHaveText("1 of 2");
    await expect.poll(() => painted(page)).toEqual(["Answer 79", "Answer 79"]);
  });

  // Selects from the first to the last word given, inside one message.
  const select = (page, message, from, to = from) => page.evaluate(([message, from, to]) => {
    const root = document.querySelector(`[data-message="${message}"]`);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const range = document.createRange();
    const first = nodes.find(node => node.data.includes(from));
    const last = nodes.findLast(node => node.data.includes(to));
    range.setStart(first, first.data.indexOf(from));
    range.setEnd(last, last.data.indexOf(to) + to.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, [message, from, to]);
  const quoteButton = page => page.getByRole("button", { name: "Quote", exact: true });

  test("quotes parts of a reply with their lines and code, and keeps them over a remount", async page => {
    const reply = "Intro line one\nline **two** here\n\n1. First\n2. Use `a.b` now\n   - deep\n3. Third\n\n```ts\nif (a) {\n  b();\n}\n```\n\nLast words.";
    await start(page, { items: [user("ask", "My words"), say("r", reply)] });
    await box(page).fill("Before");
    await select(page, "ask", "My words");
    await page.waitForTimeout(150);
    await expectSoon(quoteButton(page)).toHaveCount(0);
    await select(page, "r", "line one", "Last");
    await quoteButton(page).click();
    const first = "Before\n\n> line one\n> line two here\n>\n> 1. First\n> 2. Use `a.b` now\n>    - deep\n> 3. Third\n>\n> ```ts\n> if (a) {\n>   b();\n> }\n> ```\n>\n> Last\n\n";
    await expectSoon(box(page)).toHaveValue(first);
    await expectSoon(box(page)).toBeFocused();
    await expectSoon(quoteButton(page)).toHaveCount(0);
    await page.keyboard.type("Why?");
    await select(page, "r", "();");
    await quoteButton(page).click();
    await select(page, "r", "Third");
    await quoteButton(page).click();
    const all = first + "Why?\n\n> `();`\n\n> Third\n\n";
    await expectSoon(box(page)).toHaveValue(all);
    await page.evaluate(() => window.show());
    await expectSoon(box(page)).toHaveValue(all);
  });

  test("the Quote button leaves the selection for copy and follows a drag", async page => {
    await start(page, { items: [user("ask"), say("r", "Some words to quote here.")] });
    const words = page.getByText("Some words to quote here.");
    await words.click({ clickCount: 3 });
    await expectSoon(quoteButton(page)).toBeVisible();
    await page.evaluate(() => document.addEventListener("copy", event => { event.preventDefault(); window.copiedText = String(getSelection()).trim(); }));
    await page.keyboard.press(process.platform === "darwin" ? "Meta+C" : "Control+C");
    assert.equal(await page.evaluate(() => window.copiedText), "Some words to quote here.");
    await box(page).click();
    await expectSoon(quoteButton(page)).toHaveCount(0);
  });

  const pickAgent = async (page, name) => {
    await page.getByRole("button", { name: /^Model:/ }).click();
    await page.getByRole("radio", { name, exact: true }).click();
  };
  const goOn = page => page.getByRole("button", { name: "Continue with Codex" });
  const changes = page => page.evaluate(() => window.engine.calls.filter(([name]) => name === "continueWith"));

  test("another agent is offered in the model menu, and only the button changes it", async page => {
    await page.evaluate(() => localStorage.setItem("codara.home.chosen", JSON.stringify({ settings: { codex: { model: "gpt" } } })));
    await start(page, { items: [user("ask"), say("r", "Done.")] });
    assert.equal(await page.evaluate(() => window.engine.calls.some(([name]) => name === "continueTargets")), false);
    await box(page).fill("Go on with this");
    await page.evaluate(() => { window.engine.replies.continueWith = () => new Promise(done => { window.answer = done; }); });
    await pickAgent(page, "Claude Code");
    await page.keyboard.press("ArrowDown");
    await expectSoon(page.getByRole("heading", { name: "Continue with Codex" })).toBeVisible();
    await expectSoon(page.getByLabel("Search models")).toHaveCount(0);
    await page.keyboard.press("ArrowUp");
    await expectSoon(page.getByLabel("Search models")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    assert.deepEqual(await changes(page), []);
    await goOn(page).click();
    await expectSoon(page.getByText("Starting Codex…")).toBeVisible();
    assert.deepEqual(await changes(page), [["continueWith", "codex", { model: "gpt" }]]);

    await box(page).press("Enter");
    await expectSoon(page.getByRole("alert")).toContainText("Wait until Codex has started");
    await expectSoon(box(page)).toHaveValue("Go on with this");
    await page.evaluate(() => window.answer({ ok: false, error: "Codex is not signed in." }));
    await expectSoon(page.getByRole("alert")).toContainText("Codex is not signed in.");
    await expectSoon(page.getByText("Starting Codex…")).toHaveCount(0);
    await box(page).press("Enter");
    await expectSoon(page.getByRole("article", { name: "You" })).toHaveCount(2);
  });

  test("an agent at work cannot be changed, and the menu says why", async page => {
    await start(page, { state: "working", turnId: "t", items: [user("ask")] });
    await pickAgent(page, "Codex");
    await expectSoon(goOn(page)).toBeDisabled();
    await expectSoon(page.getByText("Claude is working. Wait until it is done, or stop it.")).toBeVisible();
    await page.evaluate(() => window.engine.emit({ type: "patch", patch: { state: "idle", turnId: null } }));
    await expectSoon(goOn(page)).toBeEnabled();
  });

  test("an agent without models still offers the others, or says there are none", async page => {
    await start(page, { runtime: "claude", models: [], settings: {}, items: [user("ask")] });
    await pickAgent(page, "Codex");
    await expectSoon(goOn(page)).toBeEnabled();
    await page.keyboard.press("Escape");
    await page.evaluate(() => { window.engine.targets = ["claude"]; });
    await page.getByRole("button", { name: /^Model:/ }).click();
    await expectSoon(page.getByText("No other agent is installed and signed in.")).toBeVisible();
  });

  test("a new folder is asked about before the other agent starts", async page => {
    await start(page, { items: [user("ask")] });
    await page.evaluate(() => { window.engine.replies.continueWith = { ok: false, error: "Codex can run files here.", needsTrust: true }; });
    await box(page).fill("/release-notes");
    await box(page).press("Enter");
    await expectSoon(page.getByRole("button", { name: "Remove skill release-notes" })).toBeVisible();
    await pickAgent(page, "Codex");
    await goOn(page).click();
    await expectSoon(page.getByRole("alert")).toContainText("Codex can run files here.");
    await page.evaluate(() => { window.engine.replies.continueWith = { ok: true, value: {} }; });
    await page.getByRole("button", { name: "Trust and start" }).click();
    await expectSoon(page.getByRole("alert")).toHaveCount(0);
    await expectSoon(box(page)).toHaveValue(/^Use the release-notes skill\./);
    assert.deepEqual(await page.evaluate(() => window.engine.calls.map(([name]) => name).filter(name => /trust|continueWith/i.test(name))), ["continueWith", "trustFolder", "continueWith"]);
  });

  test("a line says where the agent changed, and what came before is read only", async page => {
    await start(page, { items: [{ ...user("old"), past: "claude" }, { ...say("before", "Old answer."), past: "claude" },
      { id: "sw", type: "agent-switch", turnId: null, at: Date.now(), from: "claude", to: "codex" }, user("new"), say("after", "New answer.")] });
    await expectSoon(page.getByText("Continued with Codex")).toBeVisible();
    await expectSoon(page.getByRole("button", { name: "Edit message" })).toHaveCount(1);
    await expectSoon(page.getByRole("button", { name: "Fork from this response" })).toHaveCount(1);
  });

  test("reduced motion stops the shimmer", async page => {
    await start(page, { state: "working", turnId: "t", items: [user("u")] });
    const shine = page.locator(".ce-live .ce-shine");
    await shine.waitFor();
    assert.equal(await shine.evaluate(node => getComputedStyle(node).backgroundImage), "none");
  }, { reducedMotion: "reduce" });

  let failed = 0;
  const queue = [...tests];
  async function worker() {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [name, run, view] = next;
      const { page, errors, close } = await openPage(browser, built, view);
      page.setDefaultTimeout(5000);
      try {
        await run(page);
        assert.deepEqual(errors, []);
        console.log("ok " + name);
      } catch (error) {
        failed++;
        console.error("FAILED " + name + "\n" + error.stack.slice(0, 1200), errors);
      } finally {
        await close();
      }
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    await browser.close();
  }
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
