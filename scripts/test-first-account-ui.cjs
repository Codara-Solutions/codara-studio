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
          preferences: stub({ load: async () => ({ keybindings: {} }) }),
          piSubscriptions: stub({ status: async () => window.overview ?? overview }),
          nativeCliAccounts: stub({ inspect: async () => window.inspect ?? { runtimes: [] } }),
          antigravity: stub({ account: async () => ({ state: await window.agy, quotas: [] }) }),
          servers: stub({ launchArgs: stub({}) }),
          piProviders: stub({ google: async ({ kind }) => {
            const error = await window.pi[kind];
            if (error === "throw") throw Error("ipc");
            return { available: window.pi.available ?? true, profiles: window.pi.profiles ?? [], signingIn: window.pi.signingIn, error };
          } }),
        };
        window.spark = new Proxy(spark, { get: (target, key) => target[key] ??= stub({}) });
        const view = createRoot(document.querySelector("main"));
        let instance = 0;
        window.open = () => view.render(<SettingsDialog key={++instance} settings={{}} shells={[]} defaultShell=""
          workspaceCwd="/tmp" onClose={() => {}} onSave={async () => {}} />);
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
    const tab = (name) => page.getByRole("tab", { name });
    const fold = page.getByText("Other providers and settings", { exact: true });
    const settings = page.getByRole("button", { name: "Open Capability Center" });

    await open("signed-out", {});
    await page.getByRole("navigation").getByRole("button", { name: "Accounts", exact: true }).click();
    await expect(list).toBeVisible();
    await expect(add).toHaveCount(0);
    await expect(settings).toBeHidden();
    await fold.click();
    await expect(settings).toBeVisible();

    const loading = page.getByText("Loading accounts…");
    const pauseRead = (which) => page.evaluate((which) => {
      const read = new Promise((resolve) => { window.answer = resolve; });
      window.agy = which === "agy" ? read : "signed-out";
      window.pi = which === "pi" ? { list: read, profiles: [{ id: "p", label: "Existing" }] } : {};
      window.open();
    }, which);

    await pauseRead("pi");
    await expect(loading).toBeVisible();
    await expect(list).toHaveCount(0);
    await page.evaluate(() => window.answer());
    await expect(page.getByText("Existing", { exact: true })).toBeVisible();
    await expect(list).toHaveCount(0);

    await pauseRead("agy");
    await expect(loading).toBeVisible();
    await expect(list).toHaveCount(0);
    await page.evaluate(() => window.answer("signed-in"));
    await expect(page.getByText("On this computer", { exact: true })).toBeVisible();

    // On timeout the full manager is usable. A late reply cannot close it.
    await pauseRead("agy");
    await expect(loading).toBeVisible();
    await tab(/Codex/).click();
    await add.press("Enter");
    const account = page.getByPlaceholder("Account name (optional)");
    await expect(account).toBeFocused();
    await account.fill("Work");
    await page.evaluate(() => window.answer("signed-out"));
    await expect(tab(/Codex/)).toHaveAttribute("aria-selected", "true");
    await expect(account).toHaveValue("Work");

    await open("signed-out", { available: false });
    await list.getByRole("option", { name: /Google AI Ultra/ }).click();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(list).toBeVisible();
    await expect(page.getByText("Google AI Ultra in Pi", { exact: true })).toBeHidden();

    await open("unknown", {});
    await expect(page.getByRole("button", { name: "Check login" })).toBeVisible();
    await expect(tab(/Codex/)).toBeVisible();
    await expect(list).toHaveCount(0);
    await expect(fold).toBeHidden();

    // Refreshing Antigravity must preserve both a draft Pi name and the
    // cancellation control for a pending local sign-in.
    const google = page.getByRole("region", { name: "Google", exact: true });
    const pi = page.getByRole("region", { name: "Google AI Ultra in Pi" });
    for (const submit of [false, true]) {
      await open("unknown", {});
      await tab(/^Pi,/).click();
      await pi.getByRole("button", { name: "Add profile" }).click();
      const name = pi.getByPlaceholder("Work or Personal");
      await name.fill("Team");
      await page.evaluate(() => {
        window.agy = "signed-out";
        window.pi.login = new Promise(() => {});
      });
      if (submit) await pi.getByRole("button", { name: "Sign in with Google" }).click();
      await tab(/Antigravity/).click();
      await google.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(google.getByText("Sign in with Google on this computer.")).toBeVisible();
      await tab(/^Pi,/).click();
      await expect(name).toHaveValue("Team");
      await expect(list).toHaveCount(0);
      if (submit) {
        await expect(pi.getByText("Finish signing in to Pi in your browser.")).toBeVisible();
        await pi.getByRole("button", { name: "Cancel" }).click();
        await expect(name).toBeEnabled();
      }
      await pi.getByRole("button", { name: "Cancel" }).click();
      await expect(list).toBeVisible();
    }

    for (const [error, text] of [["Profiles unreadable.", "Profiles unreadable."], ["throw", "Couldn’t load Pi’s Google profiles."]]) {
      await open("signed-out", { list: error });
      await expect(page.getByRole("alert")).toContainText(text);
      await expect(tab(/Codex/)).toBeVisible();
      await expect(list).toHaveCount(0);
      if (error !== "throw") continue;
      await page.evaluate(() => { window.pi = {}; });
      await page.getByRole("button", { name: "Refresh profiles" }).click();
      await expect(list).toBeVisible();
    }

    // Losing the last profile to a read error must keep the recovery controls.
    for (const error of ["Profiles unreadable.", "throw"]) {
      await open("signed-out", { profiles: [{ id: "p", label: "Work" }] });
      await pi.getByRole("button", { name: "Remove", exact: true }).click();
      await page.evaluate(remove => { window.pi = { remove }; }, error);
      await pi.getByRole("button", { name: "Remove profile" }).click();
      await expect(tab(/^Pi,.*check account status/)).toBeVisible();
      await expect(pi.getByRole("alert")).toBeVisible();
      await expect(list).toHaveCount(0);
    }
    await open("signed-out", { list: "Temporary failure" });
    await pi.getByRole("button", { name: "Add profile" }).click();
    await pi.getByPlaceholder("Work or Personal").fill("Personal");
    await page.evaluate(() => { window.pi = { profiles: [{ id: "p", label: "Personal" }] }; });
    await pi.getByRole("button", { name: "Sign in with Google" }).click();
    await expect(tab(/^Pi, 1 account$/)).toBeVisible();

    // A sign-in that failed is not a failed read: it stays in its own panel.
    await open("signed-out", { login: "Google sign-in failed." });
    await list.getByRole("option", { name: /Google AI Ultra/ }).click();
    await page.getByPlaceholder("Work or Personal").fill("Work");
    await page.getByRole("button", { name: "Sign in with Google", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Google sign-in failed.");
    await expect(add).toHaveCount(0);

    // A sign-in left running when Settings closed keeps its Cancel in view.
    await open("signed-out", { signingIn: true });
    await expect(tab(/^Pi,/)).toHaveAttribute("aria-selected", "true");
    await expect(pi.getByRole("button", { name: "Cancel" })).toBeVisible();

    // A Pi form closed on the full page, by Cancel or by signing in, does not
    // replace the agent list once the last account is gone.
    for (const finish of ["cancel", "sign in"]) {
      await open("signed-in", {});
      await google.getByRole("button", { name: "Add Google account" }).click();
      await tab(/Antigravity/).press("ArrowLeft");
      await tab(/Grok/).press("ArrowRight");
      await expect(tab(/Antigravity/)).toBeFocused();
      await google.getByRole("button", { name: /Google AI Ultra/ }).click();
      await expect(pi.getByPlaceholder("Work or Personal")).toBeFocused();
      await tab(/^Pi,/).press("ArrowLeft");
      await tab(/Antigravity/).press("ArrowRight");
      await expect(tab(/^Pi,/)).toBeFocused();
      if (finish === "cancel") await pi.getByRole("button", { name: "Cancel" }).click();
      else {
        await pi.getByPlaceholder("Work or Personal").fill("Work");
        await page.evaluate(() => { window.pi.profiles = [{ id: "p", label: "Work" }]; });
        await pi.getByRole("button", { name: "Sign in with Google" }).click();
        await expect(pi.getByText("Work", { exact: true })).toBeVisible();
        await page.evaluate(() => { window.pi.profiles = []; });
        await pi.getByRole("button", { name: "Remove", exact: true }).click();
        await pi.getByRole("button", { name: "Remove profile" }).click();
      }
      await page.evaluate(() => { window.agy = "signed-out"; });
      await tab(/Antigravity/).click();
      await google.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(list).toBeVisible();
    }

    // A search waits for a slow Google read instead of expiring before it.
    await pauseRead("agy");
    await page.getByRole("navigation").getByRole("button", { name: "General", exact: true }).click();
    const search = page.getByRole("combobox", { name: "Search settings" });
    await search.fill("OpenAI accounts");
    await search.press("Enter");
    await expect(loading).toBeVisible();
    await expect(tab(/Codex/)).toBeFocused();

    // A healthy first tab must not hide an account that needs the user.
    await page.evaluate(() => {
      const profile = (id, provider, state) => ({ id, provider, label: id, cliProfileId: "cli-" + id,
        connected: true, isDefault: true, terminal: { connected: true }, ...state });
      window.overview = { runtimeInstalled: true, runtimeSource: "user", connections: [], profiles: [
        profile("fine", "anthropic", { canRefresh: true }),
        profile("lapsed", "openai-codex", { expired: true, canRefresh: false }),
      ] };
    });
    await open("signed-out", {});
    await expect(tab(/Claude/)).toHaveAttribute("aria-selected", "true");
    await expect(tab(/Claude/)).toHaveAccessibleName("Claude Code, 1 account");
    await expect(tab(/Codex/)).toHaveAccessibleName("Codex, 1 account, check account status");
    await page.evaluate(() => { window.overview = undefined; });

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
