#!/usr/bin/env node
// test-runner: heavy (launches headless Chromium)
"use strict";

// Settings > Accounts with no account: the single sign-in list shows and every
// other setting stays one click away. A Google read that failed is not "no
// account", so it keeps the full page and its error.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");

async function main() {
  const root = path.resolve(__dirname, "..");
  const { outputFiles } = await esbuild.build({
    stdin: {
      resolveDir: root,
      loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client";
        import SettingsDialog from "./src/renderer/src/components/SettingsDialog";
        // Sections this test does not look at get an answer that never comes.
        const stub = (known) => new Proxy(known, { get: (target, key) => {
          if (key in target) return target[key];
          return /^on[A-Z]/.test(String(key)) ? () => () => {} : () => new Promise(() => {});
        } });
        window.agy = "signed-out";
        window.pi = {};
        const overview = { runtimeInstalled: true, runtimeSource: "user", profiles: [], connections: [] };
        const spark = {
          preferences: stub({ load: async () => ({}) }),
          piSubscriptions: stub({ status: async () => overview }),
          nativeCliAccounts: stub({ inspect: async () => window.inspect ?? { runtimes: [] } }),
          antigravity: stub({ account: async () => ({ state: window.agy }) }),
          servers: stub({ launchArgs: stub({}) }),
          piProviders: stub({ google: async ({ kind }) => {
            const error = window.pi[kind];
            if (error === "throw") throw Error("ipc");
            return { available: true, profiles: [], error };
          } }),
        };
        window.spark = new Proxy(spark, { get: (target, key) => target[key] ??= stub({}) });
        const view = createRoot(document.querySelector("main"));
        let instance = 0;
        window.open = () => view.render(<SettingsDialog key={++instance} settings={{}} shells={[]} defaultShell=""
          workspaceCwd="/tmp" initialTab="agents" onClose={() => {}} onSave={async () => {}} />);
      `,
    },
    bundle: true, write: false, jsx: "automatic", logLevel: "silent",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".woff2": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "@shared": path.join(root, "src/shared") },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.route("https://example.test/", (route) => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
    await page.goto("https://example.test/");
    await page.addScriptTag({ content: outputFiles[0].text });
    const open = (agy, pi) => page.evaluate(([agy, pi]) => {
      Object.assign(window, { agy, pi });
      window.open();
    }, [agy, pi]);
    const list = page.getByRole("listbox", { name: "Agent", exact: true });
    const add = page.getByRole("button", { name: "Add an account" });
    const fold = page.getByText("Other providers and settings", { exact: true });
    const settings = page.getByRole("button", { name: "Open Capability Center" });

    await open("signed-out", {});
    await expect(list).toBeVisible();
    await expect(add).toHaveCount(0);
    await expect(settings).toBeHidden();
    await fold.click();
    await expect(settings).toBeVisible();

    await open("unknown", {});
    await expect(page.getByRole("button", { name: "Check login" })).toBeVisible();
    await expect(add).toBeVisible();
    await expect(list).toHaveCount(0);
    await expect(fold).toBeHidden();

    for (const [error, text] of [["Profiles unreadable.", "Profiles unreadable."], ["throw", "Couldn’t load Pi’s Google profiles."]]) {
      await open("signed-out", { list: error });
      await expect(page.getByRole("alert")).toContainText(text);
      await expect(add).toBeVisible();
      await expect(list).toHaveCount(0);
      if (error !== "throw") continue;
      await page.evaluate(() => { window.pi = {}; });
      await page.getByRole("button", { name: "Refresh profiles" }).click();
      await expect(list).toBeVisible();
    }

    // A sign-in that failed is not a failed read: it stays in its own panel.
    await open("signed-out", { login: "Google sign-in failed." });
    await list.getByRole("option", { name: /Google AI Ultra/ }).click();
    await page.getByPlaceholder("Work or Personal").fill("Work");
    await page.getByRole("button", { name: "Sign in with Google", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Google sign-in failed.");
    await expect(add).toHaveCount(0);

    // Accounts still loading: the other settings stay reachable.
    await page.evaluate(() => { window.inspect = new Promise(() => {}); });
    await open("signed-out", {});
    await expect(page.getByText("Loading accounts…")).toBeVisible();
    await fold.click();
    await expect(settings).toBeVisible();
    assert.deepEqual(errors, []);
    console.log("PASS first account list, failed Google reads, failed sign-in and loading");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
