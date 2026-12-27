#!/usr/bin/env node
"use strict";

// lib/settings-sections.ts is the only list of Settings pages. Navigation,
// search, deep links and rendering all read it, and it stays in the lazily
// loaded Settings chunk.
//
//   node scripts/test-settings-registry.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const RENDERER = path.join(ROOT, "src", "renderer", "src");
const read = (...parts) => fs.readFileSync(path.join(RENDERER, ...parts), "utf8").replace(/\r\n/g, "\n");

function load() {
  const file = (...parts) => JSON.stringify(path.join(RENDERER, ...parts));
  const out = esbuild.buildSync({
    stdin: {
      contents: `export * from ${file("lib", "settings-sections.ts")};
        export * from ${file("components", "settings", "settings-index.ts")};
        export { default as SettingsNav } from ${file("components", "settings", "SettingsNav.tsx")};
        export { createElement } from "react";
        export { renderToStaticMarkup } from "react-dom/server";`,
      resolveDir: ROOT,
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const R = load();
const ids = R.SETTINGS_PAGES.map((page) => page.id);

// Registered once, Privacy included.
assert.equal(new Set(ids).size, ids.length, "page ids are unique");
assert.ok(ids.includes("privacy"));
for (const page of R.SETTINGS_PAGES) assert.ok(page.title && page.description, page.id);

// Validation: every page can be deep-linked, nothing else can.
for (const id of ids) {
  assert.equal(R.isSettingsTab(id), true, id);
  assert.equal(R.settingsPage(id).id, id);
}
for (const bad of ["", "Privacy", "accounts", "toString", "__proto__", null, undefined, 3, {}]) {
  assert.equal(R.isSettingsTab(bad), false, String(bad));
}

// Navigation: one button with an icon for every page, in registry order.
const nav = R.renderToStaticMarkup(
  R.createElement(R.SettingsNav, {
    activeTab: "privacy",
    query: "",
    searchRef: { current: null },
    searchKeys: { listboxId: "x", resultCount: 0, onMove() {}, onOpenActive() {} },
    onQueryChange() {},
    onSelect() {},
  }),
);
const buttons = [...nav.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map((match) => match[0]);
assert.deepEqual(buttons.map((html) => html.replace(/<[^>]+>/g, "")), R.SETTINGS_PAGES.map((page) => page.title));
for (const html of buttons) assert.match(html, /<svg/, html);
assert.deepEqual(buttons.filter((html) => html.includes('aria-current="page"')).length, 1);
assert.match(buttons.find((html) => html.includes('aria-current="page"')), />Privacy</);

// Search: every page has entries, and its own title finds one of them.
for (const page of R.SETTINGS_PAGES) {
  assert.ok(R.SETTINGS_SEARCH_INDEX.some((entry) => entry.tab === page.id), `${page.id} has search entries`);
  assert.ok(R.searchSettings(page.title).some((entry) => entry.tab === page.id), `"${page.title}" finds its page`);
}
for (const entry of R.SETTINGS_SEARCH_INDEX) {
  assert.ok(entry.tab === "capabilities" || R.isSettingsTab(entry.tab), entry.tab);
}

// Rendering: the dialog's page map is typed by the registry, so a page with
// no body fails the typecheck; it must not fall back to a hand-kept chain.
const dialog = read("components", "SettingsDialog.tsx");
assert.match(dialog, /const pages: Record<SettingsTab, \(\) => React\.ReactNode> = \{/);
assert.match(dialog, /\{pages\[renderedTab\]\(\)\}/);
assert.doesNotMatch(dialog, /renderedTab === "/);
assert.match(read("components", "settings", "SettingsNav.tsx"), /default:\s*return tab satisfies never;/);

// Startup: only the Settings chunk's own files import the list or the search
// index, and App loads the dialog lazily.
const settingsOnly = new Set([
  path.join("components", "SettingsDialog.tsx"),
  path.join("components", "settings", "SettingsNav.tsx"),
  path.join("components", "settings", "settings-index.ts"),
]);
const importers = fs
  .readdirSync(RENDERER, { recursive: true })
  .filter((name) => /\.tsx?$/.test(name))
  .filter((name) => {
    const source = read(name);
    return [...source.matchAll(/(?:import|export)\s+(type\s)?[^;]*?from\s+"[^"]*(?:settings-sections|settings-index)"|import\("[^"]*(?:settings-sections|settings-index)"\)/g)]
      .some((match) => !match[1]);
  });
assert.deepEqual(importers.sort(), [...settingsOnly].sort());
const app = read("App.tsx");
assert.match(app, /const loadSettingsDialog = \(\) => import\("\.\/components\/SettingsDialog"\);/);
assert.doesNotMatch(app, /from "\.\/components\/SettingsDialog"/);

console.log(`ok - ${ids.length} Settings pages registered once`);
