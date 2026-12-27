"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const root = path.resolve(__dirname, "..");
const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "studio-agy-usage-"));
const outfile = path.join(dir, "usage.cjs");
require("esbuild").buildSync({ entryPoints: [path.join(root, "src/main/antigravity-usage.ts")],
  alias: { "@shared": path.join(root, "src/shared") }, bundle: true, platform: "node", outfile });
const { antigravityUsage, antigravityHistory, antigravityProjects } = require(outfile);
const folder = path.join(dir, "conversations");
fs.mkdirSync(folder);
const dbFile = path.join(folder, "session.db");
const db = new DatabaseSync(dbFile);
db.exec("CREATE TABLE trajectory_meta (cascade_id TEXT); INSERT INTO trajectory_meta VALUES ('session');" +
  "CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
const insert = db.prepare("INSERT INTO gen_metadata(data) VALUES (?)");
// chat_model (1) > usage (4) with input, output, cache writes, cache reads and thinking tokens.
const report = Buffer.from([10, 13, 34, 11, 16, 200, 1, 24, 21, 32, 3, 40, 35, 72, 10]);
insert.run(report);
insert.run(Buffer.from([18, 1, 1]));
db.close();
const expected = { usageScope: "request", inputTokens: 238, outputTokens: 21, cachedTokens: 35 };
const read = () => antigravityUsage("session", dir);
assert.deepEqual(read(), expected);
assert.deepEqual(read(), expected, "reopen without a running provider or an in-memory cache");
assert.deepEqual(fs.readdirSync(folder), ["session.db"], "no side files");
assert.equal(antigravityUsage("../session", dir), null);
assert.equal(antigravityUsage("continue", dir), null);
assert.equal(antigravityUsage("missing", dir), null);
const writer = new DatabaseSync(dbFile);
writer.exec("UPDATE trajectory_meta SET cascade_id = 'other'");
assert.equal(read(), null);
writer.exec("UPDATE trajectory_meta SET cascade_id = 'session'");
writer.prepare("INSERT INTO gen_metadata(data) VALUES (?)").run(report.subarray(0, 7));
assert.equal(read(), null, "truncated data fails closed");
writer.exec("DELETE FROM gen_metadata");
assert.equal(read(), null, "an undone request leaves no counts");
writer.close();

// Two protobuf tables carry the same usage. The steps have timestamps, and
// the corresponding generator entries have model names and request ids.
const bytes = (tag, body) => {
  const key = tag * 8 + 2;
  return [...(key < 128 ? [key] : [(key & 127) | 128, key >> 7]), body.length, ...body];
};
const stats = [...report.subarray(4), ...bytes(7, [1])];
const chat = [...bytes(4, stats), ...bytes(19, Buffer.from("gemini-test"))];
const clock = bytes(1, [8, 41]);
const history = new DatabaseSync(dbFile);
history.exec("CREATE TABLE steps (metadata BLOB)");
history.prepare("INSERT INTO gen_metadata(data) VALUES (?)").run(Buffer.from(bytes(1, chat)));
const step = history.prepare("INSERT INTO steps(metadata) VALUES (?)");
step.run(Buffer.from([...clock, ...bytes(9, stats)]));
step.run(Buffer.from([...clock, ...bytes(9, [16, 10, 24, 1, ...bytes(7, [2])])]));
step.run(Buffer.from(bytes(9, stats)));
history.close();
const rows = antigravityHistory(dbFile);
assert.equal(rows.length, 2, "ignore untimed steps and duplicate generator metadata");
assert.equal(rows[0].timestampMs, 41000);
assert.equal(rows[0].model, "gemini-test");
assert.deepEqual(rows[0].totals, {
  uncachedInputTokens: 200, cacheCreationTokens: 3, cachedInputTokens: 35, outputTokens: 21, reasoningTokens: 10,
});
assert.equal(rows[1].model, "Unknown model", "never borrow a model from a different request");
assert.deepEqual(fs.readdirSync(folder), ["session.db"]);
assert.equal(antigravityProjects(folder).size, 0);
const summary = new DatabaseSync(path.join(dir, "conversation_summaries.db"));
summary.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT)");
const { pathToFileURL } = require("node:url");
summary.prepare("INSERT INTO conversation_summaries VALUES (?,?)").run("session", JSON.stringify([pathToFileURL(dir).href]));
summary.close();
assert.equal(antigravityProjects(folder).get("session"), dir);
console.log("Antigravity session usage checks passed.");
