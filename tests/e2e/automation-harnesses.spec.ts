import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AutomationHarness } from "@shared/types";

test("automation schedules and Run now execute the saved CLI without a manager", async () => {
  test.skip(process.platform === "win32", "The fixture executables use a Node shebang.");
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "automation-cli-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const data = join(root, "user-data");
  for (const dir of [home, cwd, data]) await mkdir(dir);
  // The fake install uses Pi's real offline model reader. Only the CLI that
  // would send a prompt is a stub.
  const pi = resolve("node_modules/@earendil-works/pi-coding-agent");
  const { name, version } = JSON.parse(await readFile(join(pi, "package.json"), "utf8"));
  await writeFile(join(root, "package.json"), JSON.stringify({ name, version, bin: { pi: "pi" } }));
  await symlink(join(pi, "dist"), join(root, "dist"), "dir");
  await symlink(resolve("node_modules"), join(root, "node_modules"), "dir");
  const agent = join(home, ".pi", "agent");
  await mkdir(agent, { recursive: true });
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: {
    custom: { api: "openai-completions", baseUrl: "https://example.invalid", apiKey: "FAKE_local",
      models: [{ id: "Model-ID", reasoning: true }, { id: "First" }] },
  } }));
  const binaries: Record<string, string> = {};
  for (const name of ["claude", "codex", "grok", "pi", "agy"]) {
    const file = join(root, name);
    binaries[`CODARA_E2E_BIN_${name.toUpperCase()}`] = file;
    await writeFile(file, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (!args.includes("--model")) process.exit(0);
const input = fs.readFileSync(0, "utf8");
const prompt = "${name}" === "agy" ? JSON.parse(input).message.content : input;
fs.appendFileSync("calls", JSON.stringify({ name: "${name}", args, prompt, pid: process.pid }) + "\\n");
if (prompt === "fail") { console.error("fixture denied"); process.exit(7); }
if (prompt === "hold") { setTimeout(() => process.exit(1), 30000); }
else if ("${name}" === "agy") console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "answer agy" } }));
else if (args.includes("json")) console.log(JSON.stringify({ subtype: "success", result: "answer ${name}", total_cost_usd: 0.03 }));
else console.log("answer ${name}");
`, { mode: 0o700 });
  }
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, ...binaries, HOME: home, PI_CODING_AGENT_DIR: agent, SHELL: "/bin/sh", SPARK_E2E_BACKGROUND: "1",
      SPARK_USER_DATA_DIR: data, SPARK_HOME_DIR: data, CODARA_HOME_DIR: data, SPARK_SKIP_LEGACY_MIGRATION: "1" },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const models = await page.evaluate(() => window.spark.piProviders.automationModels());
    expect(models.find((m) => m.id === "custom/First")?.efforts).toEqual([]);
    expect(models.find((m) => m.id === "custom/Model-ID")?.efforts).toContain("high");
    const calls = async () => (await readFile(join(cwd, "calls"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const create = (harness: AutomationHarness, prompt: string, scheduled = false) =>
      page.evaluate(({ harness, prompt, cwd, scheduled }) => window.spark.scheduler.create({
        name: harness, input: { workspaceId: "test", workspaceName: "workspace", cwd },
        trigger: scheduled ? { kind: "interval", everyMs: 2000 } : { kind: "manual" },
        worker: { harness, model: "custom/Model-ID", effort: "high" },
        prompt: { template: prompt },
      }), { harness, prompt, cwd, scheduled });
    const run = (id: string) => page.evaluate((id) => window.spark.scheduler.runNow(id), id);
    const history = (id: string) => page.evaluate(async (id) => (await window.spark.scheduler.getDetail(id))?.job.history[0], id);
    for (const harness of ["claude", "codex", "grok", "pi", "antigravity"] as const) {
      const scheduled = harness === "codex";
      const job = await create(harness, "pass {{iteration}}\n$HOME stays literal", scheduled);
      if (!scheduled) await run(job.id);
      const name = harness === "antigravity" ? "agy" : harness;
      await expect.poll(() => history(job.id), { timeout: 15_000 }).toMatchObject({
        status: "complete", summary: expect.stringContaining(`answer ${name}`),
        continuationSource: scheduled ? "trigger" : "manual",
      });
      if (scheduled) await page.evaluate((id) => window.spark.scheduler.setEnabled(id, false), job.id);
      const call = (await calls()).at(-1);
      expect(call).toMatchObject({ name, prompt: "pass 0\n$HOME stays literal" });
      expect(call.args).toEqual(expect.arrayContaining(["--model", "custom/Model-ID", scheduled ? "model_reasoning_effort=high" : "high"]));
      expect(call.args.join(" ")).not.toMatch(/yolo|dangerously|approve|pass 0/);
    }
    const chain = await page.evaluate((cwd) => window.spark.scheduler.create({
      name: "chain", input: { workspaceId: "test", workspaceName: "workspace", cwd },
      trigger: { kind: "manual" },
      graph: {
        version: 1, entryNodeIds: ["a"], edges: [{ id: "ab", from: "a", to: "b" }],
        nodes: [
          { id: "a", kind: "worker", prompt: "first", worker: { harness: "pi", model: "First", effort: "medium" } },
          { id: "b", kind: "worker", prompt: "then {{node:a}}", worker: { harness: "grok", model: "Second", effort: "low" } },
        ],
      },
    }), cwd);
    await run(chain.id);
    await expect.poll(() => history(chain.id)).toMatchObject({ status: "complete", summary: expect.stringContaining("answer grok") });
    expect((await calls()).slice(-2)).toMatchObject([{ name: "pi", prompt: "first" }, { name: "grok", prompt: "then answer pi" }]);
    const first = (await calls()).at(-2);
    expect(first.args).toEqual(expect.arrayContaining(["--provider", "custom", "--model", "custom/First"]));
    expect(first.args).not.toContain("--thinking");
    const failed = await create("claude", "fail");
    await run(failed.id);
    await expect.poll(() => history(failed.id)).toMatchObject({ status: "failed", summary: expect.stringContaining("fixture denied") });
    const held = await create("grok", "hold");
    await run(held.id);
    await expect.poll(async () => (await calls()).at(-1)?.prompt).toBe("hold");
    const { pid } = (await calls()).at(-1);
    await page.evaluate((id) => window.spark.scheduler.stop(id), held.id);
    await expect.poll(() => history(held.id)).toMatchObject({ status: "cancelled" });
    await expect.poll(() => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }).toBe(false);
    expect(await calls()).toHaveLength(9);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
