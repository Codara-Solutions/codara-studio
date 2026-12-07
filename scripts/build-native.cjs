#!/usr/bin/env node
// Builds the optional Rust N-API v8 accelerator (native/codara-accel) in release
// mode and copies the resulting shared library to:
//   resources/native/codara-accel.<platform>-<arch>.node
//
// Usage:
//   node scripts/build-native.cjs [--offline] [--optional] [--target <triple>]

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const CRATE_DIR = path.join(ROOT, "native", "codara-accel");
const OUT_DIR = path.join(ROOT, "resources", "native");

const rawArgs = process.argv.slice(2);
const args = new Set(rawArgs);
const optional = args.has("--optional") || process.env.CODARA_NATIVE_OPTIONAL === "1";
const offline = args.has("--offline") || process.env.CARGO_NET_OFFLINE === "true";

let targetTriple = null;
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--target" && i + 1 < rawArgs.length) {
    targetTriple = rawArgs[i + 1];
    break;
  }
  if (rawArgs[i].startsWith("--target=")) {
    targetTriple = rawArgs[i].slice("--target=".length);
    break;
  }
}

const TRIPLE_MAP = {
  "aarch64-apple-darwin": { platform: "darwin", arch: "arm64" },
  "x86_64-apple-darwin": { platform: "darwin", arch: "x64" },
  "x86_64-pc-windows-msvc": { platform: "win32", arch: "x64" },
  "aarch64-pc-windows-msvc": { platform: "win32", arch: "arm64" },
  "x86_64-pc-windows-gnu": { platform: "win32", arch: "x64" },
  "x86_64-unknown-linux-gnu": { platform: "linux", arch: "x64" },
  "aarch64-unknown-linux-gnu": { platform: "linux", arch: "arm64" },
};

function resolveTargetMeta() {
  if (!targetTriple) {
    return { platform: process.platform, arch: process.arch };
  }
  const mapped = TRIPLE_MAP[targetTriple];
  if (!mapped) {
    console.error(`Unsupported --target triple: ${targetTriple}`);
    process.exit(optional ? 0 : 1);
  }
  return mapped;
}

function cargoOutputFilename(platform) {
  if (platform === "win32") return "codara_accel.dll";
  if (platform === "darwin") return "libcodara_accel.dylib";
  return "libcodara_accel.so";
}

function targetNodeFilename(platform, arch) {
  return `codara-accel.${platform}-${arch}.node`;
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

  const { platform, arch } = resolveTargetMeta();
  const baseArgs = ["build", "--release"];
  if (targetTriple) baseArgs.push("--target", targetTriple);
  const cargoArgs = offline ? [...baseArgs, "--offline"] : baseArgs;

  const startMs = Date.now();
  let res = runCargo(cargoArgs);
  if (res.status !== 0 && !offline) {
    // Retry offline automatically when crates are cached locally but network is unavailable.
    console.warn("cargo build failed; retrying with --offline using local cargo cache...");
    res = runCargo([...baseArgs, "--offline"]);
  }
  const elapsedMs = Date.now() - startMs;

  if (res.status !== 0) {
    if (optional) {
      console.warn(`codara-accel build failed (status ${res.status}); continuing without native addon`);
      process.exit(0);
    }
    process.exit(res.status || 1);
  }

  const builtPath = targetTriple
    ? path.join(CRATE_DIR, "target", targetTriple, "release", cargoOutputFilename(platform))
    : path.join(CRATE_DIR, "target", "release", cargoOutputFilename(platform));
  if (!fs.existsSync(builtPath)) {
    console.error(`Expected compiled library not found at ${builtPath}`);
    process.exit(optional ? 0 : 1);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const destPath = path.join(OUT_DIR, targetNodeFilename(platform, arch));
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
