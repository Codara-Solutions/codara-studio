#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Notebook was removed; what people wrote in it must not be lost. Runs the
// real reader against a made-up IndexedDB in a throwaway Chromium profile, and
// the real writer in a temporary Codara home.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");
const alias = { "@shared": path.join(ROOT, "src/shared") };
const NOTEBOOKS = {
  one: { revision: 4, cells: [
    { id: "a", type: "note", source: "Call the printer\n\n- paper\n- ink", preview: true },
    { id: "b", type: "code", source: "hours = [2, 4]\nsum(hours)", result: { kind: "value", value: 6 } },
    { id: "c", type: "code", source: "bar([1, 2])", result: { kind: "bar", value: [1, 2] } },
    { id: "d", type: "code", source: "1 / 0", result: { kind: "error", message: "Line 1. Cannot divide by zero." } },
    { id: "e", type: "note", source: "  " },
  ] },
  two: { revision: 1, cells: [{ id: "a", type: "note", source: "Same name, other notes" }] },
  gone: { revision: 1, cells: [{ id: "a", type: "note", source: "From a closed workspace" }] },
  empty: { revision: 2, cells: [{ id: "a", type: "note", source: "" }] },
  none: { revision: 0, cells: [] },
};

async function readBack() {
  const bundle = await esbuild.build({
    stdin: {
      contents: 'import * as notes from "./src/renderer/src/lib/saved-notes"; window.notes = notes;',
      loader: "ts", resolveDir: ROOT,
    },
    alias, bundle: true, platform: "browser", format: "iife", write: false,
  });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await context.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<!DOCTYPE html>" }));
    const page = await context.newPage();
    await page.goto("https://notes.test/");
    await page.evaluate(() => {
      window.toasts = [];
      window.addEventListener("spark:local-toast", (event) => window.toasts.push(event.detail));
      window.copied = [];
      window.done = false;
      window.spark = { savedNotes: {
        pending: async () => !window.done,
        copy: async (notebooks) => { window.copied.push(notebooks); window.done = true; return { folder: "/tmp/x/notes", files: 3 }; },
      } };
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });

    await page.evaluate(() => window.notes.copySavedNotesOnce());
    assert.deepEqual(await page.evaluate(() => [window.copied, window.toasts]), [[], []], "no notes: nothing copied or said");
    assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases()).length), 0, "looking does not create the database");

    // The schema the Notebook used: version 1, one store, keyed by workspace.
    await page.evaluate((notebooks) => new Promise((resolve, reject) => {
      const request = indexedDB.open("codara-notebooks", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("notebooks");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction("notebooks", "readwrite");
        for (const [id, value] of Object.entries(notebooks)) tx.objectStore("notebooks").put(value, id);
        tx.oncomplete = () => { request.result.close(); resolve(); };
      };
    }), NOTEBOOKS);
    const dump = () => page.evaluate(() => new Promise((resolve) => {
      const request = indexedDB.open("codara-notebooks");
      request.onsuccess = () => {
        const store = request.result.transaction("notebooks").objectStore("notebooks");
        const keys = store.getAllKeys();
        const values = store.getAll();
        values.onsuccess = () => {
          const { version } = request.result;
          request.result.close();
          resolve({ version, entries: Object.fromEntries(keys.result.map((key, i) => [key, values.result[i]])) });
        };
      };
    }));
    const before = await dump();
    await page.evaluate(() => window.notes.copySavedNotesOnce());
    await page.evaluate(() => window.notes.copySavedNotesOnce());
    const [copied, toasts] = await page.evaluate(() => [window.copied, window.toasts]);
    assert.equal(copied.length, 1, "copied once");
    assert.deepEqual(copied[0].map((entry) => entry.workspaceId).sort(), ["empty", "gone", "one", "two"]);
    assert.deepEqual(copied[0].find((entry) => entry.workspaceId === "one").cells, NOTEBOOKS.one.cells);
    assert.equal(toasts.length, 1, "said once");
    assert.equal(toasts[0].reveal, "/tmp/x/notes");
    assert.deepEqual(await dump(), before, "the stored notes stay exactly as they were");
    assert.deepEqual(before, { version: 1, entries: NOTEBOOKS });
    return copied[0];
  } finally {
    await browser.close();
  }
}

async function writeFiles(notebooks) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "studio-saved-notes-"));
  const home = path.join(scratch, "home");
  fs.mkdirSync(home);
  const outfile = path.join(scratch, "saved-notes.cjs");
  try {
    globalThis.__workspaces = [{ id: "one", name: "Shop / web" }, { id: "two", name: "Shop / web" }, { id: "empty", name: "Empty" }];
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src/main/saved-notes.ts")],
      outfile, alias, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
      plugins: [{ name: "stubs", setup(build) {
        const stubs = {
          "./codara-home": `export const codaraHome = () => ${JSON.stringify(home)};`,
          "./storage": "export const loadState = async () => ({ workspaces: globalThis.__workspaces });",
          "./fs-atomic": 'import { promises as fs } from "node:fs"; export const writeFileAtomic = (path, text) => fs.writeFile(path, text);',
        };
        build.onResolve({ filter: /^\.\// }, (args) => stubs[args.path] ? { path: args.path, namespace: "stub" } : undefined);
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], resolveDir: ROOT }));
      } }],
    });
    const notes = require(outfile);
    const folder = path.join(home, "notes");
    const read = (name) => fs.readFileSync(path.join(folder, name), "utf8");

    assert.equal(await notes.copySavedNotes([{ workspaceId: "empty", cells: NOTEBOOKS.empty.cells }]), null);
    assert.deepEqual(fs.readdirSync(home), [], "no text: no folder and no marker");

    // A file already there under the same name is the user's.
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "Shop - web notes.md"), "mine\n");
    const [first, second] = await Promise.all([notes.copySavedNotes(notebooks), notes.copySavedNotes(notebooks)]);
    assert.deepEqual(first, { folder, files: 3 });
    assert.equal(second, null, "a second window copies nothing");
    assert.deepEqual(fs.readdirSync(folder).sort(), [
      "Closed workspace notes.md", "Shop - web notes 2.md", "Shop - web notes 3.md", "Shop - web notes.md",
    ]);
    assert.equal(read("Shop - web notes.md"), "mine\n", "never overwritten");
    const both = [read("Shop - web notes 2.md"), read("Shop - web notes 3.md")];
    assert.ok(both.includes("# Shop / web notes\n\nSame name, other notes\n"));
    assert.ok(both.includes([
      "# Shop / web notes", "", "Call the printer", "", "- paper", "- ink", "",
      "```", "hours = [2, 4]", "sum(hours)", "```", "", "Result: 6", "",
      "```", "bar([1, 2])", "```", "", "Result: Bar chart of [1, 2]", "",
      "```", "1 / 0", "```", "", "Result: Line 1. Cannot divide by zero.", "",
    ].join("\n")));
    assert.match(read("Closed workspace notes.md"), /From a closed workspace/);

    // Deleted copies stay deleted at the next start.
    assert.equal(notes.savedNotesPending(), false);
    fs.rmSync(folder, { recursive: true });
    assert.equal(await notes.copySavedNotes(notebooks), null);
    assert.equal(fs.existsSync(folder), false);

    // A copy cut off before its marker is repeated without doubling files.
    fs.rmSync(path.join(home, "notes-copied.json"));
    await notes.copySavedNotes(notebooks);
    const names = fs.readdirSync(folder).sort();
    fs.rmSync(path.join(home, "notes-copied.json"));
    await notes.copySavedNotes(notebooks);
    assert.deepEqual(fs.readdirSync(folder).sort(), names);

    assert.match(notes.savedNotesMarkdown("n", [{ type: "code", source: "```" }]), /\n````\n```\n````\n/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

readBack().then(writeFiles).then(() => {
  console.log("OK saved notes: read only, copied once, nothing overwritten");
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
