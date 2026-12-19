"use strict";
const assert = require("node:assert/strict");
const { promisify } = require("node:util");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const fs = require("node:fs/promises");
const esbuild = require("esbuild");

async function main() {
  const root = resolve(__dirname, "..");
  const home = await fs.mkdtemp(join(tmpdir(), "omp-automation-test-"));
  const env = { HOME: home, USERPROFILE: home };
  const selector = "fixture/group/item:trial";
  const real = process.env.CODARA_TEST_OMP_CLI;
  const fake = () => assert.fail("use the promisified execFile");
  let output, probed;
  fake[promisify.custom] = async (_binary, args, options) => {
    assert.deepEqual(args, ["models", "ls", "--kind", "chat", "--json", "--no-extensions"]);
    assert.equal(options.env.HOME, home);
    assert.deepEqual(await fs.readdir(options.cwd), []);
    probed = options.cwd;
    return { stdout: output };
  };
  const mocks = {
    "../binary-resolver": { resolveBinary: async () => real ?? "omp" },
    "../env-sanitize": { processEnvWithoutElectronViteDev: () => ({ ...env }) },
    "../path-reconstruction": { injectEnrichedPath() {} },
    "node:child_process": real ? require("node:child_process") : { execFile: fake },
  };
  try {
    const result = await esbuild.build({
      entryPoints: [join(root, "src/main/orchestration/omp-models.ts")],
      bundle: true, write: false, platform: "node", format: "cjs",
      alias: { "@shared": join(root, "src/shared") }, external: Object.keys(mocks),
    });
    const loaded = {};
    new Function("module", "require", result.outputFiles[0].text)(loaded, key => mocks[key] ?? require(key));
    const { listOmpModels: list, ompAutomationArgs: args } = loaded.exports;
    const row = { provider: "fixture", kind: "chat", id: "group/item:trial", name: "Fixture", thinking: ["low", "high"] };
    if (real) {
      const agent = join(home, ".omp", "agent");
      await fs.mkdir(agent, { recursive: true });
      await fs.writeFile(join(agent, "models.yml"), JSON.stringify({ providers: {
        fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", auth: "none",
          models: [{ id: row.id, name: row.name, reasoning: true }] },
      } }));
    } else {
      output = JSON.stringify({ models: [null, { ...row, kind: "image" }, { ...row, id: "a b" },
        { ...row, compat: { extraBody: { privateValue: true } } }] });
    }
    const rows = await list();
    assert.deepEqual(rows.map(({ efforts, ...rest }) => rest), [{ id: selector, provider: "fixture", name: "Fixture" }]);
    assert.deepEqual(args(rows, selector, "high"), ["--model", selector, "--thinking", "high", "--no-session", "--print"]);
    assert.throws(() => args(rows, selector, "max"), /effort/);
    assert.throws(() => args(rows, row.id, "high"), /available provider/);
    assert.deepEqual(args([{ ...rows[0], efforts: [] }], selector, "medium"), ["--model", selector, "--no-session", "--print"]);
    if (!real) {
      assert.deepEqual(rows[0].efforts, ["low", "high"]);
      await assert.rejects(fs.stat(probed), { code: "ENOENT" });
      output = "sensitive parser diagnostic";
      await assert.rejects(list(), { message: "Cannot read the Oh My Pi model list. Check the installed CLI and its provider settings." });
    }
    console.log("Oh My Pi model discovery and automation arguments passed.");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
