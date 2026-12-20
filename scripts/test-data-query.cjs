#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const esbuild = require("esbuild");
const root = path.join(__dirname, "..");

function load(file) {
  const bundle = esbuild.buildSync({
    entryPoints: [path.join(root, file)], bundle: true, minify: true,
    alias: { "@shared": path.join(root, "src/shared") },
    platform: "node", format: "cjs", write: false,
  });
  const shim = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, shim, shim.exports);
  return shim.exports;
}

function table() {
  const { queryRows, summarize, nextSort } = load("src/renderer/src/components/file-preview/queryRows.ts");
  const rows = [["A", "02"], ["B", "11"], ["A", "3"], ["c"], ["C", "n/a"]];
  const filtered = (condition, value, sort = null, column = 1) =>
    queryRows(rows, (row, column) => row[column] ?? "", { column, condition, value }, sort);
  const asc = nextSort(null, 1);
  const desc = nextSort(asc, 1);
  assert.equal(nextSort(desc, 1), null);
  assert.deepEqual(filtered("≥", "3", asc), [rows[2], rows[1]]);
  assert.deepEqual(filtered("≤", "3", desc), [rows[2], rows[0]]);
  assert.deepEqual(filtered("equals", "2"), []);
  assert.deepEqual(filtered("contains", "C", null, 0), [rows[3], rows[4]]);
  assert.deepEqual(filtered("is empty", ""), [rows[3]]);
  assert.deepEqual(filtered(">", "bad input"), []);
  assert.equal(filtered("contains", "", desc).at(-1), rows[3]);
  assert.deepEqual(rows.map(row => row[0]), ["A", "B", "A", "c", "C"]);
  assert.deepEqual(summarize(["1", "2", "3", ""]).stats, { min: 1, max: 3, mean: 2, sum: 6 });
  const summary = summarize(["A", "B", "B", " "]);
  assert.equal(summary.stats, null);
  assert.deepEqual(summary.bars, [["B", 2], ["A", 1]]);
  assert.equal(summary.empty, 1);
  const histogram = summarize(["-1", "1", "2", "3", "7", "7"]);
  assert.equal(histogram.grouped, true);
  assert.deepEqual(histogram.bars, [["-1", 1], ["1 to 2", 2], ["3", 1], ["7", 2]]);
  const ids = ["9007199254740992", "9007199254740993"];
  assert.equal(summarize(ids).stats, null);
  assert.deepEqual(queryRows(ids, id => id, { column: 0, condition: ">", value: ids[0] }, null), [ids[1]]);
  console.log("PASS column filters, stable source rows, sorting and summary");
}

async function sqlite() {
  const { DatabaseSync } = require("node:sqlite");
  const { readSqlitePreview } = load("src/main/sqlite-preview.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-sqlite-"));
  const file = path.join(dir, "snapshot.db");
  try {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE "a"";--" ("i""d" integer, payload blob, missing text, computed AS (1 + 1));
      INSERT INTO "a"";--" VALUES(9007199254740993, x'00ff', NULL);
      CREATE TABLE other (value text);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=10000)
        INSERT INTO other SELECT i FROM n;
      CREATE VIEW expensive AS SELECT * FROM other CROSS JOIN other;
    `);
    db.close();
    const before = fs.readFileSync(file);
    const first = await readSqlitePreview(file);
    assert.deepEqual(first.tables, ['a";--', "other"]);
    assert.deepEqual(first.rows, [['i"d', "payload", "missing"], ["9007199254740993", "[BLOB · 2 bytes]", null]]);
    assert.equal(first.limited, true);
    const second = await readSqlitePreview(file, "other");
    assert.equal(second.active, 1);
    assert.equal(second.rows.length, 10001);
    assert.equal(second.limited, true);
    await assert.rejects(readSqlitePreview(file, "other; DROP TABLE other"), /no longer available/);
    await assert.rejects(readSqlitePreview(file, "expensive"), /no longer available/);
    await assert.rejects(readSqlitePreview("ssh://host/data.db"), /local SQLite/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(dir), ["snapshot.db"]);
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode=WAL; INSERT INTO other VALUES ('log only')");
      const checkpoint = await readSqlitePreview(file);
      assert.equal(checkpoint.checkpoint, true);
      assert.deepEqual(checkpoint.rows, first.rows);
    } finally {
      writer.close();
    }
    fs.writeFileSync(file, "other data");
    await assert.rejects(readSqlitePreview(file), /SQLite 3/);
    fs.truncateSync(file, 32 * 1024 * 1024 + 1);
    await assert.rejects(readSqlitePreview(file), /32 MB/);
    console.log("PASS SQLite reads a bounded snapshot, rejects arbitrary queries and leaves source bytes untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.versions.electron) {
  sqlite().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  table();
  // Exercise node:sqlite.deserialize in the same Node runtime as the app.
  execFileSync(require("electron"), [__filename], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit",
  });
}
