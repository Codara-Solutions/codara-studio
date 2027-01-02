#!/usr/bin/env node
"use strict";

// `npm run dev`: electron-vite with the harmless Chromium "Frame latency is
// negative" lines removed from stderr (see dev-log-filter.cjs). Only stderr is
// piped, so stdin and stdout stay on the terminal. A TTY stderr would lose its
// colours once piped, so FORCE_COLOR keeps them. Exit code and signals pass
// through. Dev only: packaged builds never run this. dev-home.cjs picks the data
// folder.
//
// When Studio loses its display connection it leaves a request in the file
// CODARA_DEV_RELAUNCH_REQUEST names (src/main/session-loss-relaunch.ts), and
// electron-vite ends with it. Studio's helper then decides (the display is
// back, the hourly limit), and on its yes electron-vite starts again here.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { planDevHome } = require("./dev-home.cjs");
const { createLineFilter } = require("./dev-log-filter.cjs");
const { runSwitch, switchRequest } = require("./dev-switch.cjs");

const version = switchRequest(process.argv.slice(2), process.env);
if (version !== null) {
  const replace = process.argv.includes("--replace") || process.env.npm_config_replace === "true";
  runSwitch(path.resolve(__dirname, ".."), version, replace).catch((error) => {
    console.error(`[switch] ${(error.stderr || error.message).trim()}`);
    process.exitCode = 1;
  });
  return;
}

// The package's exports map hides bin/, so find it through package.json.
const pkgPath = require.resolve("electron-vite/package.json");
const pkg = require(pkgPath);
const bin = path.resolve(path.dirname(pkgPath), typeof pkg.bin === "string" ? pkg.bin : pkg.bin["electron-vite"]);
let plan;
try {
  plan = planDevHome({ env: process.env, args: process.argv.slice(2), root: path.resolve(__dirname, "..") });
} catch (error) {
  console.error(`[dev] ${error.message}`);
  process.exit(1);
}
const { env, args, message } = plan;
process.stderr.write(`[dev] ${message}\n`);
if (process.stderr.isTTY && !env.NO_COLOR && !env.FORCE_COLOR) env.FORCE_COLOR = "1";
const requestDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-dev-"));
const requestFile = path.join(requestDir, "relaunch-request.json");
env.CODARA_DEV_RELAUNCH_REQUEST = requestFile;
process.on("exit", () => fs.rmSync(requestDir, { recursive: true, force: true }));
let child = null;
let stopping = false;

function start() {
  child = spawn(process.execPath, [bin, "dev", ...args], {
    stdio: ["inherit", "inherit", "pipe"],
    env,
  });

  const filter = createLineFilter((text) => process.stderr.write(text));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => filter.push(chunk));

  child.on("error", (error) => {
    console.error(error);
    process.exit(1);
  });
  child.on("close", (code, signal) => {
    filter.flush();
    process.exitCode = code ?? 128 + (os.constants.signals[signal] || 0);
    let request = null;
    try {
      request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
      fs.rmSync(requestFile);
    } catch {
      return;
    }
    if (stopping) return;
    process.stderr.write("[dev] Studio lost its display connection: asking its relaunch helper\n");
    child = spawn(process.execPath, [request.helperPath, JSON.stringify(request.config)], { stdio: ["ignore", "inherit", "inherit"] });
    child.on("close", (answer) => {
      if (answer === 0 && !stopping) start();
    });
  });
}

// The terminal already sends Ctrl+C to the whole foreground group; forwarding
// keeps the child informed when the signal reaches only this process.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    stopping = true;
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  });
}

start();
