// test-runner: heavy
// Native Pi only sees this throwaway directory. The pinned runtime reads
// back the edit offline and the only HTTP listener is our loopback fixture.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const root = await fs.mkdtemp(join(tmpdir(), "studio-pi-providers-"));
  const home = join(root, "fake-home");
  const agent = join(home, "my-pi");
  const path = join(agent, "models.json");
  const authPath = join(agent, "auth.json");
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
    FAKE_PI_HEADER: "header-fixture", CODEX_HOME: join(home, ".codex"),
  });
  const calls = [];
  let refuse = false;
  const server = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization, req.headers["x-tenant"]]);
    if (refuse) {
      res.writeHead(401);
      return res.end("header-fixture");
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/v1/models"
      ? { data: [{ id: "local" }, { id: "lab/new" }, { id: "lab/new" }], has_more: true, last_id: "cursor" }
      : { data: [{ id: "next" }, { id: "https://invalid.example/" }, { id: "FAKE_secret" }, {}] }));
  });
  try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1/";
    const out = join(root, "providers.cjs");
    await esbuild.build({
      entryPoints: [resolve(__dirname, "../src/main/pi-providers.ts")],
      outfile: out, platform: "node", format: "cjs", bundle: true, logLevel: "silent",
      alias: { "@shared": resolve(__dirname, "../src/shared") },
    });
    const handlers = {};
    require(out).registerPiProvidersIpc((channel, fn) => { handlers[channel] = fn; });
    const request = async (method, input) => {
      const result = await handlers["pi-providers:" + method](null, input);
      assert.doesNotMatch(JSON.stringify(result), /FAKE_secret|header-fixture|!cat|127\.0\.0\.1/);
      return result;
    };
    assert.deepEqual((await request("list")).providers, []);
    await assert.rejects(fs.stat(agent), { code: "ENOENT" });
    await fs.mkdir(agent, { recursive: true });
    await fs.writeFile(join(home, "key"), "FAKE_secret\n", { mode: 0o600 });
    await fs.writeFile(authPath, "{}", { mode: 0o600 });
    const config = {
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {
        lab: { name: "Lab Provider", api: "openai-completions", baseUrl, apiKey: "!cat ~/key",
          headers: { "X-Tenant": "$FAKE_PI_HEADER" },
          models: [{ id: "local", name: "Hand tuned", reasoning: true }, { id: "offline" }] },
        other: { api: "openai-completions", baseUrl, apiKey: "!invalid-command", models: [{ id: "other" }] },
      },
    };
    const raw = JSON.stringify(config);
    await fs.writeFile(path, raw);
    const list = await request("list");
    const target = { id: "lab", revision: list.revision };
    assert.equal(list.providers[0].name, "Lab Provider");
    assert.deepEqual(list.providers[0].configured, ["local", "offline"]);
    assert.equal(calls.length, 0);
    const remote = await request("refresh", target);
    assert.deepEqual(remote.providers[0].discovered, ["lab/new", "local", "next"]);
    assert.deepEqual(calls, [
      ["/v1/models", "Bearer FAKE_secret", "header-fixture"],
      ["/v1/models?after_id=cursor", "Bearer FAKE_secret", "header-fixture"],
    ]);
    const unsupported = await request("refresh", { ...target, id: "other" });
    assert.match(unsupported.providers[1].issue, /never runs credential commands/);
    assert.equal(calls.length, 2);
    assert.ok((await request("edit", { ...target, action: "remove" })).error);
    const add = { ...target, action: "add", confirmed: true, models: ["lab/new", "next"] };
    assert.ok((await request("edit", { ...add, models: ["unlisted"] })).error);
    assert.equal(await fs.readFile(path, "utf8"), raw);
    const added = await request("edit", add);
    assert.equal(added.error, undefined);
    const backup = join(agent, added.backup);
    assert.equal(await fs.readFile(backup, "utf8"), raw);
    if (process.platform !== "win32") assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
    const updated = await fs.readFile(path, "utf8");
    config.providers.lab.models.push({ id: "lab/new" }, { id: "next" });
    assert.deepEqual(JSON.parse(updated), config);
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({
      modelsPath: path, authPath, allowModelNetwork: false, refreshOnCreate: false,
    });
    assert.equal(runtime.getModel("lab", "lab/new")?.api, "openai-completions");
    assert.equal(runtime.getModel("lab", "local")?.reasoning, true);
    assert.equal(runtime.getModel("lab", "next")?.baseUrl, baseUrl);
    console.log("PASS model discovery, credential isolation and offline Pi runtime");

    refuse = true;
    const stale = await request("edit", { ...target, action: "remove", confirmed: true });
    assert.match(stale.error, /changed/);
    const fresh = { id: "lab", revision: added.revision };
    const failed = await request("refresh", fresh);
    assert.match(failed.providers[0].issue, /401/);
    assert.deepEqual(failed.providers[0].configured, ["local", "offline", "lab/new", "next"]);
    assert.equal(await fs.readFile(path, "utf8"), updated);
    const removed = await request("edit", { ...fresh, action: "remove", confirmed: true });
    assert.equal(removed.error, undefined);
    assert.equal(await fs.readFile(join(agent, removed.backup), "utf8"), updated);
    delete config.providers.lab;
    assert.deepEqual(JSON.parse(await fs.readFile(path, "utf8")), config);
    assert.equal(await fs.readFile(authPath, "utf8"), "{}");
    assert.equal(await fs.readFile(join(home, "key"), "utf8"), "FAKE_secret\n");

    await fs.writeFile(path, '{"bad": FAKE_secret}');
    assert.ok((await request("list")).error);
    const protectedPath = join(process.env.CODEX_HOME, "models.json");
    await fs.mkdir(process.env.CODEX_HOME);
    await fs.writeFile(protectedPath, raw);
    process.env.PI_CODING_AGENT_DIR = process.env.CODEX_HOME;
    const guarded = await request("list");
    assert.ok((await request("edit", { ...fresh, revision: guarded.revision, action: "remove", confirmed: true })).error);
    assert.equal(await fs.readFile(protectedPath, "utf8"), raw);
    assert.deepEqual(await fs.readdir(process.env.CODEX_HOME), ["models.json"]);
    console.log("PASS fallback, confirmation, backups, stale edit and outside-write guard");
  } finally {
    server.close();
    await fs.rm(root, { force: true, recursive: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
