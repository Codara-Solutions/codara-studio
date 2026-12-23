#!/usr/bin/env node
"use strict";

// User MCP servers in Oh My Pi's own mcp.json, driven through the real
// main-process functions on a throwaway home. What must hold: a server can be
// added, listed, tested, edited and removed there; an edit keeps every field
// Studio does not show; and a copy that Oh My Pi (or the agent it leaves for)
// would read differently is refused with the file left byte for byte as it was.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "omp-mcp-"));
const CWD = path.join(HOME, "work", "project");
fs.mkdirSync(path.join(CWD, ".git"), { recursive: true });
os.homedir = () => HOME;
Object.assign(process.env, {
  HOME,
  CODEX_HOME: path.join(HOME, ".codex"),
  GROK_HOME: path.join(HOME, ".grok"),
  CLAUDE_CONFIG_DIR: path.join(HOME, ".claude"),
  CODARA_HOME_DIR: path.join(HOME, ".codarastudio"),
  SPARK_HOME_DIR: path.join(HOME, ".codarastudio"),
  OMP_TEST_VALUE: "from-environment",
});
const OMP_ENV = ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "PI_PROFILE", "OMP_PROFILE"];
for (const key of [...OMP_ENV, "SPARK_USER_DATA_DIR"]) delete process.env[key];
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));

const cache = new Map();
function load(file) {
  const resolved = path.resolve(file);
  if (cache.has(resolved)) return cache.get(resolved);
  const { outputText } = ts.transpileModule(fs.readFileSync(resolved, "utf8"), {
    fileName: resolved,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const loaded = new Module(resolved, module);
  loaded.filename = resolved;
  loaded.paths = Module._nodeModulePaths(path.dirname(resolved));
  const native = loaded.require.bind(loaded);
  loaded.require = (id) => {
    if (id.startsWith("@shared/")) return load(path.join(__dirname, "..", "src", "shared", `${id.slice(8)}.ts`));
    return id.startsWith(".") ? load(path.join(path.dirname(resolved), `${id}.ts`)) : native(id);
  };
  cache.set(resolved, loaded.exports);
  loaded._compile(outputText, resolved);
  cache.set(resolved, loaded.exports);
  return loaded.exports;
}

const main = path.join(__dirname, "..", "src", "main");
const sync = load(path.join(main, "agent-sync.ts"));
const probe = load(path.join(main, "mcp-probe.ts"));

const OMP = path.join(HOME, ".omp", "agent", "mcp.json");
const OMP_ALT = path.join(HOME, ".omp", "agent", ".mcp.json");
const OMP_PROJECT = path.join(CWD, ".omp", "mcp.json");
const CODARA = path.join(HOME, ".codarastudio", "mcp-servers.json");
const CLAUDE = path.join(HOME, ".claude", ".claude.json");
const CODEX = path.join(HOME, ".codex", "config.toml");
const SETTINGS = { agentDisabledMcpIds: [], agentDisabledSkillIds: [], agentMcpCoraManagerIds: [], agentMcpPiWorkerIds: [] };

const readText = (file) => fs.readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(readText(file));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
};
const reset = () => {
  for (const name of [".omp", ".codarastudio", ".claude", ".codex", ".gemini", ".mcp.json"]) {
    fs.rmSync(path.join(HOME, name), { recursive: true, force: true });
  }
  fs.rmSync(path.join(CWD, ".omp"), { recursive: true, force: true });
  fs.rmSync(path.join(CWD, ".mcp.json"), { force: true });
};
const list = () => sync.listAgentAssets({ cwd: CWD, settings: SETTINGS }).mcp;
const find = (name, runtime = "omp", scope = "user") =>
  list().find((item) => item.name === name && item.runtime === runtime && item.scope === scope);
const target = (runtime = "omp") =>
  sync.listMcpWriteTargets({ cwd: CWD }).find((item) => item.runtime === runtime && item.scope === "user");
const draftOf = (item) => {
  const { id: _id, targetId: _target, keptFields: _kept, ...draft } = sync.readMcpServerDetail({ id: item.id });
  return draft;
};
const save = (item, draft, targetId) => sync.saveMcpServer({
  cwd: CWD, targetId: targetId ?? sync.readMcpServerDetail({ id: item.id }).targetId, server: draft, replaceId: item?.id ?? null,
});
const install = (item, runtime) => sync.installAgentAssetToRuntime({ id: item.id, target: runtime });
const refuses = async (file, run, pattern) => {
  const before = readText(file);
  const result = await run();
  assert.equal(result.ok, false, "expected a refusal");
  assert.match(result.error, pattern);
  assert.equal(readText(file), before, `${path.basename(file)} changed`);
};

const failures = [];
let checks = 0;
async function check(name, fn) {
  checks += 1;
  reset();
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`not ok - ${name}\n${error.stack}`);
  }
}

const RICH = {
  $schema: "https://example.test/mcp-schema.json",
  mcpServers: {
    rich: {
      command: "node",
      args: ["server.js", "two\nlines", ""],
      env: { PLAIN: "one", TOKEN: "!print-token", COUNT: 3 },
      cwd: "/srv/rich",
      timeout: 1234,
      platforms: ["linux"],
      futureField: { nested: [1, 2] },
    },
    remote: { type: "http", url: "https://example.test/mcp", headers: { "X-One": "1" }, oauth: { clientId: "public" }, auth: { type: "oauth" } },
  },
  disabledServers: ["elsewhere"],
  enabledServers: ["other"],
  futureTopLevel: true,
};

(async () => {
  await check("a server is added, listed, edited, renamed and removed", async () => {
    write(CODARA, { mcpServers: {
      tickets: { type: "stdio", command: "node", args: ["tickets.js"], env: { MODE: "fast" } },
      web: { type: "streamable-http", url: "https://example.test/mcp", headers: { "X-Key": "${WEB_KEY}" } },
      events: { type: "sse", url: "https://example.test/sse" },
    } });
    for (const name of ["tickets", "web", "events"]) {
      const result = await install(find(name, "codara"), "omp");
      assert.deepEqual([result.ok, result.installed], [true, [name]], result.error);
    }
    assert.deepEqual(readJson(OMP).mcpServers, {
      tickets: { type: "stdio", command: "node", args: ["tickets.js"], env: { MODE: "fast" } },
      web: { type: "http", url: "https://example.test/mcp", headers: { "X-Key": "${WEB_KEY}" } },
      events: { type: "sse", url: "https://example.test/sse" },
    });
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(OMP).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(OMP)).mode & 0o777, 0o700);
    }
    assert.deepEqual(find("web").readBy, ["omp"]);
    assert.equal(find("events").mcpTransport, "sse");
    assert.equal(find("tickets").piDefinition, undefined);
    assert.equal(find("tickets", "codara").piDefinition, true);
    await refuses(OMP, () => install(find("web", "codara"), "omp"), /already exists/);

    const renamed = await save(find("tickets"), { ...draftOf(find("tickets")), name: "desk", args: ["desk.js"] });
    assert.equal(renamed.ok, true, renamed.error);
    assert.deepEqual(Object.keys(readJson(OMP).mcpServers).sort(), ["desk", "events", "web"]);
    assert.deepEqual(readJson(OMP).mcpServers.desk.args, ["desk.js"]);
    assert.equal((await sync.deleteAgentAsset({ id: find("desk").id })).ok, true);
    assert.equal(find("desk"), undefined);
    assert.ok(find("tickets", "codara"), "the source copy stays");
    write(CODARA, { mcpServers: { bare: { command: "node", args: [], env: {} } } });
    assert.equal((await install(find("bare", "codara"), "omp")).ok, true);
    assert.deepEqual(draftOf(find("bare")), draftOf(find("bare", "codara")));
  });

  await check("an edit and a removal keep everything Studio does not show", async () => {
    write(OMP, RICH);
    const detail = sync.readMcpServerDetail({ id: find("rich").id });
    assert.deepEqual(detail.keptFields, ["cwd", "timeout", "platforms", "futureField", "env.COUNT"]);
    const edited = await save(find("rich"), { ...draftOf(find("rich")), command: "bun", env: { PLAIN: "two", TOKEN: "!print-token" } });
    assert.equal(edited.ok, true, edited.error);
    const expected = structuredClone(RICH);
    Object.assign(expected.mcpServers.rich, { type: "stdio", command: "bun" });
    expected.mcpServers.rich.env.PLAIN = "two";
    assert.deepEqual(readJson(OMP), expected);
    await refuses(OMP, () => save(find("rich"), { name: "rich", transport: "http", url: "https://example.test/mcp" }), /cwd/);
    const remote = await save(find("remote"), { ...draftOf(find("remote")), url: "https://example.test/v2" });
    assert.equal(remote.ok, true, remote.error);
    expected.mcpServers.remote.url = "https://example.test/v2";
    assert.deepEqual(readJson(OMP), expected);
    await refuses(OMP, () => save(find("remote"), { name: "remote", transport: "stdio", command: "node" }), /login/);
    assert.equal((await sync.deleteAgentAsset({ id: find("rich").id })).ok, true);
    delete expected.mcpServers.rich;
    assert.deepEqual(readJson(OMP), expected);
  });

  await check("an entry other agents cannot hold stays in Oh My Pi", async () => {
    write(OMP, { mcpServers: { ...RICH.mcpServers,
      secret: { command: "node", env: { TOKEN: "!print-token" } },
      fallback: { command: "node", args: ["${PORT:-80}"] },
      indirect: { command: "node", env: { NOTE: "OMP_TEST_VALUE" } },
      header: { url: "https://example.test/mcp", headers: { Note: "OMP_TEST_VALUE" } },
      plain: { command: "node" },
    } });
    write(CLAUDE, { mcpServers: {} });
    for (const [name, reason] of [["rich", /timeout/], ["remote", /oauth/], ["secret", /runs a command/], ["fallback", /default/],
      ["indirect", /environment variable/], ["header", /environment variable/]]) {
      assert.equal(find(name).syncable, false);
      assert.equal(find(name).compatibility, "omp");
      await refuses(CLAUDE, () => install(find(name), "claude"), reason);
      await refuses(OMP, () => save(find(name), draftOf(find(name)), target("codara").id), reason);
      const imported = await sync.importMcpServersToCodara({ cwd: CWD, ids: [find(name).id] });
      assert.deepEqual(imported.imported, []);
      assert.match(imported.skipped[0], reason);
    }
    assert.equal(find("plain").syncable, true);
    assert.match((await save(find("fallback"), draftOf(find("fallback")))).copyProblem, /default/);
    assert.equal((await install(find("plain"), "claude")).ok, true);
    assert.equal(readJson(CLAUDE).mcpServers.plain.command, "node");
  });

  await check("a copy Oh My Pi would read differently is refused", async () => {
    write(OMP, { mcpServers: {} });
    write(CLAUDE, { mcpServers: {
      bang: { command: "node", env: { NOTE: "!important" } },
      empty: { command: "node", env: { NOTE: "" } },
      named: { command: "node", env: { NOTE: "OMP_TEST_VALUE" } },
      prefixed: { command: "node", env: { NOTE: "${env:HOME}" } },
      socket: { type: "ws", url: "https://example.test/ws" },
      helper: { type: "http", url: "https://example.test/mcp", headersHelper: "print-headers" },
      numeric: { command: "node", env: { PORT: 80 } },
      folder: { command: "node", cwd: "/srv/folder" },
    } });
    write(CODEX, [
      "[mcp_servers.limits]", 'command = "node"', "tool_timeout_sec = 5", "",
      "[mcp_servers.parked]", 'command = "node"', 'cwd = "/srv/parked"', 'env_vars = ["PARKED_KEY"]', "enabled = false", "",
    ].join("\n"));
    const cases = [
      ["bang", "claude", /as a command/], ["empty", "claude", /empty/], ["named", "claude", /environment variable/],
      ["prefixed", "claude", /\$\{env:VAR\}/], ["socket", "claude", /"ws"/], ["helper", "claude", /headersHelper/],
      ["numeric", "claude", /not text/], ["limits", "codex", /tool_timeout_sec/],
    ];
    for (const [name, runtime, reason] of cases) await refuses(OMP, () => install(find(name, runtime), "omp"), reason);
    // A move deletes the original, so it is held to the same rule.
    await refuses(CLAUDE, () => save(find("helper", "claude"), draftOf(find("helper", "claude")), target().id), /headersHelper/);
    assert.equal((await install(find("folder", "claude"), "omp")).ok, true);
    assert.equal((await install(find("parked", "codex"), "omp")).ok, true);
    assert.deepEqual(readJson(OMP).mcpServers, {
      folder: { type: "stdio", command: "node", cwd: "/srv/folder" },
      parked: { type: "stdio", command: "node", cwd: "/srv/parked", env: { PARKED_KEY: "${PARKED_KEY}" }, enabled: false },
    });
    assert.deepEqual(find("parked").readBy, []);
    await refuses(OMP, () => save(find("folder"), { ...draftOf(find("folder")), env: { NOTE: "!run" } }), /as a command/);
  });

  await check("entries Oh My Pi does not load say why, and its lists are respected", async () => {
    write(OMP, { mcpServers: {
      denied: { command: "node" }, off: { command: "node", enabled: "false" }, forced: { command: "node", enabled: false },
      streamable: { type: "streamable-http", url: "https://example.test/mcp" }, both: { command: "node", url: "https://example.test/mcp" },
      "my server": { command: "node" },
    }, disabledServers: ["denied", "blocked"], enabledServers: ["forced"] });
    for (const [name, reason] of [["denied", /disabledServers/], ["off", /enabled = false/], ["streamable", /streamable-http/], ["both", /both/]]) {
      assert.deepEqual(find(name).readBy, [], name);
      assert.match(find(name).readByNote, reason);
    }
    assert.deepEqual(find("forced").readBy, ["omp"]);
    assert.equal(sync.readMcpServerDetail({ id: find("streamable").id }), null);
    await refuses(OMP, () => save(find("denied"), { ...draftOf(find("denied")), name: "allowed" }), /Rename it in Oh My Pi/);
    write(OMP_ALT, { mcpServers: { blocked: { command: "node" } } });
    await refuses(OMP_ALT, () => save(find("blocked"), { ...draftOf(find("blocked")), name: "allowed" }, target().id), /Rename it in Oh My Pi/);
    assert.equal(readJson(OMP).mcpServers.allowed, undefined);
    write(CODARA, { mcpServers: { blocked: { command: "node" } } });
    await refuses(OMP, () => install(find("blocked", "codara"), "omp"), /turned off/);
    const spaced = await save(find("my server"), { ...draftOf(find("my server")), command: "bun" });
    assert.equal(spaced.ok, true, spaced.error);
    assert.equal(readJson(OMP).mcpServers["my server"].command, "bun");
    assert.equal(find("my server").syncable, false);
    await refuses(OMP, () => install(find("my server"), "claude"), /name/i);
    assert.equal((await sync.deleteAgentAsset({ id: find("streamable").id })).ok, true);
  });

  await check("every Oh My Pi file is found, and only those", async () => {
    write(OMP_ALT, { mcpServers: { alt: { command: "node", timeout: 9 } } });
    write(OMP_PROJECT, { mcpServers: { local: { command: "node", timeout: 7 } } });
    write(CODARA, { mcpServers: { alt: { command: "node" } } });
    assert.equal(find("alt").path, OMP_ALT);
    await refuses(OMP_ALT, () => install(find("alt", "codara"), "omp"), /already exists/);
    assert.equal(fs.existsSync(OMP), false);
    const migrated = await save(find("alt"), draftOf(find("alt")), target().id);
    assert.equal(migrated.ok, true, migrated.error);
    assert.equal(readJson(OMP).mcpServers.alt.timeout, 9);
    assert.deepEqual(readJson(OMP_ALT).mcpServers, {});
    const local = find("local", "omp", "workspace");
    assert.equal(local.path, OMP_PROJECT);
    await refuses(OMP_PROJECT, () => save(local, { ...draftOf(local), env: { API_TOKEN: "FAKE_literal" } }), /usually committed/);
    const moved = await save(local, draftOf(local), target().id);
    assert.equal(moved.ok, true, moved.error);
    assert.deepEqual(readJson(OMP).mcpServers.local, { command: "node", timeout: 7, type: "stdio" });
    assert.deepEqual(readJson(OMP_PROJECT).mcpServers, {});

    write(path.join(CWD, ".mcp.json"), { mcpServers: { shared: { command: "node" } } });
    await refuses(OMP, () => install(find("shared", "shared", "workspace"), "omp"), /private copy/);
    const forged = JSON.stringify({ kind: "mcp", runtime: "omp", scope: "user", name: "alt", path: CODARA });
    assert.equal(sync.readMcpServerDetail({ id: forged }), null);
    await refuses(CODARA, () => sync.deleteAgentAsset({ id: forged }), /Invalid/);
  });

  await check("a profile or an agent folder moves the file", async () => {
    write(CODARA, { mcpServers: { tickets: { command: "node" } } });
    const custom = path.join(HOME, "custom-agent");
    const cases = [
      [{ OMP_PROFILE: "work" }, path.join(HOME, ".omp", "profiles", "work", "agent")],
      [{ PI_CONFIG_DIR: ".omp-alt" }, path.join(HOME, ".omp-alt", "agent")],
      [{ PI_CODING_AGENT_DIR: custom }, custom],
    ];
    for (const [env, dir] of cases) {
      Object.assign(process.env, env);
      try {
        assert.equal((await install(find("tickets", "codara"), "omp")).ok, true);
        assert.equal(readJson(path.join(dir, "mcp.json")).mcpServers.tickets.command, "node");
        assert.equal(find("tickets").path, path.join(dir, "mcp.json"));
      } finally {
        for (const key of OMP_ENV) delete process.env[key];
      }
    }
    assert.equal(fs.existsSync(OMP), false);
  });

  await check("a file that cannot be read safely is never rewritten", async () => {
    write(CODARA, { mcpServers: { tickets: { command: "node" } } });
    for (const text of ['{ "mcpServers": { /* mine */ } }', "[]", '{ "mcpServers": [] }']) {
      write(OMP, text);
      await refuses(OMP, () => install(find("tickets", "codara"), "omp"), /Could not read/);
    }
    write(OMP, { mcp_servers: { ignored: { command: "node" } } });
    assert.equal(find("ignored"), undefined, "Oh My Pi does not read mcp_servers");
    assert.equal((await install(find("tickets", "codara"), "omp")).ok, true);
    assert.deepEqual(Object.keys(readJson(OMP)), ["mcp_servers", "mcpServers"]);
  });

  await check("the connection test follows Oh My Pi's value rules", async () => {
    const sdk = path.dirname(path.dirname(require.resolve("@modelcontextprotocol/sdk/client/index.js")));
    const fixture = path.join(HOME, "fixture.cjs");
    write(fixture, `
      const { Server } = require(${JSON.stringify(path.join(sdk, "server", "index.js"))});
      const { StdioServerTransport } = require(${JSON.stringify(path.join(sdk, "server", "stdio.js"))});
      const { ListToolsRequestSchema } = require(${JSON.stringify(path.join(sdk, "types.js"))});
      const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
      const tool = (name) => ({ name, inputSchema: { type: "object", properties: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [process.env.NAMED, process.env.FALLBACK, require("node:path").basename(process.cwd())].map(tool),
      }));
      server.connect(new StdioServerTransport());`);
    const marker = path.join(HOME, "command-ran");
    fs.mkdirSync(path.join(CWD, "sub"), { recursive: true });
    write(OMP, { mcpServers: {
      live: { enabled: false, command: process.execPath, args: [fixture], cwd: "sub", env: { NAMED: "OMP_TEST_VALUE", FALLBACK: "${OMP_TEST_UNSET:-spare}" } },
      blocked: { command: process.execPath, args: [fixture] },
      command: { command: process.execPath, args: [fixture], env: { TOKEN: `!touch ${marker}` } },
      foreign: { command: process.execPath, args: [fixture], env: { NOTE: "${env:OMP_TEST_VALUE}" } },
      login: { type: "http", url: "http://127.0.0.1:9/mcp", oauth: {} },
    }, enabledServers: ["live"], disabledServers: ["blocked"] });
    const context = { workspaces: [], piAgentDir: path.join(HOME, "pi-agent"), timeoutMs: 15_000 };
    const expected = ["from-environment", "spare", "sub"];
    const live = await probe.runMcpProbe({ cwd: CWD, id: find("live").id }, context);
    assert.equal(live.ok, true, live.error);
    assert.deepEqual(live.tools.map((tool) => tool.name), expected);
    const draft = { ...draftOf(find("live")), env: { ...draftOf(find("live")).env, FALLBACK: "edited" } };
    const edited = await probe.runMcpProbe({ cwd: CWD, id: find("live").id, draft }, context);
    assert.deepEqual(edited.tools.map((tool) => tool.name), ["from-environment", "edited", "sub"], edited.error);
    for (const [name, reason] of [["command", /runs a command/], ["login", /signs in/], ["foreign", /does not expand/], ["blocked", /disabledServers/]]) {
      const result = await probe.runMcpProbe({ cwd: CWD, id: find(name).id }, context);
      assert.equal(result.ok, false);
      assert.match(result.error, reason);
    }
    assert.equal(fs.existsSync(marker), false, "a test must never run a value command");
  });

  if (failures.length > 0) {
    console.error(`\n${failures.length} of ${checks} checks failed`);
    process.exit(1);
  }
  console.log(`\nall ${checks} Oh My Pi MCP checks passed`);
})();
