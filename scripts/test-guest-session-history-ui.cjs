#!/usr/bin/env node
// test-runner: heavy (launches headless Chromium)
"use strict";

// The real SSH launcher with an in-memory guest. No agent, host or disk sessions.
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");
const root = path.resolve(__dirname, "..");

async function main() {
  const build = await esbuild.build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import "./src/renderer/src/styles.css";
        import SessionLauncher from "./src/renderer/src/components/session-search/SessionLauncher";
        const make = (agent, title, age) => ({ agent, title, at: Date.now() - age * 60_000,
          key: agent, deleteTicket: agent === "codex" ? undefined : "ticket-" + agent });
        let rows = [make("pi", "Repair the parser", 5), make("omp", "Review the release", 20),
          make("codex", "Document the API", 86)];
        window.actions = [];
        window.spark = {
          machines: { tools: async () => ({ state: "connected", tools: ["pi", "omp"] }) },
          remote: { onStatus: () => () => {} },
          guestSessions: {
            list: async (id, text, offset, agents) => ({ ok: true, value: {
              rows: rows.filter(row => (!agents.length || agents.includes(row.agent)) && row.title.includes(text))
                .map(row => ({ ...row })), more: false, partial: false } }),
            preview: async () => ({ ok: true, value: { messages: [
              { role: "user", text: "Can you check the parser?" },
              { role: "assistant", text: "The parser handles empty lines now. All tests passed." },
            ] } }),
            remove: async (id, row) => {
              window.actions.push(["remove", id, row.key]);
              if (row.agent === "omp") return { ok: false, reason: "unknown" };
              rows = rows.filter(item => item.key !== row.key);
              return { ok: true, value: true };
            },
            resume: async (id, row) => ({ ok: true, value: "resume-" + row.agent }),
          },
        };
        createRoot(document.querySelector("main")).render(<SessionLauncher cwd={null} hints={{}}
          guest={{ workspaceId: "work", hostId: "demo-linux" }} onClose={() => {}}
          onGuestResume={(...args) => window.actions.push(["resume", ...args])} />);
      `,
      resolveDir: root, loader: "tsx",
    },
    bundle: true, write: false, outfile: "test.js", tsconfig: path.join(root, "tsconfig.web.json"),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch().catch((error) => {
    if (!String(error).includes("Executable doesn't exist")) throw error;
    console.log("SKIP guest history UI: Playwright Chromium is not installed");
  });
  if (!browser) return;
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(5000);
    page.on("pageerror", (error) => { throw error; });
    await page.route("https://fixture.invalid/", (route) => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
    await page.goto("https://fixture.invalid/");
    const source = (ext) => build.outputFiles.find((file) => file.path.endsWith(ext)).text;
    await page.addStyleTag({ content: source(".css") });
    await page.addScriptTag({ content: source(".js") });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const actions = () => page.evaluate(() => window.actions);
    const capture = async (name) => {
      const dir = process.env.CODARA_GUEST_CAPTURE;
      if (dir) await page.getByRole("dialog").screenshot({ path: path.join(dir, name + ".png") });
    };
    const options = page.getByRole("option");
    await button("Browse sessions").click();
    await expect(options).toHaveCount(3);
    await button("Filter by Pi").click();
    await expect(options).toHaveCount(1);
    await button("Filter by Oh My Pi").click();
    await expect(options).toHaveCount(2);
    await options.first().click();
    const remove = button("Delete…");
    await expect(remove).toBeEnabled();
    await capture("history");
    await remove.click();
    await expect(button("Cancel")).toBeFocused();
    await expect(page.locator(".sp-actions__ask")).toContainText("Pi transcript on demo-linux");
    await capture("confirm");
    await page.keyboard.press("Escape");
    await expect(remove).toBeVisible();
    await remove.click();
    await button("Refresh sessions").click();
    await expect(remove).toBeEnabled();
    assert.deepEqual(await actions(), [], "Escape and a fresh list both cancel the previous confirmation");
    await remove.click();
    await button("Delete permanently").click();
    await expect(options).toHaveCount(1);
    await options.first().click();
    await remove.click();
    await button("Delete permanently").click();
    await expect(page.getByText(/did not confirm deletion/)).toBeVisible();
    await expect(remove).toBeDisabled();
    await button("Filter by Pi").click();
    await button("Filter by Oh My Pi").click();
    await options.filter({ hasText: "Document" }).click();
    await expect(remove).toHaveCount(0);
    await page.getByRole("combobox").press("Enter");
    await expect.poll(actions).toEqual([
      ["remove", "work", "pi"], ["remove", "work", "omp"], ["resume", "codex", "resume-codex", "work"],
    ]);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    console.log("ok: filter, preview, confirm, cancel, refresh, remove once, handle a lost reply and resume");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
