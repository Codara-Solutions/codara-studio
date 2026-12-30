#!/usr/bin/env node
// Builds the npm package of the server without a screen
// (src/main/computers/server) into out/server-package. Publishes nothing.
//
//   node scripts/build-server-package.mjs [--version 1.2.3] [--out <dir>]

import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const app = read("package.json");
const version = option("--version") ?? app.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version: ${version}`);
const out = resolve(option("--out") ?? join(root, "out", "server-package"));

// Everything a package brings, at the versions of our lock file: npm would
// otherwise take whatever is newest on the day of the install.
const locked = read("package-lock.json").packages;
function pinned(name, all = {}) {
  if (all[name]) return all;
  const { version, dependencies, optionalDependencies } = locked[`node_modules/${name}`];
  all[name] = version;
  for (const next of Object.keys({ ...dependencies, ...optionalDependencies })) pinned(next, all);
  return all;
}

rmSync(join(out, "cli.cjs"), { force: true });
mkdirSync(out, { recursive: true });
const result = await build({
  entryPoints: [join(root, "src/main/computers/server/cli.ts")],
  bundle: true, platform: "node", format: "cjs", target: "node22", outfile: join(out, "cli.cjs"), minifySyntax: true, legalComments: "eof",
  alias: { "@shared": join(root, "src/shared") },
  // The only native part. Everything else is in the file.
  external: ["sodium-native", "bufferutil", "utf-8-validate"],
  define: { __VERSION__: JSON.stringify(version), "import.meta.url": "__moduleUrl" },
  banner: { js: '#!/usr/bin/env node\nconst __moduleUrl = require("node:url").pathToFileURL(__filename).href;' },
  metafile: true, logLevel: "error",
});
const inputs = Object.keys(result.metafile.inputs);
const electron = Object.values(result.metafile.outputs).flatMap(({ imports }) => imports).filter(({ path }) => path === "electron");
if (electron.length) throw new Error(`the server must not need Electron: ${inputs.filter((path) => result.metafile.inputs[path].imports.some(({ path }) => path === "electron")).join(", ")}`);
chmodSync(join(out, "cli.cjs"), 0o755);

writeFileSync(join(out, "package.json"), `${JSON.stringify({
  name: "codara-studio", version,
  description: "Use the agents of a computer without a screen from Codara Studio.",
  bin: { "codara-studio": "cli.cjs" },
  files: ["cli.cjs", "THIRD_PARTY_NOTICES.txt"],
  os: ["linux", "darwin"],
  engines: app.engines,
  dependencies: pinned("sodium-native"),
  ...(app.license ? { license: app.license } : {}),
  homepage: app.homepage, repository: app.repository,
}, null, 2)}\n`);
copyFileSync(join(root, "src/main/computers/server/README.md"), join(out, "README.md"));
copyFileSync(join(root, "LICENSE"), join(out, "LICENSE"));
// The packages inside the file keep their licenses.
const packages = new Set(inputs.flatMap((path) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1] ?? []));
writeFileSync(join(out, "THIRD_PARTY_NOTICES.txt"), [...packages].sort().map((path) => {
  const dir = resolve(path);
  const { name, version, license } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((entry) => /^licen[cs]e/i.test(entry));
  return `${name} ${version} (${typeof license === "string" ? license : "see below"})\n\n${file ? readFileSync(join(dir, file), "utf8").trim() : "No license file in the package."}\n`;
}).join(`\n${"-".repeat(72)}\n\n`));
console.log(`${out}: codara-studio ${version}, ${Math.round(result.metafile.outputs[Object.keys(result.metafile.outputs)[0]].bytes / 1024)} KB`);
