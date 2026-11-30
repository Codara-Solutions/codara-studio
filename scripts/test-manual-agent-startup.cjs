const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-startup-"));
  try {
    const outfile = path.join(dir, "startup.cjs");
    await esbuild.build({
      entryPoints: [path.resolve(__dirname, "../src/main/manual-agent-startup.ts")],
      bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent",
    });
    const { parseManualAgentStartupCommand, formatManualAgentStartup, startupCommandRunsUserAgent } = require(outfile);
    // agy and pi are the user's own CLIs typed into a shell, never a managed
    // launch, but an imported pull request checkout refuses them all the same.
    for (const command of ["agy", "agy --continue", "agy --mode plan", "pi", "pi --session x"]) {
      assert.equal(parseManualAgentStartupCommand(command), null, command);
    }
    for (const command of ["agy", "agy --continue", " /home/u/.local/bin/agy -c", "agy.exe", "pi", "PI.cmd --session x"]) {
      assert.equal(startupCommandRunsUserAgent(command), true, command);
    }
    for (const command of [undefined, "", "claude", "echo agy", "agyx", "pip install x", "./build.sh agy"]) {
      assert.equal(startupCommandRunsUserAgent(command), false, String(command));
    }
    const source = 'codex resume 12345678 --yolo -m gpt-5 -c "model_reasoning_effort=high"';
    const parsed = parseManualAgentStartupCommand(source);
    assert.ok(parsed);
    for (const unsafe of ["codex --yolo; touch marker", "codex --yolo $(whoami)", "codex --unknown"]) {
      assert.equal(parseManualAgentStartupCommand(unsafe), null);
    }
    // A handoff's first prompt: one quoted argument after `--`, only at the end.
    const note = "Read the handoff note C:\\Users\\A B\\.codarastudio\\session-handoffs\\n.md first. Then continue.";
    const prompted = parseManualAgentStartupCommand(`claude --dangerously-skip-permissions --session-id abc-123 -- '${note}'`);
    assert.deepEqual(prompted?.childArgv.slice(-2), ["--", note]);
    assert.equal(parseManualAgentStartupCommand(`codex --yolo -- '${note}'`)?.runtime, "codex");
    assert.equal(parseManualAgentStartupCommand(`grok --yolo --session-id abc -- '${note}'`)?.runtime, "grok");
    assert.equal(
      formatManualAgentStartup(prompted, "/usr/bin/claude", "bash").endsWith(`'--' '${note}'`),
      true,
      "the prompt is quoted again for the pane's shell, as one word",
    );
    for (const unsafe of [
      "codex --yolo -- 'a' 'b'",
      "codex --yolo -- '' ",
      "codex -- 'a' --yolo",
      "claude --dangerously-skip-permissions -- \"$(cat /tmp/x)\"",
      `codex --yolo -- '${"x".repeat(1025)}'`,
      "codex --yolo -- 'line\u0007bell'",
    ]) {
      assert.equal(parseManualAgentStartupCommand(unsafe), null, unsafe);
    }
    assert.equal(
      formatManualAgentStartup(parsed, "C:\\Program Files\\Codex\\codex.exe", "pwsh"),
      "& 'C:\\Program Files\\Codex\\codex.exe' 'resume' '12345678' '--yolo' '-m' 'gpt-5' '-c' 'model_reasoning_effort=high'",
    );
    assert.ok(formatManualAgentStartup(parsed, "C:\\Program Files\\Codex\\codex.cmd", "cmd")
      .startsWith('"C:\\Program Files\\Codex\\codex.cmd" "resume"'));
    // Codara's per-launch overrides go in front of the parsed arguments and
    // carry quotes, spaces and backslashes.
    const injected = {
      ...parsed,
      childArgv: [parsed.childArgv[0], "-c", `projects={'/a b/it"s'={trust_level='trusted'}}`, "-c", "C:\\dir\\", ...parsed.childArgv.slice(1)],
    };
    assert.ok(
      formatManualAgentStartup(injected, "codex.cmd", "cmd")
        .includes(`"-c" "projects={'/a b/it\\"s'={trust_level='trusted'}}" "-c" "C:\\dir\\\\" "resume"`),
      formatManualAgentStartup(injected, "codex.cmd", "cmd"),
    );

    // A Settings flag reaches cmd's own parse: an odd " would leave & outside
    // quotes and run a second command, and %NAME% expands even inside quotes.
    const withSettings = (value) => ({ ...parsed, childArgv: [parsed.childArgv[0], "--append-system-prompt", value, ...parsed.childArgv.slice(1)] });
    for (const [value, char] of [
      ['Keep lines under 80" wide & short', /contains &/],
      ["use %USERPROFILE%", /contains %/],
      ["shout!", /contains !/],
      ["a\nb", /new line/],
    ]) {
      assert.throws(() => formatManualAgentStartup(withSettings(value), "claude.exe", "cmd"), char, value);
    }
    assert.ok(formatManualAgentStartup(withSettings('say "hi" & leave'), "claude.exe", "cmd").includes('"say \\"hi\\" & leave"'), "an even number of quotes keeps & quoted");
    // PowerShell also ends a single-quoted string at a curly quote.
    assert.equal(
      formatManualAgentStartup({ runtime: "claude", childArgv: ["claude", "Don\u2019t; calc; \u2018x\u201A\u201B'"] }, "claude.exe", "pwsh"),
      "& 'claude.exe' 'Don\u2019\u2019t; calc; \u2018\u2018x\u201A\u201A\u201B\u201B'''",
    );

    if (process.platform !== "win32") {
      const binary = path.join(dir, "agent's tools $(false)", "codex");
      fs.mkdirSync(path.dirname(binary));
      fs.writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      for (const family of ["sh", "bash", "zsh", "fish"]) {
        const shell = spawnSync("which", [family], { encoding: "utf8" }).stdout.trim();
        if (!shell) continue;
        const command = formatManualAgentStartup(injected, binary, family);
        const args = family === "bash" ? ["--noprofile", "--norc", "-c", command]
          : family === "zsh" ? ["-f", "-c", command]
          : family === "fish" ? ["--no-config", "-c", command] : ["-c", command];
        const result = spawnSync(shell, args, {
          env: { PATH: "/usr/bin:/bin", HOME: dir }, encoding: "utf8", timeout: 5000,
        });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.stdout.trim().split("\n"), injected.childArgv.slice(1));
        console.log(`PASS ${family} launches the resolved executable and preserves injected and resume arguments`);
      }
    }
    console.log("PASS manual launch parsing and shell quoting");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
