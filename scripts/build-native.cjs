#!/usr/bin/env node
// Builds the optional Rust N-API v8 accelerator (native/codara-accel) in release
// mode and copies the resulting shared library to:
//   resources/native/codara-accel.<platform>-<arch>.node
//
// Usage:
//   node scripts/build-native.cjs [--offline] [--optional]

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const CRATE_DIR = path.join(ROOT, "native", "codara-accel");
const OUT_DIR = path.join(ROOT, "resources", "native");

const args = new Set(process.argv.slice(2));
const optional = args.has("--optional") || process.env.CODARA_NATIVE_OPTIONAL === "1";
const offline = args.has("--offline") || process.env.CARGO_NET_OFFLINE === "true";

function cargoOutputFilename() {
  if (process.platform === "win32") return "codara_accel.dll";
  if (process.platform === "darwin") return "libcodara_accel.dylib";
  return "libcodara_accel.so";
}

function targetNodeFilename() {
  return `codara-accel.${process.platform}-${process.arch}.node`;
}

function runCargo(cargoArgs) {
  return spawnSync("cargo", cargoArgs, {
    cwd: CRATE_DIR,
    stdio: "inherit",
    env: process.env,
    windowsHide: true,
  });
}

function main() {
  const manifestPath = path.join(CRATE_DIR, "Cargo.toml");
  if (!fs.existsSync(manifestPath)) {
    console.error(`codara-accel manifest not found at ${manifestPath}`);
    process.exit(optional ? 0 : 1);
  }

  const probe = spawnSync("cargo", ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (probe.error || probe.status !== 0) {
    const msg = "cargo toolchain not found on PATH; skipping native accelerator build";
    if (optional) {
      console.warn(msg);
      process.exit(0);
    }
    console.error(msg);
    process.exit(1);
  }

  const cargoArgs = ["build", "--release"];
  if (offline) cargoArgs.push("--offline");

  const startMs = Date.now();
  let res = runCargo(cargoArgs);
  if (res.status !== 0 && !offline) {
    // Retry offline automatically when crates are cached locally but network is unavailable.
    console.warn("cargo build failed; retrying with --offline using local cargo cache...");
    res = runCargo(["build", "--release", "--offline"]);
  }
  const elapsedMs = Date.now() - startMs;

  if (res.status !== 0) {
    if (optional) {
      console.warn(`codara-accel build failed (status ${res.status}); continuing without native addon`);
      process.exit(0);
    }
    process.exit(res.status || 1);
  }

  const builtPath = path.join(CRATE_DIR, "target", "release", cargoOutputFilename());
  if (!fs.existsSync(builtPath)) {
    console.error(`Expected compiled library not found at ${builtPath}`);
    process.exit(optional ? 0 : 1);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const destPath = path.join(OUT_DIR, targetNodeFilename());
  const tmpPath = `${destPath}.tmp.${process.pid}`;
  fs.copyFileSync(builtPath, tmpPath);
  fs.renameSync(tmpPath, destPath);

  const sizeBytes = fs.statSync(destPath).size;
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  console.log(
    `Built ${path.relative(ROOT, destPath)} (${sizeKb} KB, ${sizeBytes} bytes) in ${elapsedMs} ms`,
  );
}

main();
