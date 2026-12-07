// Unit tests for the terminal WebGL2 LRU pool and software-GPU probe.
//
//   node scripts/test-webgl-pool.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const esbuild = require(path.join(ROOT, "node_modules", "esbuild"));

function loadWebglPoolModule() {
  const result = esbuild.buildSync({
    entryPoints: [path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "webglPool.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const code = result.outputFiles[0].text;
  const mod = { exports: {} };
  const fn = new Function("exports", "require", "module", code);
  fn(mod.exports, require, mod);
  return mod.exports;
}

function testMemoryCapacityScaling(mod) {
  assert.equal(mod.maxWebglPanesForMemory(undefined), 8);
  assert.equal(mod.maxWebglPanesForMemory(Number.NaN), 8);
  assert.equal(mod.maxWebglPanesForMemory(16), 8);
  assert.equal(mod.maxWebglPanesForMemory(8), 8);
  assert.equal(mod.maxWebglPanesForMemory(4), 4);
  assert.equal(mod.maxWebglPanesForMemory(2), 4);
  assert.equal(mod.maxWebglPanesForMemory(1), 4);
  console.log("PASS capacity scaling: 8 on >4 GB / unknown, 4 on <=4 GB");
}

function testLruEvictionOrderAndVisibility(mod) {
  let cap = 4;
  const pool = new mod.WebglLruPool(() => cap);
  const released = [];
  const visible = new Map();

  const addPane = (id, isVis) => {
    visible.set(id, isVis);
    pool.evictHiddenForSlot(id);
    pool.touch(id, {
      isVisible: () => visible.get(id) === true,
      release: () => {
        released.push(id);
        pool.delete(id);
      },
    });
  };

  addPane("p1", false);
  addPane("p2", false);
  addPane("p3", true);
  addPane("p4", false);
  assert.deepEqual(pool.keys(), ["p1", "p2", "p3", "p4"]);

  // Touch p1 so p2 becomes the oldest hidden pane.
  pool.touch("p1");
  assert.deepEqual(pool.keys(), ["p2", "p3", "p4", "p1"]);

  // Adding p5 past cap=4 must evict p2 (oldest hidden), leaving p3 (visible) untouched.
  addPane("p5", true);
  assert.deepEqual(released, ["p2"]);
  assert.deepEqual(pool.keys(), ["p3", "p4", "p1", "p5"]);

  // Adding p6 evicts p4 (next oldest hidden), skipping visible p3.
  addPane("p6", true);
  assert.deepEqual(released, ["p2", "p4"]);
  assert.deepEqual(pool.keys(), ["p3", "p1", "p5", "p6"]);

  // Adding p7 evicts p1 (last hidden).
  addPane("p7", true);
  assert.deepEqual(released, ["p2", "p4", "p1"]);
  assert.deepEqual(pool.keys(), ["p3", "p5", "p6", "p7"]);

  // All 4 pooled panes are now visible: adding visible p8 must NOT evict any visible pane.
  addPane("p8", true);
  assert.deepEqual(released, ["p2", "p4", "p1"]);
  assert.equal(pool.size, 5);

  // Calling evictHiddenForSlot for an existing pane does not self-evict.
  visible.set("p8", false);
  pool.evictHiddenForSlot("p8");
  assert.equal(pool.has("p8"), true);

  // releaseAll drains everything cleanly.
  const beforeReleaseAll = released.length;
  pool.releaseAll();
  assert.equal(pool.size, 0);
  assert.equal(released.length - beforeReleaseAll, 5);
  console.log("PASS LRU pool: evicts oldest hidden only, preserves visible, releases all");
}

function testSoftwareRendererClassification(mod) {
  const softwareRenderers = [
    "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
    "llvmpipe (LLVM 17.0.6, 256 bits)",
    "softpipe",
    "Google SwiftShader",
    "Microsoft Basic Render Driver",
    "Mesa Software Rasterizer",
  ];
  for (const name of softwareRenderers) {
    assert.equal(mod.isSoftwareWebglRenderer(name), true, `Expected software: ${name}`);
  }

  const hardwareRenderers = [
    "ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (ADL GT2), OpenGL 4.6)",
    "ANGLE (AMD, AMD Radeon RX 7800 XT (radeonsi, navi32, LLVM 17.0.6), OpenGL 4.6)",
    "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)",
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "",
  ];
  for (const name of hardwareRenderers) {
    assert.equal(mod.isSoftwareWebglRenderer(name), false, `Expected hardware: ${name}`);
  }
  console.log("PASS software renderer regex: 6 software rejected, 5 hardware/empty accepted");
}

function testHardwareProbeCachingAndOverrides(mod) {
  const UNMASKED = 0x9246;
  let softwareGpuFlag = false;
  let createCalls = 0;
  let loseCalls = 0;
  let mode = "null";

  const makeCtx = (rendererName) => ({
    getExtension(name) {
      if (name === "WEBGL_debug_renderer_info") return { UNMASKED_RENDERER_WEBGL: UNMASKED };
      if (name === "WEBGL_lose_context") {
        return {
          loseContext() {
            loseCalls += 1;
          },
        };
      }
      return null;
    },
    getParameter(p) {
      return p === UNMASKED ? rendererName : null;
    },
  });

  const probe = mod.createWebglHardwareProbe({
    isSoftwareGpu: () => softwareGpuFlag,
    createContext: () => {
      createCalls += 1;
      if (mode === "null") return null;
      if (mode === "throw") throw new Error("transient driver failure");
      if (mode === "software") return makeCtx("llvmpipe (LLVM 17.0.6, 256 bits)");
      return makeCtx("ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics, OpenGL 4.6)");
    },
  });

  // Transient null or throw returns false without latching software.
  assert.equal(probe(), false);
  mode = "throw";
  assert.equal(probe(), false);
  assert.equal(createCalls, 2);

  // Subsequent hardware context succeeds, releases probe context, and caches.
  mode = "hardware";
  assert.equal(probe(), true);
  assert.equal(probe(), true);
  assert.equal(createCalls, 3);
  assert.equal(loseCalls, 1);

  // If main marks software GPU mode later, isSoftwareGpu overrides cached hardware.
  softwareGpuFlag = true;
  assert.equal(probe(), false);
  softwareGpuFlag = false;
  assert.equal(probe(), true);

  // Explicit software rasterizer latches false so probe does not keep allocating contexts.
  let swCreates = 0;
  let swLoses = 0;
  const swProbe = mod.createWebglHardwareProbe({
    isSoftwareGpu: () => false,
    createContext: () => {
      swCreates += 1;
      return {
        getExtension(name) {
          if (name === "WEBGL_debug_renderer_info") return { UNMASKED_RENDERER_WEBGL: UNMASKED };
          if (name === "WEBGL_lose_context") return { loseContext: () => { swLoses += 1; } };
          return null;
        },
        getParameter: () => "Google SwiftShader",
      };
    },
  });
  assert.equal(swProbe(), false);
  assert.equal(swProbe(), false);
  assert.equal(swCreates, 1);
  assert.equal(swLoses, 1);

  // Guard: never pass failIfMajorPerformanceCaveat in useTerminalSession.ts.
  const hookSrc = fs.readFileSync(
    path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "useTerminalSession.ts"),
    "utf8",
  );
  assert.equal(
    hookSrc.includes("failIfMajorPerformanceCaveat"),
    false,
    "useTerminalSession.ts must not use failIfMajorPerformanceCaveat",
  );
  console.log("PASS hardware probe: transient retry, context release, software override & latch");
}

function main() {
  const mod = loadWebglPoolModule();
  testMemoryCapacityScaling(mod);
  testLruEvictionOrderAndVisibility(mod);
  testSoftwareRendererClassification(mod);
  testHardwareProbeCachingAndOverrides(mod);
}

main();
