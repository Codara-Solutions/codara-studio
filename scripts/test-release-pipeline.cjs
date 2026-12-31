"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const yaml = require("js-yaml");
const { createBundle, verifyBundle, hash } = require("./release-bundle.cjs");
const { publishBundle } = require("./publish-release-bundle.cjs");
const { releaseTag, sourceArtifact } = require("./release-github.cjs");

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codara-release-tests-"));
after(() => {
  assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
  fs.rmSync(temporary, { recursive: true, force: true });
});
const metadata = { version: "1.6.13", sha: "a".repeat(40), runId: "123" };

function fixture() {
  const root = fs.mkdtempSync(path.join(temporary, "case-"));
  const dist = path.join(root, "dist"), bundle = path.join(root, "bundle");
  fs.mkdirSync(dist);
  for (const name of ["Codara-1.6.13.dmg", "Codara-1.6.13.zip", "Codara-1.6.13.exe", "Codara-1.6.13.exe.blockmap"]) {
    fs.writeFileSync(path.join(dist, name), `binary contents of ${name}`);
  }
  for (const [name, binary] of [["latest.yml", "Codara-1.6.13.exe"], ["latest-mac.yml", "Codara-1.6.13.zip"]]) {
    const body = fs.readFileSync(path.join(dist, binary));
    fs.writeFileSync(path.join(dist, name), yaml.dump({ version: metadata.version,
      files: [{ url: binary, size: body.length, sha512: hash(body) }], path: binary, sha512: hash(body) }));
  }
  const manifest = createBundle(dist, bundle, metadata);
  return { dist, bundle, manifest };
}

function storageFixture() {
  const objects = new Map(), requests = [];
  let revision = 0, fail = () => false;
  const storage = async (method, name, body, headers = {}) => {
    requests.push({ method, name, headers });
    if (fail(method, name)) return { status: 503, headers: {}, body: Buffer.alloc(0) };
    const previous = objects.get(name);
    if (["GET", "HEAD"].includes(method)) return previous
      ? { status: 200, ...previous } : { status: 404, headers: {}, body: Buffer.alloc(0) };
    if ((headers["if-none-match"] === "*" && previous) ||
        (headers["if-match"] && headers["if-match"] !== previous?.headers.etag)) {
      return { status: 412, headers: {}, body: Buffer.alloc(0) };
    }
    objects.set(name, { body, headers: { ...headers, "content-length": String(body.length), etag: `"${++revision}"` } });
    return { status: 200, headers: {}, body: Buffer.alloc(0) };
  };
  return { storage, objects, requests, fail: (predicate) => { fail = predicate; } };
}

test("bundle seals both platforms, feeds and blockmaps with source identity", () => {
  const { bundle, manifest } = fixture();
  assert.deepEqual(verifyBundle(bundle, metadata), manifest);
  assert.ok(manifest.files.some((file) => file.name.endsWith(".blockmap")));
  assert.throws(() => verifyBundle(bundle, { runId: "999" }), /does not match/);
  assert.throws(() => verifyBundle(bundle, { sha: "b".repeat(40) }), /does not match/);
});

test("changed or extra artifacts cannot be published", () => {
  const { bundle } = fixture();
  fs.writeFileSync(path.join(bundle, "Codara-1.6.13.exe"), "changed");
  assert.throws(() => verifyBundle(bundle), /checksum mismatch/);
  fs.writeFileSync(path.join(bundle, "unexpected.exe"), "extra");
  assert.throws(() => verifyBundle(bundle), /Unexpected or missing/);
});

test("bundle creation rejects mismatching feed checksums and traversal", () => {
  const { dist } = fixture();
  const destination = path.join(path.dirname(dist), "invalid");
  fs.writeFileSync(path.join(dist, "Codara-1.6.13.exe"), "changed");
  assert.throws(() => createBundle(dist, destination, metadata), /Invalid feed checksum/);
  const feed = yaml.load(fs.readFileSync(path.join(dist, "latest.yml"), "utf8"));
  feed.files[0].url = "../outside.exe";
  fs.writeFileSync(path.join(dist, "latest.yml"), yaml.dump(feed));
  assert.throws(() => createBundle(dist, destination, metadata), /Unsafe artifact/);
});

test("a binary upload failure leaves both feeds untouched", async () => {
  const { bundle } = fixture(), remote = storageFixture();
  remote.fail((method, name) => method === "PUT" && name.endsWith(".exe"));
  await assert.rejects(publishBundle(bundle, remote.storage, metadata), /Upload/);
  assert.equal(remote.requests.some((r) => r.method === "PUT" && r.name.endsWith(".yml")), false);
});

test("partial publication resumes identical binaries and completes both feeds", async () => {
  const { bundle, manifest } = fixture(), remote = storageFixture();
  remote.fail((method, name) => method === "PUT" && name === "latest.yml");
  await assert.rejects(publishBundle(bundle, remote.storage, metadata), /Promote/);
  assert.ok(remote.objects.has("latest-mac.yml"));
  assert.ok(!remote.objects.has("latest.yml"));
  const before = new Map(remote.objects);
  remote.fail(() => false);
  await publishBundle(bundle, remote.storage, metadata);
  for (const file of manifest.files) assert.equal(hash(remote.objects.get(file.name).body), file.sha512);
  for (const [name, entry] of before) assert.equal(remote.objects.get(name), entry);
  const firstFeed = remote.requests.findIndex((r) => r.method === "PUT" && r.name.endsWith(".yml"));
  assert.ok(remote.requests.slice(0, firstFeed).filter((r) => r.method === "PUT").length >= 4);
  await publishBundle(bundle, remote.storage, metadata);
});

test("a newer feed aborts before any upload", async () => {
  const { bundle } = fixture(), remote = storageFixture();
  remote.objects.set("latest.yml", { body: Buffer.from("version: 1.7.0\n"), headers: { etag: '"new"' } });
  await assert.rejects(publishBundle(bundle, remote.storage, metadata), /roll back/);
  assert.ok(remote.requests.every((r) => r.method === "GET"));
});

test("same-version feed with different contents is not replaced", async () => {
  const { bundle } = fixture(), remote = storageFixture();
  remote.objects.set("latest.yml", { body: Buffer.from("version: 1.6.13\n"), headers: { etag: '"old"' } });
  await assert.rejects(publishBundle(bundle, remote.storage, metadata), /Published feed differs/);
});

test("existing binary without matching identity is not replaced", async () => {
  const { bundle } = fixture(), remote = storageFixture();
  const existing = { body: Buffer.from("different"), headers: { etag: '"existing"' } };
  remote.objects.set("Codara-1.6.13.exe", existing);
  await assert.rejects(publishBundle(bundle, remote.storage, metadata), /Refusing to overwrite/);
  assert.equal(remote.objects.get("Codara-1.6.13.exe"), existing);
  assert.ok(!remote.objects.has("latest.yml"));
});

test("feed promotion uses an ETag condition and fails if it changes", async () => {
  const { bundle } = fixture(), remote = storageFixture();
  for (const name of ["latest.yml", "latest-mac.yml"]) {
    remote.objects.set(name, { body: Buffer.from("version: 1.6.12\n"), headers: { etag: '"old"' } });
  }
  const storage = async (method, name, body, headers) => {
    if (method === "PUT" && name.endsWith(".yml")) {
      assert.equal(headers["if-match"], '"old"');
      remote.objects.get(name).headers.etag = '"concurrent"';
    }
    return remote.storage(method, name, body, headers);
  };
  await assert.rejects(publishBundle(bundle, storage, metadata), /HTTP 412/);
  assert.equal(remote.objects.get("latest-mac.yml").body.toString(), "version: 1.6.12\n");
});

function tagApi({ sha, newer = false, deny = false } = {}) {
  let ref = sha ? { object: { sha, type: "commit" } } : null;
  const calls = [];
  const api = async (route, method = "GET", body) => {
    calls.push({ route, method, body });
    if (route.startsWith("compare/")) return { status: "ahead" };
    if (route.startsWith("tags?")) return newer ? [{ name: "v1.6.14" }] : [];
    if (route.startsWith("git/ref/")) return ref;
    if (route === "git/refs") {
      if (deny) throw new Error("HTTP 403");
      ref = { object: { sha: body.sha, type: "commit" } };
      return ref;
    }
    throw new Error(`Unexpected request: ${route}`);
  };
  return { api, calls };
}

test("tagging is idempotent for the exact source commit", async () => {
  const { api, calls } = tagApi();
  await releaseTag(api, metadata, true);
  await releaseTag(api, metadata, true);
  await releaseTag(api, metadata, false);
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(calls.find((call) => call.method === "POST").body.sha, metadata.sha);
});

test("tag rejection, conflicting tag and superseded release fail closed", async () => {
  await assert.rejects(releaseTag(tagApi({ deny: true }).api, metadata, true), /403/);
  await assert.rejects(releaseTag(tagApi({ sha: "b".repeat(40) }).api, metadata, true), /different commit/);
  await assert.rejects(releaseTag(tagApi({ newer: true }).api, metadata, true), /newer release/);
  await assert.rejects(releaseTag(tagApi().api, metadata, false), /missing/);
  await assert.rejects(releaseTag(async () => ({ status: "diverged" }), metadata, true), /not on main/);
});

test("recovery accepts only the original main Release artifact", async () => {
  const run = { repository: { id: 42 }, head_repository: { id: 42 }, head_branch: "main",
    path: ".github/workflows/release.yml", event: "schedule", head_sha: metadata.sha };
  const artifact = { id: 57, name: "release-bundle", expired: false, workflow_run: { head_sha: metadata.sha } };
  const api = async (route) => route.includes("artifacts?") ? { artifacts: [artifact] } : run;
  assert.deepEqual(await sourceArtifact(api, "123", "42"), { sha: metadata.sha, artifactId: "57" });
  run.head_branch = "feature";
  await assert.rejects(sourceArtifact(api, "123", "42"), /main-branch/);
  run.head_branch = "main";
  run.event = "pull_request";
  await assert.rejects(sourceArtifact(api, "123", "42"), /main-branch/);
  run.event = "schedule";
  artifact.expired = true;
  await assert.rejects(sourceArtifact(api, "123", "42"), /unexpired/);
  await assert.rejects(sourceArtifact(api, "123; echo unsafe", "42"), /Invalid recovery/);
});

test("workflow isolates the App key and gates publication on a verified tag", () => {
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/release.yml"), "utf8"));
  assert.deepEqual(workflow.on.schedule, [{ cron: "17 2 * * *" }]);
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.equal(workflow.permissions.contents, "read");
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.match(workflow.jobs.prepare.if, /refs\/heads\/main/);
  assert.equal(workflow.jobs.tag.environment, "release-tag");
  const checks = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/ci.yml"), "utf8"));
  assert.ok(Object.hasOwn(checks.on, "workflow_call"));
  assert.equal(checks.permissions.contents, "read");
  assert.equal(workflow.jobs.test.uses, "./.github/workflows/ci.yml");
  assert.equal(workflow.jobs.test.secrets, undefined);
  assert.deepEqual(workflow.jobs.build.needs, ["prepare", "test"]);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name !== "tag") assert.doesNotMatch(JSON.stringify(job), /RELEASE_APP_PRIVATE_KEY/);
    const steps = name === "test" ? Object.values(checks.jobs).flatMap((part) => part.steps) : job.steps;
    for (const step of steps) {
      if (step.uses?.startsWith("actions/checkout@")) assert.equal(step.with["persist-credentials"], false);
    }
  }
  assert.doesNotMatch(JSON.stringify(workflow.jobs.build), /RELEASES_S3_/);
  assert.match(workflow.jobs.publish.if, /needs\.tag\.result == 'success'/);
  assert.ok(workflow.jobs.build.steps.find((step) => step.with?.name === "release-bundle"));
  assert.match(JSON.stringify(workflow.jobs.prepare), /Re-run failed jobs/);
});

test("Linux keeps smoke, hibernation and both Firefox versions behind one gate", () => {
  const { jobs } = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/ci-linux.yml"), "utf8"));
  const gate = jobs["test-linux"];
  assert.deepEqual(gate.needs, ["scope", "linux"]);
  assert.equal(gate.if, "${{ always() && !github.event.pull_request.draft }}");
  assert.equal(gate.steps[0].env.RESULT, "${{ needs.linux.result }}");
  const { strategy, steps } = jobs.linux;
  assert.equal(strategy["fail-fast"], false);
  const parts = strategy.matrix.include.map(({ part }) => part);
  for (const [part, pattern] of [["smoke", /empty-new-workspace/], ["smoke", /agent-hibernation.*@ci/],
    ["firefox", /firefox-release.*firefox-extension/], ["firefox", /firefox-esr.*firefox-extension/]]) {
    assert.equal(parts.filter((p) => p === part).length, 1);
    assert.equal(steps.find((s) => pattern.test(s.run))?.if, `matrix.part == '${part}'`);
  }
});

test("direct main pushes run release checks before the next nightly", () => {
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/ci.yml"), "utf8"));
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.on.pull_request.branches, ["main"]);
  // "test" is the required check. The suites run in two jobs (the macOS shards
  // and what is the same on every system), and between them they must cover both parts of the runner and all four typechecks.
  const { test: gate, ...halves } = workflow.jobs;
  assert.deepEqual(gate.needs.slice().sort(), ["scope", "test-any", "test-mac"]);
  assert.equal(gate.if, "${{ always() && !github.event.pull_request.draft }}");
  const parts = gate.needs.flatMap((name) =>
    halves[name].steps.filter((step) => step.run === "npm run test:all").map((step) => [name, step.env?.CODARA_TEST_PART]),
  );
  assert.deepEqual(parts, [["test-any", "once"], ["test-mac", "system"]]);
  const runs = halves["test-any"].steps.map((step) => step.run);
  for (const check of ["node", "web", "e2e", "pi-cora"]) assert.ok(runs.includes(`npm run typecheck:${check}`), check);
  // The suites run in shards, one at a time, and the shards cover them all.
  const mac = halves["test-mac"];
  const shards = mac.strategy.matrix.shard;
  const env = mac.steps.find((step) => step.run === "npm run test:all").env;
  assert.equal(env.CODARA_TEST_JOBS, "1");
  assert.equal(env.CODARA_TEST_SHARD, "${{ matrix.shard }}/${{ strategy.job-total }}");
  assert.deepEqual(shards, Array.from({ length: shards.length }, (_, i) => i + 1));
  assert.equal(mac.strategy["fail-fast"], false);
  // The suites that read out/ are all in the last shard, the one that builds.
  assert.equal(mac.steps.find((step) => step.run === "npm run build").if, "matrix.shard == strategy.job-total");
});

// On 26 Nov every push to a draft ran all three heavy workflows in full, 24
// runs each.
test("heavy workflows skip drafts, start on ready and only cancel pull request runs", () => {
  const dir = path.join(__dirname, "../.github/workflows");
  for (const [name, prefix] of [["ci.yml", "ci"], ["ci-linux.yml", "ci-linux"], ["budgets.yml", "budgets"]]) {
    const workflow = yaml.load(fs.readFileSync(path.join(dir, name), "utf8"));
    assert.deepEqual(workflow.on.pull_request.types, ["opened", "synchronize", "reopened", "ready_for_review"], name);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      assert.match(job.if ?? "", /^\$\{\{ ([^|]+ && )?!github\.event\.pull_request\.draft( && [^|]+)? \}\}$/, `${name}: ${id} runs on drafts`);
    }
    // main and dispatch runs each get their own group: a shared one would
    // drop a queued main run when a third arrives, even without cancelling.
    assert.equal(workflow.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}", name);
    // A prefix of its own: two workflows in one group would cancel each other.
    assert.equal(workflow.concurrency.group, `${prefix}-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.run_id }}`, name);
  }
  // "test" is required, and a skipped required check counts as passed: on a
  // draft the gate is skipped under another name, so no "test" check exists.
  const gate = yaml.load(fs.readFileSync(path.join(dir, "ci.yml"), "utf8")).jobs.test;
  assert.equal(gate.name, "${{ github.event.pull_request.draft && 'test (skipped, draft)' || 'test' }}");
});

// budgets.yml and ci-linux.yml kept filtering on the retired Cora branch for a
// week after work moved to main, so nothing checked main with them.
test("every branch-filtered push and pull request trigger covers main", () => {
  const dir = path.join(__dirname, "../.github/workflows");
  const files = fs.readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
  for (const required of ["budgets.yml", "ci-linux.yml", "ci.yml"]) assert.ok(files.includes(required), required);
  for (const name of files) {
    const triggers = yaml.load(fs.readFileSync(path.join(dir, name), "utf8")).on;
    for (const event of ["push", "pull_request", "pull_request_target"]) {
      const filter = triggers?.[event];
      if (filter?.branches !== undefined) {
        assert.ok(Array.isArray(filter.branches) && filter.branches.includes("main"), `${name}: on.${event}.branches ${JSON.stringify(filter.branches)} leaves out main`);
      }
      if (filter?.["branches-ignore"] !== undefined) {
        assert.ok(!filter["branches-ignore"].includes("main"), `${name}: on.${event}.branches-ignore leaves out main`);
      }
    }
  }
});

test("npm gets a version once, and only when the package exists", () => {
  const { npm } = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/release.yml"), "utf8")).jobs;
  assert.match(npm.if, /needs\.publish\.result == 'success'/);
  assert.equal(npm.environment, "npm");
  const check = npm.steps.find(({ id }) => id === "npm");
  const publishes = npm.steps.slice(npm.steps.indexOf(check) + 1);
  assert.ok(publishes.length && publishes.every((step) => step.if === "steps.npm.outputs.publish == 'true'"));
  const dir = fs.mkdtempSync(path.join(temporary, "npm-"));
  const run = (answer) => {
    fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
    const output = path.join(dir, "output");
    fs.writeFileSync(output, "");
    const { status } = spawnSync("bash", ["-e", "-c", check.run], {
      cwd: dir, env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, RELEASE_VERSION: "3.0.1" },
    });
    return [status, fs.readFileSync(output, "utf8").trim()];
  };
  assert.deepEqual(run(`echo '["3.0.0","3.0.10"]'`), [0, "publish=true"]);
  assert.deepEqual(run(`echo '["3.0.0","3.0.1"]'`), [0, ""], "a resumed release");
  assert.deepEqual(run(`echo '"3.0.1"'`), [0, ""], "npm answers one version without a list");
  assert.deepEqual(run("echo 'npm error code E404' >&2; exit 1"), [0, ""], "not there yet");
  assert.deepEqual(run("echo 'npm error code ETIMEDOUT' >&2; exit 1"), [1, ""]);
});

test("release summary distinguishes publication from skipped and failed runs", () => {
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/release.yml"), "utf8"));
  assert.equal(workflow.jobs.summary.if, "always()");
  assert.deepEqual(workflow.jobs.summary.needs, ["prepare", "test", "build", "tag", "publish", "npm"]);
  const script = workflow.jobs.summary.steps[0].run;
  const summary = path.join(temporary, "summary.md");
  for (const [publish, skipped, expected, message, npm = "skipped"] of [
    ["success", "false", 0, "updated successfully", "success"],
    ["success", "false", 1, "did not reach npm", "failure"],
    ["skipped", "true", 0, "were not updated"],
    ["failure", "false", 1, "did not finish publishing"],
    ["skipped", "false", 1, "did not finish publishing"],
  ]) {
    fs.writeFileSync(summary, "");
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: {
      PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, PREPARE_RESULT: "success",
      TEST_RESULT: "success", BUILD_RESULT: "success", TAG_RESULT: "success",
      PUBLISH_RESULT: publish, NPM_RESULT: npm, RELEASE_SKIPPED: skipped,
    } });
    assert.equal(result.status, expected, result.stderr);
    assert.ok(fs.readFileSync(summary, "utf8").includes(message));
  }
});
