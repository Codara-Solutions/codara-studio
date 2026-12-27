const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-discover-"));
const home = path.join(tmp, "home");
const repo = path.join(tmp, "checkout");
let cwd = path.join(repo, "nested");
const homes = { home };
for (const runtime of ["claude", "codex", "grok", "pi"]) homes[runtime] = path.join(tmp, "managed", runtime);
const target = { paneId: "test", sessionId: "one", identity: "current" };
let current = target.identity;
let onRead = () => {};
let reads = 0;
let activeClaude;
const mocks = {
  "node:fs": { ...fs, promises: { ...fs.promises, readFile: async (file, ...args) =>
    file === "/proc/34/environ"
      ? ["SPARK_PANE_ID=test", "HOME=" + home, "CLAUDE_CONFIG_DIR=" + (activeClaude || homes.claude),
         "CODEX_HOME=" + homes.codex, "PI_CODING_AGENT_DIR=" + homes.pi, "GROK_HOME=" + homes.grok].join("\0")
      : fs.promises.readFile(file, ...args) } },
  "./terminal-foreground": { foregroundProcessGroup: async pid => pid === 12 ? 34 : null },
  "./pty-manager": {
    sessionResourceHomes: () => homes,
    hibernationSessionInfo: () => ({ pid: 12, remote: false }),
  },
  "./pi-session-tracker": {
    processCwds: async pids => {
      assert.deepEqual(pids, [34]);
      reads++;
      const observed = cwd;
      onRead();
      return new Map([[34, observed]]);
    },
  },
};
const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(root, "src/main/pane-chat-discovery.ts")],
  write: false, platform: "node", format: "cjs", bundle: true, external: Object.keys(mocks),
  alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", outputFiles[0].text)(compiled, name => mocks[name] ?? require(name));
const { discoverPaneChat, paneChatCommandCollision } = compiled.exports;
const verify = async query => query.identity === current;
const discover = runtime => discoverPaneChat({ ...target, runtime }, verify);
const collision = (runtime, text) => paneChatCommandCollision({ ...target, runtime }, text);
const names = async runtime => (await discover(runtime)).entries.map(entry => entry.insertText).sort();
function write(base, file, text = "") {
  const full = path.join(base, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}
function skill(base, directory, yaml = "description: test") {
  write(base, directory + "/SKILL.md", "---\r\n" + yaml + "\r\n---\r\nPrivate instructions.");
}

async function check() {
  // A worktree has a .git file. Neither higher ancestors nor sibling folders
  // are sources, even when the renderer supplies its own paths.
  write(repo, ".git", "gitdir: ../other");
  skill(tmp, ".agents/skills/parent");
  skill(repo, "other/.agents/skills/sibling");
  skill(repo, ".agents/skills/common");
  skill(cwd, ".agents/skills/nested");
  skill(cwd, ".claude/skills/service", "name: service\ndescription: >-\n  Check the\n  service.");
  skill(cwd, ".claude/skills/background", "name: invisible\nuser-invocable: false # background only");
  skill(cwd, ".claude/skills/invalid", 'name: "bad\\nescape"');
  write(repo, ".claude/commands/team/start.md", "---\nname: wrong\ndescription: Start work\n---\nPrivate instructions.");
  write(repo, ".claude/commands/unsafe name.md");
  write(repo, ".claude/commands/service.md");
  skill(home, ".claude/skills/other-account");
  skill(homes.claude, "skills/review", "name: check\ndescription: Personal copy");
  skill(homes.claude, "skills/private", "user-invocable: false");
  skill(repo, ".claude/skills/private");
  skill(repo, ".claude/skills/check", "description: Project copy");
  const { entries: claude, ownReport } = await discoverPaneChat({ ...target, runtime: "claude", cwd: tmp, home }, verify);
  assert.deepEqual(claude, [
    { name: "check", kind: "skill", scope: "user", description: "Personal copy", insertText: "/check" },
    { name: "service", kind: "skill", scope: "project", description: "Check the service.", insertText: "/service" },
    { name: "team:start", kind: "command", scope: "project", description: "Start work", insertText: "/team:start" },
  ]);
  assert.equal(ownReport, false);
  const custom = path.join(repo, ".claude/commands/report.md");
  write(repo, ".claude/commands/report.md", "---\nargument-hint: [quarter] [format]\n---\nPrivate instructions.");
  const unreadable = await discover("claude");
  assert.ok(!unreadable.entries.some(entry => entry.insertText === "/report"));
  assert.equal(unreadable.ownReport, true, "a command we cannot parse still owns its name");
  assert.equal((await discover("codex")).ownReport, false, "Codex has no custom /report");
  fs.rmSync(custom);
  assert.equal(await collision("claude", "/invisible"), true);
  assert.equal(await collision("claude", "/model"), false);
  if (process.platform === "linux") {
    activeClaude = path.join(tmp, "switched");
    write(activeClaude, "commands/model.md", "Override");
    assert.equal(await collision("claude", "/model"), true, "use the live account");
    assert.ok((await names("claude")).includes("/model"));
    activeClaude = null;
  }
  skill(repo, ".claude/skills/custom", "'name': model # override\nuser-invocable: false");
  assert.equal(await collision("claude", "/model next"), true, "never trust a previously discovered list");

  skill(home, ".codex/skills/wrong");
  skill(homes.codex, "skills/.system/bundled");
  skill(homes.codex, "skills/local");
  write(homes.codex, "prompts/fix.md", "Private instructions.");
  skill(home, ".agents/skills/common");
  assert.deepEqual(await names("codex"), ["$bundled", "$common", "$local", "$nested", "/prompts:fix"]);
  assert.equal(await collision("codex", "/model"), false);

  skill(cwd, ".pi/skills/tools/deep");
  write(cwd, ".pi/skills/one.md", "---\ndescription: standalone\n---\nPrivate instructions.");
  write(cwd, ".pi/prompts/start.md");
  write(home, ".pi/agent/prompts/not-pinned.md");
  write(homes.pi, "prompts/audit.md");
  assert.deepEqual(await names("pi"), ["/audit", "/skill:common", "/skill:deep", "/skill:nested", "/skill:one", "/start"]);
  assert.equal(await collision("pi", "/deep"), false);

  skill(repo, ".grok/skills/review");
  write(homes.grok, "commands/run.md");
  write(home, ".grok/commands/wrong.md");
  assert.deepEqual(await names("grok"), ["/check", "/common", "/nested", "/other-account", "/private", "/review", "/run", "/service"]);
  skill(home, ".gemini/config/skills/report");
  skill(home, ".gemini/antigravity-cli/skills/old");
  assert.deepEqual(await names("antigravity"), ["/common", "/nested", "/old", "/report"]);

  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(homes.grok, "commands"), path.join(homes.claude, "commands"), "dir");
    assert.ok((await names("claude")).includes("/run"), "managed command roots may be symlinks");
    fs.symlinkSync(path.join(tmp, ".agents/skills/parent"), path.join(cwd, ".agents/skills/escape"), "dir");
    fs.symlinkSync(path.join(homes.grok, "commands/run.md"), path.join(repo, ".claude/commands/escape.md"));
    assert.ok(!(await names("claude")).includes("/escape"));
    assert.ok(!(await names("codex")).includes("$parent"));
    assert.equal(await collision("claude", "/usage"), true, "ambiguous scan must not authorize Enter");
  }
  cwd = home;
  assert.ok(!(await names("claude")).includes("/other-account"), "a home pane does not inherit another profile");
  cwd = path.join(tmp, "plain-folder");
  fs.mkdirSync(cwd);
  assert.deepEqual(await names("antigravity"), ["/old", "/report"], "no .git means current directory only");
  onRead = () => { cwd = repo; };
  assert.deepEqual(await discover("codex"), { entries: [], ownReport: true }, "workspace changed during discovery");
  onRead = () => { current = "replaced"; };
  assert.deepEqual(await discover("codex"), { entries: [], ownReport: true }, "identity changed during discovery");
  const before = reads;
  assert.deepEqual(await discover("codex"), { entries: [], ownReport: true }, "stale pane");
  assert.equal(reads, before, "no filesystem discovery for stale panes");
}

check().then(() => console.log("pane chat discovery ok")).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
