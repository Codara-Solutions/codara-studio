#!/usr/bin/env node
"use strict";

// Capture the complete model inputs, including the second split pass. Only
// Git runs for real, in an isolated repo with a local base ref and no remote.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

async function load(capture) {
  const root = path.resolve(__dirname, "..");
  const out = await esbuild.build({
    stdin: {
      contents: `
        export { generateCommitMessage } from "./src/main/git-commit-message";
        export { planSplitCommits } from "./src/main/git-split-commits";
        export { draftGitHubShare } from "./src/main/github-share";
      `,
      resolveDir: root,
    },
    platform: "node", format: "cjs", bundle: true, write: false,
    alias: { "@shared": path.join(root, "src/shared") },
    external: ["electron", "cpu-features", "ssh2"],
    plugins: [{
      name: "local-only",
      setup(build) {
        build.onResolve({ filter: /^\.\/(git-draft|storage|github-cli|github-publish|git-branches)$/ },
          () => ({ path: "stub", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `
          export const loadSettings = async () => ({ commitMessageModel: "FAKE_MODEL" });
          export const createGitHubCliAdapter = () => ({ resolveRepository: async () => ({ defaultBranch: "main" }) });
          export const runGitDraft = async input => capture(input);
          export const createBranch = null, publishGitHubWorktree = null, parsePublishInput = null;
        ` }));
      },
    }],
  });
  const mod = { exports: {} };
  new Function("module", "require", "capture", out.outputFiles[0].text)(mod, require, capture);
  return mod.exports;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-privacy-"));
  Object.assign(process.env, {
    HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(dir, "empty-config"),
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), value + "\n");
  const prompts = [];
  let groups;
  const take = () => {
    assert.ok(prompts.length);
    for (const input of prompts) assert.doesNotMatch(JSON.stringify(input), /FAKE_PRIVATE/);
    return prompts.splice(0).map(input => input.prompt);
  };
  try {
    const api = await load(input => {
      prompts.push(input);
      return groups && input.systemPrompt.startsWith("You group") ? { text: JSON.stringify({ groups }) } : null;
    });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "FAKE_AUTHOR");
    git("config", "user.email", "FAKE_AUTHOR@example.invalid");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.mkdirSync(path.join(dir, ".aws"));
    write("sub/ordinary.txt", "FAKE_ORIGINAL");
    write("start.txt", "FAKE_PUBLIC_RENAME\n".repeat(12));
    write("other.txt", "FAKE_BEFORE");
    write("auth.json", "FAKE_PRIVATE_OLD");
    write(".env.local", "FAKE_PRIVATE_SOURCE\n".repeat(12));
    write("before.txt", "FAKE_PRIVATE_DESTINATION\n".repeat(12));
    write("old.pem", "FAKE_PRIVATE_BRANCH_SOURCE\n".repeat(12));
    git("add", ".");
    git("commit", "-qm", "FAKE_BASE");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("mv", "old.pem", "renamed.txt");
    fs.appendFileSync(path.join(dir, "renamed.txt"), "FAKE_PRIVATE_BRANCH_EDIT\n");
    write(".env", "FAKE_PRIVATE_BRANCH");
    write("readme.md", "FAKE_PUBLIC_BRANCH");
    git("add", ".");
    git("commit", "-qm", "FAKE_BRANCH");

    write("auth.json", "FAKE_PRIVATE_STAGED");
    git("add", "auth.json");
    const summary = await api.generateCommitMessage(dir);
    assert.deepEqual(summary, { ok: true, message: "Update auth" });
    assert.match(take()[0], /auth\.json/);

    git("restore", "--staged", "auth.json");
    write("auth.json", "FAKE_PRIVATE_UNSTAGED");
    write(".aws/config", "FAKE_PRIVATE_STORE");
    write("other.txt", "FAKE_PUBLIC_UNSTAGED");
    write("new.txt", "FAKE_PUBLIC_NEW");
    write("server.KEY", "FAKE_PRIVATE_NEW");
    if (process.platform !== "win32") fs.symlinkSync("server.KEY", path.join(dir, "link.txt"));
    await api.generateCommitMessage(path.join(dir, "sub"));
    const [all] = take();
    assert.match(all, /FAKE_PUBLIC_UNSTAGED/);
    assert.match(all, /FAKE_PUBLIC_NEW/);

    git("mv", ".env.local", "now plain.txt");
    git("mv", "before.txt", "after.pem");
    git("mv", "start.txt", "finish.txt");
    fs.appendFileSync(path.join(dir, "finish.txt"), "FAKE_PUBLIC_RENAME_EDIT\n");
    fs.appendFileSync(path.join(dir, "now plain.txt"), "FAKE_PRIVATE_RENAME\n");
    fs.appendFileSync(path.join(dir, "after.pem"), "FAKE_PRIVATE_KEY\n");
    write("sub/ordinary.txt", "FAKE_PUBLIC_STAGED");
    git("add", "auth.json", "now plain.txt", "after.pem", "finish.txt", "sub/ordinary.txt");
    fs.appendFileSync(path.join(dir, "now plain.txt"), "FAKE_PRIVATE_AFTER_RENAME\n");
    await api.generateCommitMessage(dir);
    const [staged] = take();
    assert.match(staged, /FAKE_PUBLIC_STAGED/);
    assert.match(staged, /FAKE_PUBLIC_RENAME_EDIT/);
    assert.doesNotMatch(staged, /FAKE_PUBLIC_(UNSTAGED|NEW)/);

    groups = [
      { message: "FAKE_GROUP_A", files: ["sub/ordinary.txt", "finish.txt", "auth.json", "now plain.txt", "after.pem"] },
      { message: "FAKE_GROUP_B", files: ["other.txt", "new.txt", "server.KEY", ".aws/config", "link.txt"] },
    ];
    const plan = await api.planSplitCommits(dir);
    assert.equal(plan.source, "ai");
    assert.ok(plan.groups.some(g => g.files.includes("auth.json")));
    const [first, ...messages] = take();
    assert.match(first, /FAKE_PUBLIC_STAGED/);
    assert.match(first, /FAKE_PUBLIC_UNSTAGED/);
    assert.match(first, /FAKE_PUBLIC_NEW/);
    assert.equal(messages.length, 2);
    assert.ok(messages.some(p => p.includes("FAKE_PUBLIC_STAGED") && !p.includes("FAKE_PUBLIC_NEW")));
    assert.ok(messages.some(p => p.includes("FAKE_PUBLIC_NEW") && p.includes("FAKE_PUBLIC_UNSTAGED")));

    git("config", "status.renames", "false");
    const share = await api.draftGitHubShare(dir);
    assert.equal(share.source, "fallback");
    const [prompt] = take();
    assert.match(prompt, /FAKE_PUBLIC_BRANCH/);
    assert.match(prompt, /FAKE_PUBLIC_STAGED/);
    assert.match(prompt, /FAKE_PUBLIC_UNSTAGED/);

    // Each case starts from a commit holding a secret and an ordinary file.
    groups = null;
    const secret = Array.from({ length: 12 }, (_, n) => `FAKE_PRIVATE_LINE_${n}`).join("\n");
    const cases = {
      "renamed, nothing staged"() { move(); },
      "renamed, only the new name staged"() { move(); git("add", "settings.txt"); },
      "renamed, new name marked with add -N"() {
        git("config", "status.renames", "false");
        move();
        git("add", "-N", "settings.txt");
      },
      "never committed, then renamed"() {
        write("extra.env", secret);
        git("add", "extra.env");
        fs.renameSync(path.join(dir, "extra.env"), path.join(dir, "settings.txt"));
        git("add", "settings.txt");
      },
      "renamed in a change set over the rename limit"() {
        git("config", "diff.renameLimit", "1");
        move();
        fs.appendFileSync(path.join(dir, "settings.txt"), "FAKE_PRIVATE_EDIT\n");
        for (const n of [1, 2, 3]) {
          fs.rmSync(path.join(dir, `old${n}.txt`));
          write(`fresh${n}.txt`, `FAKE_FRESH_${n}`);
        }
        git("add", "-A");
      },
      "credential folders below the root"() {
        for (const name of ["stow/.aws/config", "deploy/.docker/config.json", "x/.ssh/deploy"]) {
          fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
          write(name, secret);
        }
      },
      "moved over a tracked file"() { move("old1.txt"); },
      "moved over a tracked file, staged"() { move("old1.txt"); git("add", "-A"); },
      "renamed and mostly rewritten, staged"() {
        move();
        write("settings.txt", "FAKE_PRIVATE_LINE_3\n" + "FAKE_PRIVATE_NEW\n".repeat(30));
        git("add", "-A");
      },
      "renamed with a second copy, staged"() {
        move();
        fs.copyFileSync(path.join(dir, "settings.txt"), path.join(dir, "copy.txt"));
        git("add", "-A");
      },
      "moved, with a new secret file in its place"() { move(); write(".env.local", "FAKE_PRIVATE_REPLACED"); },
      "moved, with a link left behind"() {
        move();
        if (process.platform !== "win32") fs.symlinkSync("settings.txt", path.join(dir, ".env.local"));
      },
      "marked binary, then renamed"() {
        write(".gitattributes", ".env* binary");
        move();
      },
      "a copy of a new secret file"() {
        write("new.env", secret);
        write("settings.txt", secret);
        git("add", "settings.txt");
      },
      "a new variable in the example file and the readme"() {
        write(".env.example", "FAKE_PUBLIC_VARIABLE=");
        write("readme.md", "FAKE_PUBLIC_VARIABLE=");
        git("add", "-A");
        return /FAKE_PUBLIC_VARIABLE=/;
      },
      "a secret file git stops tracking"() {
        git("rm", "-q", "--cached", ".env.local");
        write(".gitignore", ".env.local");
        write("feature.txt", "FAKE_PUBLIC_FEATURE");
        git("add", "feature.txt");
        return /FAKE_PUBLIC_FEATURE/;
      },
      "a secret file deleted next to a new file"() {
        fs.rmSync(path.join(dir, ".env.local"));
        write("feature.txt", "FAKE_PUBLIC_FEATURE");
        git("add", "feature.txt");
        return /FAKE_PUBLIC_FEATURE/;
      },
      "a folder replaced by a file"() {
        fs.rmSync(path.join(dir, "pkg"), { recursive: true });
        write("pkg", "FAKE_PUBLIC_FILE");
        return /FAKE_PUBLIC_FOLDER/;
      },
    };
    function move(to = "settings.txt") {
      fs.renameSync(path.join(dir, ".env.local"), path.join(dir, to));
    }
    for (const [name, change] of Object.entries(cases)) {
      for (const entry of fs.readdirSync(dir)) fs.rmSync(path.join(dir, entry), { recursive: true });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "FAKE_AUTHOR");
      git("config", "user.email", "FAKE_AUTHOR@example.invalid");
      git("config", "diff.relative", "true");
      fs.mkdirSync(path.join(dir, "pkg"));
      write("pkg/foo.txt", "FAKE_PUBLIC_FOLDER");
      write(".env.local", secret);
      write("ordinary.txt", "FAKE_BEFORE");
      for (const n of [1, 2, 3]) write(`old${n}.txt`, `FAKE_OLD_${n}`);
      git("add", ".");
      git("commit", "-qm", "FAKE_BASE");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      write("ordinary.txt", "FAKE_PUBLIC_EDIT");
      const expected = change() ?? /FAKE_PUBLIC_EDIT/;
      if (git("diff", "--cached", "--name-only").length) git("add", "ordinary.txt");
      for (const draft of ["generateCommitMessage", "planSplitCommits", "draftGitHubShare"]) {
        await api[draft](dir);
        try {
          for (const text of take()) assert.match(text, expected);
        } catch (error) {
          error.message = `${draft}, ${name}: ${error.message}`;
          throw error;
        }
      }
    }
    console.log("Git draft privacy: ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
