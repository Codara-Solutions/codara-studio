"use strict";

const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const path = require("node:path");

// An extensionless import can pick a different .ts file before the intended
// .tsx component on a case-insensitive filesystem.
const modules = new Map();
for (const file of readdirSync(path.resolve(__dirname, "../src"), { recursive: true })) {
  if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
  const key = file.slice(0, -path.extname(file).length).toLowerCase();
  assert.ok(!modules.has(key), `Ambiguous module paths: ${modules.get(key)} and ${file}`);
  modules.set(key, file);
}
