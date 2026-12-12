#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// Scrolling a chat re-renders only what shows the scroll, and the rows never
// go stale:
//
//   - The visible range lives in a store, not in ChatConversation's state.
//     The store notifies its subscribers on every real change and only then,
//     and the conversation map (the store's one reader) repaints from it in a
//     real browser without its parent rendering again; unmounting it
//     unsubscribes.
//   - Virtuoso's row renderer and row key are module functions, so a row can
//     read only the list's context. Every value of the component that the
//     context (or any other memo or callback here) reads is in its
//     dependency list, checked against the TypeScript binder's scopes: drop
//     one and the rows that read it would keep the old value.
//   - The hoisted time formatters give the same text as before.
//
//   node scripts/test-chat-scroll-rerender.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const ts = require("typescript");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");
const CHAT = path.join(ROOT, "src", "renderer", "src", "components", "chat");
const CONVERSATION = path.join(CHAT, "ChatConversation.tsx");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function loadModule(entry) {
  const out = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    external: ["react", "react-dom"],
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    tsconfig: path.join(ROOT, "tsconfig.web.json"),
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

// --- Dependency lists, from the TypeScript binder ---------------------------

function parseConversation() {
  const program = ts.createProgram([CONVERSATION], {
    jsx: ts.JsxEmit.Preserve,
    noResolve: true,
    noLib: true,
    allowJs: false,
  });
  return { source: program.getSourceFile(CONVERSATION), checker: program.getTypeChecker() };
}

function componentBody(source, name) {
  let body = null;
  source.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) body = node.body;
  });
  assert.ok(body, `function ${name} not found`);
  return body;
}

function within(node, outer) {
  return node.pos >= outer.pos && node.end <= outer.end;
}

// "a.b.c" for an identifier read as `a.b.c` or `a?.b.c`; method calls keep
// the method name, which a dependency on the object still covers.
function accessPath(identifier) {
  let node = identifier;
  let text = identifier.text;
  while (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
    node = node.parent;
    text += `.${node.name.text}`;
  }
  return text;
}

function isPropertyName(node) {
  const parent = node.parent;
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isJsxAttribute(parent) && parent.name === node)
  );
}

// React guarantees these never change: a state setter, a ref object.
function isStableDeclaration(declaration) {
  if (ts.isBindingElement(declaration) && ts.isArrayBindingPattern(declaration.parent)) {
    const call = declaration.parent.parent?.initializer;
    const index = declaration.parent.elements.indexOf(declaration);
    return Boolean(call && ts.isCallExpression(call) && call.expression.getText() === "useState" && index === 1);
  }
  if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isCallExpression(declaration.initializer)) {
    return declaration.initializer.expression.getText() === "useRef";
  }
  return false;
}

function missingDependencies(checker, body, call) {
  const [factory, depsNode] = call.arguments;
  if (!depsNode || !ts.isArrayLiteralExpression(depsNode)) return null;
  const deps = depsNode.elements.map((element) => element.getText().replace(/\?\./g, "."));
  const missing = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node) && !isPropertyName(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      const declaration = symbol?.declarations?.[0];
      if (
        declaration &&
        // The props count: they are declared in the parameter list.
        within(declaration, body.parent) &&
        !within(declaration, factory) &&
        !isStableDeclaration(declaration)
      ) {
        const used = accessPath(node);
        if (!deps.some((dep) => used === dep || used.startsWith(`${dep}.`))) missing.add(used);
      }
    }
    node.forEachChild(visit);
  };
  visit(factory);
  return [...missing];
}

function memoHooks(source, body) {
  const hooks = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "useMemo" || node.expression.text === "useCallback")
    ) {
      const statement = (() => {
        let current = node;
        while (current.parent && current.parent !== body) current = current.parent;
        return current;
      })();
      // A hook keyed on purpose by something other than what it reads says
      // so with the lint directive; those are left to their comment.
      const comments = [statement, ...node.arguments]
        .flatMap((part) => ts.getLeadingCommentRanges(source.text, part.getFullStart()) ?? [])
        .map((range) => source.text.slice(range.pos, range.end));
      const inner = source.text.slice(node.getStart(), node.getEnd());
      const waived = [...comments, inner].some((text) => text.includes("react-hooks/exhaustive-deps"));
      const declared = ts.isVariableDeclaration(statement.declarationList?.declarations?.[0] ?? {})
        ? statement.declarationList.declarations[0].name.getText()
        : "(anonymous)";
      hooks.push({ call: node, name: declared, waived });
    }
    node.forEachChild(visit);
  };
  visit(body);
  return hooks;
}

function jsxAttribute(body, element, attribute) {
  let found = null;
  const visit = (node) => {
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      node.tagName.getText() === element
    ) {
      for (const property of node.attributes.properties) {
        if (ts.isJsxAttribute(property) && property.name.getText() === attribute) found = property;
      }
    }
    node.forEachChild(visit);
  };
  visit(body);
  assert.ok(found, `<${element} ${attribute}> not found`);
  return found;
}

// --- The conversation map in a real browser ---------------------------------

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function bundleMinimapPage(directory) {
  await esbuild.build({
    stdin: {
      contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { ConversationMinimap, createVisibleRangeStore } from "./src/renderer/src/components/chat/ConversationMinimap";
        const store = createVisibleRangeStore();
        const subscribe = store.subscribe;
        window.__subscribers = 0;
        store.subscribe = (listener) => {
          window.__subscribers += 1;
          const unsubscribe = subscribe(listener);
          return () => {
            window.__subscribers -= 1;
            unsubscribe();
          };
        };
        const entries = Array.from({ length: 8 }, (_, n) => ({
          id: "m" + n,
          index: n * 2,
          userText: "question " + n,
          assistantText: "answer " + n,
        }));
        const onSelect = () => {};
        window.__parentRenders = 0;
        function Parent() {
          window.__parentRenders += 1;
          return <ConversationMinimap entries={entries} visibleRangeStore={store} onSelect={onSelect} />;
        }
        const root = createRoot(document.getElementById("root"));
        root.render(<Parent />);
        window.__setRange = (startIndex, endIndex) => store.set({ startIndex, endIndex });
        window.__unmount = () => root.unmount();
      `,
      resolveDir: ROOT,
      sourcefile: "minimap.tsx",
      loader: "tsx",
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    outfile: path.join(directory, "minimap.js"),
    jsx: "automatic",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  fs.writeFileSync(
    path.join(directory, "minimap.html"),
    `<!doctype html><html><body><div id="root"></div><script src="minimap.js"></script></body></html>`,
  );
}

async function main() {
  const Minimap = await loadModule(path.join(CHAT, "ConversationMinimap.tsx"));

  await test("the visible-range store notifies on a real change, once, and only while subscribed", () => {
    const store = Minimap.createVisibleRangeStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    assert.deepEqual(store.get(), { startIndex: 0, endIndex: 0 });
    store.set({ startIndex: 3, endIndex: 9 });
    assert.equal(calls, 1);
    assert.deepEqual(store.get(), { startIndex: 3, endIndex: 9 });
    const snapshot = store.get();
    store.set({ startIndex: 3, endIndex: 9 });
    assert.equal(calls, 1, "the same range again is not a change");
    assert.equal(store.get(), snapshot, "an unchanged range keeps its snapshot, as useSyncExternalStore requires");
    store.set({ startIndex: 4, endIndex: 9 });
    assert.equal(calls, 2);
    unsubscribe();
    store.set({ startIndex: 5, endIndex: 9 });
    assert.equal(calls, 2, "no call after unsubscribing");
  });

  const { source, checker } = parseConversation();
  const body = componentBody(source, "ChatConversation");

  await test("rows read only Virtuoso's context: the renderer and the key are module functions", () => {
    for (const attribute of ["itemContent", "computeItemKey"]) {
      const property = jsxAttribute(body, "Virtuoso", attribute);
      const expression = property.initializer?.expression;
      assert.ok(expression && ts.isIdentifier(expression), `${attribute} must name a function, not build one inline`);
      const declaration = checker.getSymbolAtLocation(expression)?.declarations?.[0];
      assert.ok(declaration, `${attribute}'s function not found`);
      assert.ok(
        ts.isFunctionDeclaration(declaration) && declaration.parent === source,
        `${attribute} must be declared at module level, where it cannot close over the component's values`,
      );
    }
    const context = jsxAttribute(body, "Virtuoso", "context");
    assert.equal(context.initializer.expression.getText(), "renderContext");
  });

  await test("every value a memo or callback of ChatConversation reads is in its dependency list", () => {
    const hooks = memoHooks(source, body);
    const renderContext = hooks.find((hook) => hook.name === "renderContext");
    assert.ok(renderContext && !renderContext.waived, "the row context must be checked");
    const failures = [];
    for (const hook of hooks) {
      if (hook.waived) continue;
      const missing = missingDependencies(checker, body, hook.call);
      if (missing?.length) failures.push(`${hook.name}: ${missing.join(", ")}`);
    }
    assert.deepEqual(failures, [], "missing dependencies would leave rows showing old values");
  });

  await test("the dependency check catches a dropped dependency", () => {
    // The same check on a copy of the file with one dependency removed.
    const text = fs.readFileSync(CONVERSATION, "utf8");
    const mutated = text.replace(/(\n {6}findCurrentIndex,\n)( {6}findQuery,\n {4}\],)/, "\n$2");
    assert.notEqual(mutated, text, "the row context's dependency list changed shape; update this test");
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "chat-deps-")), "ChatConversation.tsx");
    fs.writeFileSync(file, mutated);
    const program = ts.createProgram([file], { jsx: ts.JsxEmit.Preserve, noResolve: true, noLib: true });
    const mutatedSource = program.getSourceFile(file);
    const mutatedChecker = program.getTypeChecker();
    const mutatedBody = componentBody(mutatedSource, "ChatConversation");
    const hook = memoHooks(mutatedSource, mutatedBody).find((entry) => entry.name === "renderContext");
    assert.deepEqual(missingDependencies(mutatedChecker, mutatedBody, hook.call), ["findCurrentIndex"]);
  });

  await test("the hoisted formatters give the text the per-call ones gave", async () => {
    const Conversation = await loadModule(CONVERSATION);
    for (const iso of ["2026-01-02T03:04:05Z", "2026-07-15T23:59:59.999Z", "1999-12-31T12:00:00+05:30"]) {
      assert.equal(Conversation.formatMessageTitle(iso), new Date(iso).toLocaleString());
      assert.equal(
        Conversation.formatMessageTime(iso),
        new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(iso)),
      );
    }
    assert.equal(Conversation.formatMessageTitle("not a date"), "");
    assert.equal(Conversation.formatMessageTime("not a date"), "");
  });

  await test("the formatters follow a time zone change made while the app is open", async () => {
    const Conversation = await loadModule(CONVERSATION);
    const iso = "2026-01-02T03:04:05Z";
    const before = process.env.TZ;
    const texts = new Set();
    try {
      for (const zone of ["Asia/Tokyo", "America/New_York", "Asia/Tokyo"]) {
        process.env.TZ = zone;
        assert.equal(Conversation.formatMessageTitle(iso), new Date(iso).toLocaleString(), zone);
        assert.equal(
          Conversation.formatMessageTime(iso),
          new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(iso)),
          zone,
        );
        texts.add(Conversation.formatMessageTime(iso));
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
    assert.equal(texts.size, 2, "the two zones give two different times");
  });

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-scroll-rerender-"));
  let browser;
  try {
    await bundleMinimapPage(directory);
    browser = await launchBrowser();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("file://" + path.join(directory, "minimap.html"));
    await page.waitForSelector(".cora-timeline-minimap__mark");
    const visible = () =>
      page.$$eval(".cora-timeline-minimap__mark.is-visible", (marks) =>
        marks.map((mark) => mark.getAttribute("aria-label")),
      );

    await test("the conversation map repaints from the store without its parent rendering again", async () => {
      assert.deepEqual(await visible(), ["Jump to: question 0"]);
      assert.equal(await page.evaluate(() => window.__subscribers), 1);
      await page.evaluate(() => window.__setRange(4, 8));
      await page.waitForFunction(() => document.querySelectorAll(".is-visible").length === 3);
      assert.deepEqual(await visible(), ["Jump to: question 2", "Jump to: question 3", "Jump to: question 4"]);
      await page.evaluate(() => window.__setRange(14, 20));
      await page.waitForFunction(() => document.querySelectorAll(".is-visible").length === 1);
      assert.deepEqual(await visible(), ["Jump to: question 7"]);
      assert.equal(await page.evaluate(() => window.__parentRenders), 1, "a range change renders only the map");
    });

    await test("unmounting the map unsubscribes it from the store", async () => {
      await page.evaluate(() => window.__unmount());
      assert.equal(await page.evaluate(() => window.__subscribers), 0);
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
