// Measurement helpers shared by the snappiness benchmark adapters. Nothing in
// here knows which app it is driving: an adapter hands it a Playwright page, a
// CDP session and the root pid of the app's process tree.

import { existsSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { readLinuxPssKb } = require("../bench/lib.cjs");
const CLK_TCK = 100;
const PAGE_KB = 4;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function summarize(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return { n: 0 };
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  return {
    n: sorted.length,
    min: round(sorted[0]),
    median: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted.at(-1)),
    mean: round(mean),
  };
}

export const round = (value, digits = 1) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

// Load is recorded per run so a comparison can drop runs taken while other
// agents were hammering the machine.
export function systemSnapshot() {
  return {
    at: new Date().toISOString(),
    load1: round(loadavg()[0], 2),
    cpus: cpus().length,
    memAvailableMb: Math.round(Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024),
    memTotalMb: Math.round(totalmem() / 1048576),
  };
}

function readStat(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return {
      pid,
      ppid: Number(fields[1]),
      ticks: Number(fields[11]) + Number(fields[12]),
      rssKb: Number(fields[21]) * PAGE_KB,
    };
  } catch {
    return null;
  }
}

// Chromium rewrites its children's titles into one space-separated string, so
// a cmdline without NUL separators is split on spaces instead.
function readCmd(pid) {
  try {
    const parts = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return parts.length === 1 ? parts[0].split(" ").filter(Boolean) : parts;
  } catch {
    return [];
  }
}

// Every descendant of rootPid, found by walking parent links in /proc.
function processTree(rootPid) {
  const all = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readStat(Number(entry));
    if (stat) all.push(stat);
  }
  const children = new Map();
  for (const stat of all) {
    if (!children.has(stat.ppid)) children.set(stat.ppid, []);
    children.get(stat.ppid).push(stat);
  }
  const out = [];
  const root = all.find((stat) => stat.pid === rootPid);
  if (!root) return out;
  const queue = [root];
  while (queue.length) {
    const next = queue.shift();
    out.push(next);
    for (const child of children.get(next.pid) ?? []) queue.push(child);
  }
  return out;
}

// Chromium child processes carry --type=<kind>; everything else is named by
// its executable so a backend server or a shell shows up as itself.
function classify(pid) {
  const cmd = readCmd(pid);
  const type = cmd.find((arg) => arg.startsWith("--type="))?.slice(7);
  if (type) return type === "utility" ? `utility:${(cmd.find((a) => a.startsWith("--utility-sub-type=")) ?? "").split(".").pop() || "?"}` : type;
  let exe = "";
  try {
    exe = readlinkSync(`/proc/${pid}/exe`).split("/").pop();
  } catch {}
  const base = (cmd[0] ?? exe).split("/").pop();
  if (/electron/i.test(base) || /electron/i.test(exe)) return "main";
  if (base === "node" || exe === "node") return `node:${(cmd[1] ?? "").split("/").slice(-2).join("/")}`;
  return base || exe || "?";
}

// Proportional memory of the whole tree, so shared pages count once.
export function memorySnapshot(rootPid) {
  const tree = processTree(rootPid);
  const byKind = {};
  let total = 0;
  for (const { pid, rssKb } of tree) {
    const mb = (readLinuxPssKb(pid)?.pssKb ?? rssKb) / 1024;
    const kind = classify(pid);
    total += mb;
    byKind[kind] = round((byKind[kind] ?? 0) + mb);
  }
  return { totalPssMb: round(total), processCount: tree.length, byKind };
}

// CPU used by the whole tree over a window, as a percentage of one core, plus
// the share of each process kind. A process that starts during the window
// counts in full; one that exits before its end is not counted.
export async function cpuOver(rootPid, ms) {
  const before = new Map(processTree(rootPid).map((stat) => [stat.pid, stat]));
  const startedAt = performance.now();
  await sleep(ms);
  const elapsed = (performance.now() - startedAt) / 1000;
  const after = processTree(rootPid);
  const byKind = {};
  let total = 0;
  for (const stat of after) {
    const delta = stat.ticks - (before.get(stat.pid)?.ticks ?? 0);
    if (delta <= 0) continue;
    const pct = (delta / CLK_TCK / elapsed) * 100;
    total += pct;
    const kind = classify(stat.pid);
    byKind[kind] = round((byKind[kind] ?? 0) + pct);
  }
  return { cpuPct: round(total), seconds: round(elapsed), byKind };
}

// In-page recorders: long tasks, frame intervals and keystroke-to-frame times.
// Installed once per page; start/stop bracket one measured interaction.
async function installProbes(page) {
  await page.evaluate(() => {
    const state = { longTasks: [], frames: [], keys: [], recording: false, rafId: 0, last: 0 };
    new PerformanceObserver((list) => {
      if (state.recording) state.longTasks.push(...list.getEntries().map((entry) => entry.duration));
    }).observe({ type: "longtask" });
    const tick = (now) => {
      if (!state.recording) return;
      if (state.last) state.frames.push(now - state.last);
      state.last = now;
      state.rafId = requestAnimationFrame(tick);
    };
    // Keystroke latency: from the event's own timestamp to the end of the
    // first frame that ran after the handlers. rAF fires before that frame's
    // style, layout and paint; the message posted from it lands once they are
    // done, so the gap covers input delay, handlers, and the frame's main-thread
    // rendering work.
    const channel = new MessageChannel();
    const pending = [];
    channel.port1.onmessage = () => state.keys.push(performance.now() - pending.shift());
    window.addEventListener(
      "keydown",
      (event) => {
        if (!state.recording) return;
        const t0 = event.timeStamp;
        requestAnimationFrame(() => {
          pending.push(t0);
          channel.port2.postMessage(0);
        });
      },
      true,
    );
    window.__bench = {
      start() {
        state.longTasks = [];
        state.frames = [];
        state.keys = [];
        state.last = 0;
        state.recording = true;
        state.rafId = requestAnimationFrame(tick);
      },
      stop() {
        state.recording = false;
        cancelAnimationFrame(state.rafId);
        return { longTasks: state.longTasks, frames: state.frames, keys: state.keys };
      },
    };
  });
}

// Frame, long-task and key stats of the page while `action` runs. A frame
// counts as dropped when its interval exceeds 1.5 vsyncs; rAF intervals on an
// idle page are not frames anyone waited for, so callers only record while
// something is being animated, streamed or scrolled.
async function record(page, action) {
  await page.evaluate(() => window.__bench.start());
  let result;
  try {
    result = await action();
  } catch (error) {
    // Left running, this recorder's frame loop would double the next flow's.
    await page.evaluate(() => window.__bench.stop()).catch(() => {});
    throw error;
  }
  const { frames, keys, longTasks } = await page.evaluate(() => window.__bench.stop());
  return {
    result,
    keys,
    frames: {
      frames: frames.length,
      frameMs: summarize(frames),
      droppedFramePct: frames.length ? round((frames.filter((interval) => interval > 25).length / frames.length) * 100) : null,
      longTasks: longTasks.length,
      longTaskMs: round(longTasks.reduce((sum, ms) => sum + ms, 0)),
      worstLongTaskMs: round(Math.max(0, ...longTasks)),
    },
  };
}

// Waits in the page until predicate(arg) is true, then for the frame that
// shows it. With `act`, runs act(actArg) in the page first, in the task that
// starts the clock, so the driver's own round trips are never measured.
// Returns the page's performance.now(), or with `act` the time since then.
export async function untilPainted(page, predicate, arg, { timeoutMs = 15_000, act, actArg } = {}) {
  return page.evaluate(
    async ({ check, act, arg, actArg, timeoutMs }) => {
      const compile = (source) => new Function("arg", `return (${source})(arg);`);
      const holds = compile(check);
      const started = performance.now();
      if (act) compile(act)(actArg);
      while (!holds(arg)) {
        if (performance.now() - started > timeoutMs) throw new Error("timed out waiting for paint");
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      return performance.now() - (act ? started : 0);
    },
    { check: predicate.toString(), act: act?.toString(), arg, actArg, timeoutMs },
  );
}

// Black-box keystroke-to-pixels latency through the DevTools screencast: the
// time from sending a key to the first composited frame whose pixels inside
// `target` changed. It needs no knowledge of how the app draws (DOM, canvas,
// WebGL, wasm), which is what makes terminals comparable across apps.
async function keyToPixels({ page, cdp }, target, gapMs) {
  const settleMs = 600;
  const region = await target.boundingBox();
  const { PNG } = require("pngjs");
  const frames = [];
  const onFrame = (frame) => {
    frames.push({ ts: frame.metadata.timestamp * 1000, data: frame.data, meta: frame.metadata });
    cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
  };
  cdp.on("Page.screencastFrame", onFrame);
  const viewport = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1, maxWidth: viewport.w, maxHeight: viewport.h });
  await sleep(settleMs);
  const idleFramesBefore = frames.length;
  await sleep(1000);
  const idleFrames = frames.length - idleFramesBefore;
  const sends = [];
  for (const key of "abcdefghijklmnopqrst") {
    sends.push(Date.now());
    await page.keyboard.press(key);
    await sleep(gapMs);
  }
  await sleep(settleMs);
  await cdp.send("Page.stopScreencast").catch(() => {});
  cdp.off("Page.screencastFrame", onFrame);

  const decoded = new Map();
  const crop = (frame) => {
    if (decoded.has(frame)) return decoded.get(frame);
    const png = PNG.sync.read(Buffer.from(frame.data, "base64"));
    const scale = png.width / frame.meta.deviceWidth;
    const x0 = Math.max(0, Math.floor(region.x * scale));
    const y0 = Math.max(0, Math.floor((region.y - (frame.meta.offsetTop ?? 0)) * scale));
    const x1 = Math.min(png.width, Math.ceil((region.x + region.width) * scale));
    const y1 = Math.min(png.height, Math.ceil((region.y + region.height) * scale));
    const rows = [];
    for (let y = y0; y < y1; y += 1) rows.push(png.data.subarray((y * png.width + x0) * 4, (y * png.width + x1) * 4));
    const buf = Buffer.concat(rows);
    decoded.set(frame, buf);
    return buf;
  };
  return pixelTimings(frames, sends, crop, idleFrames);
}

export function pixelTimings(frames, sends, crop, idleFrames) {
  const latencies = [];
  let missed = 0;
  for (let index = 0; index < sends.length; index += 1) {
    const sentAt = sends[index];
    const nextSend = sends[index + 1] ?? Infinity;
    const baseline = [...frames].reverse().find((frame) => frame.ts <= sentAt);
    const candidates = frames.filter((frame) => frame.ts > sentAt && frame.ts < nextSend);
    if (!baseline || candidates.length === 0) {
      missed += 1;
      continue;
    }
    const base = crop(baseline);
    const hit = candidates.find((frame) => !crop(frame).equals(base));
    if (hit) latencies.push(hit.ts - sentAt);
    else missed += 1;
  }
  return {
    keyToPixelsMs: summarize(latencies),
    raw: latencies.map((v) => round(v)),
    pixelMissed: missed,
    idleFramesPerSec: idleFrames,
  };
}

// A CPU profile of the renderer for one interaction, for Chrome DevTools.
async function profile(cdp, action) {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
  await cdp.send("Profiler.start");
  await action();
  const { profile: cpuProfile } = await cdp.send("Profiler.stop");
  await cdp.send("Profiler.disable");
  return cpuProfile;
}

const BUCKETS = [
  ["script", /^(FunctionCall|EvaluateScript|v8\.(callFunction|compile|run|evaluateModule)|V8\.(Compile|Execute)|TimerFire|FireAnimationFrame|EventDispatch|RunMicrotasks|v8\.produceCache|ParseScriptOnBackground|CompileScript|CompileCode|v8\.parseOnBackground|XHRReadyStateChange|FireIdleCallback)/],
  ["gc", /(GC|Gc)/],
  ["style", /^(UpdateLayoutTree|RecalculateStyles|ParseAuthorStyleSheet|InvalidateLayout|ScheduleStyleRecalculation)/],
  ["layout", /^(Layout|UpdateLayerTree|PrePaint|IntersectionObserverController::computeIntersections)$/],
  ["paint", /^(Paint|PaintImage|Rasterize|RasterTask|Layerize|UpdateLayer|CompositeLayers|Commit|Decode)/],
  ["html", /^(ParseHTML)/],
];

// Main-thread time of the renderer during `action`, split into script, GC,
// style, layout, paint and other, from a Chrome trace. Self time is used so a
// forced layout inside a script call counts as layout, not script.
async function traceBreakdown(cdp, action) {
  const events = [];
  const onData = ({ value }) => events.push(...value);
  cdp.on("Tracing.dataCollected", onData);
  await cdp.send("Tracing.start", {
    transferMode: "ReportEvents",
    traceConfig: {
      includedCategories: ["devtools.timeline", "v8.execute", "disabled-by-default-devtools.timeline", "v8", "blink.user_timing"],
    },
  });
  const startedAt = performance.now();
  await action();
  const elapsedMs = performance.now() - startedAt;
  const complete = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await complete;
  cdp.off("Tracing.dataCollected", onData);
  const mainThreads = new Set(
    events.filter((e) => e.ph === "M" && e.name === "thread_name" && e.args?.name === "CrRendererMain").map((e) => `${e.pid}:${e.tid}`),
  );
  const byThread = new Map();
  for (const e of events) {
    const key = `${e.pid}:${e.tid}`;
    if (!mainThreads.has(key) || e.ph !== "X" || !e.dur) continue;
    if (!byThread.has(key)) byThread.set(key, []);
    byThread.get(key).push(e);
  }
  // The busiest renderer main thread is the app window's.
  let best = null;
  for (const [key, list] of byThread) {
    const busy = list.filter((e) => e.name === "RunTask" || e.name === "ThreadControllerImpl::RunTask").reduce((sum, e) => sum + e.dur, 0);
    if (!best || busy > best.busy) best = { key, list, busy };
  }
  if (!best) return { elapsedMs: round(elapsedMs), busyMs: 0, buckets: {} };
  const list = best.list.sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  // Self time per event name: an event's duration minus its direct children,
  // settled when the sweep moves past its end.
  const finals = new Map();
  const settle = (frame) => finals.set(frame.e.name, (finals.get(frame.e.name) ?? 0) + Math.max(0, frame.self));
  const stack = [];
  for (const e of list) {
    while (stack.length && stack.at(-1).end <= e.ts) settle(stack.pop());
    if (stack.length) stack.at(-1).self -= e.dur;
    stack.push({ e, end: e.ts + e.dur, self: e.dur });
  }
  while (stack.length) settle(stack.pop());
  const buckets = { script: 0, gc: 0, style: 0, layout: 0, paint: 0, html: 0, other: 0 };
  for (const [name, us] of finals) {
    if (name === "RunTask" || name === "ThreadControllerImpl::RunTask") {
      buckets.other += us;
      continue;
    }
    const bucket = BUCKETS.find(([, re]) => re.test(name))?.[0] ?? "other";
    buckets[bucket] += us;
  }
  const busyMs = Object.values(buckets).reduce((sum, v) => sum + v, 0) / 1000;
  return {
    elapsedMs: round(elapsedMs),
    busyMs: round(busyMs),
    busyPct: round((busyMs / elapsedMs) * 100),
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, round(v / 1000)])),
  };
}

// Clicks `selector` from inside the page and returns the time until
// predicate(arg) holds and the frame that shows it has run. "host >>> inner"
// looks inside the host's open shadow root.
export const clickAndPaint = (page, selector, predicate, arg) =>
  untilPainted(page, predicate, arg, {
    actArg: selector,
    act: (selector) => {
      const target = selector.split(" >>> ").reduce((root, part) => (root?.shadowRoot ?? root)?.querySelector(part), document);
      if (!target) throw new Error(`missing ${selector}`);
      for (const type of ["mousedown", "mouseup"]) target.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true }));
      target.click();
    },
  });

export const visibleText = (text) => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent.includes(text)) {
      const rect = node.parentElement.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }
  }
  return false;
};

// Shared by both apps' stream flows: CPU in 10 s windows (to show whether the
// cost grows with the reply), a CPU profile at 12-17 s and a trace breakdown
// at 25-30 s, frame and long-task stats for the whole stream, and the delay
// from the last delta leaving its sender to the closing words on screen.
// `send` streams the reply and resolves to when the last delta left; `stop`
// makes a pending `send` settle early.
export async function measureStream(session, options) {
  const { result, frames } = await record(session.page, () => followStream(session, options));
  return { ...result, ...frames };
}

async function followStream({ page, cdp, pid }, { chunks, head, tail, deltasPerSecond, send, stop }) {
  const durationMs = Math.ceil((chunks.length / deltasPerSecond) * 1000);
  let ended = false;
  const windows = (async () => {
    const out = [];
    for (let at = 0; !ended && at + 10_000 <= durationMs; at += 10_000) out.push(await cpuOver(pid, 10_000));
    return out;
  })();
  const streaming = send();
  // Both run beside the steps below, so a rejection must never be unhandled,
  // and neither may outlive a failed flow into the next one's measurements.
  const background = Promise.allSettled([streaming, windows]);
  try {
    return await observeStream({ page, cdp }, { chunks, head, tail, streaming, windows });
  } catch (error) {
    ended = true;
    await stop().catch(() => {});
    await background;
    throw error;
  }
}

async function observeStream({ page, cdp }, { chunks, head, tail, streaming, windows }) {
  await sleep(3_000);
  const startedRendering = await page.evaluate((needle) => document.body.innerText.includes(needle), head.trim());
  if (!startedRendering) throw new Error("the streamed reply is not on screen");
  await sleep(9_000);
  const cpuProfile = await profile(cdp, () => sleep(5_000));
  await sleep(8_000);
  const trace = await traceBreakdown(cdp, () => sleep(5_000));
  const sentAt = await streaming;
  const paintedAt = await untilPainted(page, (needle) => document.body.innerText.includes(needle), tail, { timeoutMs: 30_000 });
  const finalPaintLagMs = round(paintedAt + (await page.evaluate(() => performance.timeOrigin)) - sentAt);
  return {
    chars: chunks.join("").length,
    deltas: chunks.length,
    finalPaintLagMs,
    cpuWindows: await windows,
    trace,
    profile: cpuProfile,
  };
}

// A small static page on a free loopback port for the browser-pane flows.
async function localPage() {
  const { createServer } = await import("node:http");
  const body = `<!doctype html><title>bench</title><h1>Local page</h1>${"<p>Some text for the page to lay out.</p>".repeat(200)}`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

export async function waitForFile(path, timeoutMs, cancelled = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !cancelled()) {
    if (existsSync(path)) return Date.now();
    await sleep(10);
  }
  return null;
}

export async function wheel(page, steps, deltaY) {
  for (let step = 0; step < steps; step += 1) {
    await page.mouse.wheel(0, deltaY);
    await sleep(16);
  }
}

// Frame stats while `action` runs with the pointer at (x, y).
export async function measureScroll(page, x, y, action) {
  await page.mouse.move(x, y);
  return (await record(page, action)).frames;
}

export async function measureSwitches(page, repeats, targetAt) {
  const times = [];
  const { frames } = await record(page, async () => {
    for (let index = 0; index < repeats; index += 1) {
      times.push(await clickAndPaint(page, ...targetAt(index)));
      await sleep(250);
    }
  });
  return { switchMs: summarize(times), raw: times.map((v) => round(v)), longTasks: frames.longTasks, longTaskMs: frames.longTaskMs };
}

// The end of both adapters' launch: wait until `usable` is on screen and
// attach the probes. Times count from spawnedAt, an epoch time.
export async function finishLaunch(app, spawnedAt, usable) {
  try {
    return await attach(app, spawnedAt, usable);
  } catch (error) {
    // The caller has no session to close yet.
    await app.close().catch(() => {});
    throw error;
  }
}

async function attach(app, spawnedAt, usable) {
  const page = await app.firstWindow();
  const firstWindowMs = Date.now() - spawnedAt;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  const usableAt = await untilPainted(page, usable, null, { timeoutMs: 45_000 });
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  // A blinking caret would count as the frame that answers a key.
  await page.addStyleTag({ content: "* { caret-color: transparent !important; }" });
  await installProbes(page);
  const cdp = await page.context().newCDPSession(page);
  return { app, page, cdp, pid: app.process().pid, startup: { firstWindowMs, usableMs: round(timeOrigin + usableAt - spawnedAt) } };
}

export async function measureComposer(session, composer) {
  const { page } = session;
  const clear = async () => {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await sleep(300);
  };
  await composer.click();
  const text = "Refactor the workspace switcher so the explorer paints from cache first, ".repeat(2);
  const { keys, frames } = await record(page, () => page.keyboard.type(text, { delay: 35 }));
  await clear();
  const pixels = await keyToPixels(session, composer, 150);
  await clear();
  return { keyToFrameMs: summarize(keys), rawKeys: keys.map((v) => round(v)), longTasks: frames.longTasks, longTaskMs: frames.longTaskMs, ...pixels };
}

export async function measureTerminalTyping(session, screen) {
  await screen.click({ force: true });
  await sleep(800);
  const pixels = await keyToPixels(session, screen, 220);
  await session.page.keyboard.press("Control+U");
  return pixels;
}

// A command that prints 200,000 lines: how long until the shell has finished
// (the app has drained the pty by then, not necessarily drawn it), what it
// costs, and how scrolling the scrollback feels.
export async function measureBusyTerminal({ page, pid }, screen, home) {
  await screen.click({ force: true });
  const marker = join(home, "bench-busy-done");
  rmSync(marker, { force: true });
  await page.keyboard.type("seq 1 200000; touch ~/bench-busy-done");
  const started = Date.now();
  const { result, frames: output } = await record(page, async () => {
    await page.keyboard.press("Enter");
    return Promise.all([waitForFile(marker, 60_000), cpuOver(pid, 6_000)]);
  });
  const [doneAt, cpuFirst6s] = result;
  if (doneAt === null) throw new Error("the command never finished");
  const box = await screen.boundingBox();
  const scroll = await measureScroll(page, box.x + box.width / 2, box.y + box.height / 2, () => wheel(page, 60, -500));
  await page.keyboard.press("Control+L");
  return { printMs: doneAt - started, cpuFirst6s, output, scroll };
}

// Loads a small local page three times. `start` runs in the page and begins
// one load; the time ends when a visible webview has finished loading it.
export async function measureBrowser({ page, pid }, start, before = async () => {}) {
  const server = await localPage();
  try {
    const times = [];
    for (let index = 0; index < 3; index += 1) {
      const url = `${server.url}?n=${index}`;
      await before(url);
      const loaded = (url) =>
        [...document.querySelectorAll("webview")].some((el) => {
          try {
            return el.getURL() === url && !el.isLoading() && el.getBoundingClientRect().width > 0;
          } catch {
            return false;
          }
        });
      times.push(await untilPainted(page, loaded, url, { timeoutMs: 20_000, act: start, actArg: url }));
      await sleep(500);
    }
    return { openMs: summarize(times), raw: times.map((v) => round(v)), memoryWithTabs: memorySnapshot(pid) };
  } finally {
    server.close();
  }
}

// What `count` working agents cost in the background, whether the composer
// still feels instant next to them, and the cost with one of them on screen.
export async function measureAgents(session, count, { typing, showOne }) {
  const cpu = await cpuOver(session.pid, 10_000);
  const memory = memorySnapshot(session.pid);
  const composerWhileAgents = await typing();
  await showOne();
  await sleep(2_000);
  const cpuOneVisible = await cpuOver(session.pid, 10_000);
  return { agents: count, cpu, cpuOneVisible, memory, composerWhileAgents };
}
