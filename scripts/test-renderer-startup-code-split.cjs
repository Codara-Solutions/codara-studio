"use strict";

// Regression guards for renderer startup code splitting:
// 1. composerChipCache round-trip without pulling in ChatComposer.
// 2. App.tsx lazy-loads ChatStack, DiffStack, PreviewStack, SearchPanel,
//    FileSearchPanel, and SshManagerDialog while keeping ChatStack retained
//    across workspaces once mounted and keeping Preview registry synced.
// 3. When out/renderer exists, verifies the entry chunk stays well below the
//    pre-split 1,907 kB size and the lazy chunks are emitted separately.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

function loadChipCache() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-chip-cache-"));
  const outfile = path.join(tmp, "composerChipCache.cjs");
  try {
    esbuild.buildSync({
      entryPoints: [
        path.join(ROOT, "src/renderer/src/components/chat/composerChipCache.ts"),
      ],
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile,
    });
    return require(outfile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  // 1. Standalone chip cache behavior.
  const cache = loadChipCache();
  assert.equal(cache.peekChatComposerChipConfig("ws-1:draft-1"), undefined);
  const cfg = { backend: "pi", model: "claude-opus-5-5", effort: "high", profileId: "default" };
  cache.setChatComposerChipConfig("ws-1:draft-1", cfg);
  assert.deepEqual(cache.peekChatComposerChipConfig("ws-1:draft-1"), cfg);
  cache.deleteChatComposerChipConfig("ws-1:draft-1");
  assert.equal(cache.peekChatComposerChipConfig("ws-1:draft-1"), undefined);

  // 2. App.tsx static/lazy wiring guards.
  const appSrc = fs.readFileSync(path.join(ROOT, "src/renderer/src/App.tsx"), "utf8");
  assert.ok(
    appSrc.includes('from "./components/chat/composerChipCache"'),
    "App.tsx must import peekChatComposerChipConfig from composerChipCache",
  );
  assert.ok(
    !appSrc.includes('from "./components/chat/ChatComposer"'),
    "App.tsx must not statically import ChatComposer",
  );
  for (const [name, target] of [
    ["ChatStack", "./tabs/ChatStack"],
    ["DiffStack", "./tabs/DiffStack"],
    ["PreviewStack", "./tabs/PreviewStack"],
    ["SearchPanel", "./components/Search/SearchPanel"],
    ["FileSearchPanel", "./components/Search/FileSearchPanel"],
    ["SshManagerDialog", "./components/remote/SshManagerDialog"],
  ]) {
    assert.ok(
      appSrc.includes(`const ${name} = lazy(() => import("${target}"))`),
      `${name} must be React.lazy-loaded in App.tsx`,
    );
    assert.ok(
      !new RegExp(`^import\\s+${name}\\s+from`, "m").test(appSrc),
      `${name} must not have a static default import in App.tsx`,
    );
  }
  assert.ok(
    appSrc.includes("chatStackMounted") && appSrc.includes("setChatStackMounted(true)"),
    "ChatStack must stay mounted after first show so visited workspaces retain scroll state",
  );
  assert.ok(
    appSrc.includes("setActivePreviewTab(effectiveActiveId ?? null, workspace?.id ?? null)"),
    "App.tsx must keep Preview registry synced even before PreviewStack mounts",
  );

  // 3. Built bundle guard (runs whenever out/renderer/index.html is present).
  const indexHtmlPath = path.join(ROOT, "out/renderer/index.html");
  if (fs.existsSync(indexHtmlPath)) {
    const html = fs.readFileSync(indexHtmlPath, "utf8");
    const m = html.match(/<script\s+type="module"[^>]*src="\.\/([^"]+)"/);
    assert.ok(m, "entry module script must exist in out/renderer/index.html");
    const entryBytes = fs.statSync(path.join(ROOT, "out/renderer", m[1])).size;
    assert.ok(
      entryBytes < 1_350_000,
      `renderer entry chunk regressed: ${entryBytes} bytes (limit 1,350,000; pre-split was 1,907,000)`,
    );
    const assets = fs.readdirSync(path.join(ROOT, "out/renderer/assets"));
    for (const prefix of ["ChatStack-", "DiffStack-", "PreviewStack-", "SearchPanel-", "FileSearchPanel-", "SshManagerDialog-"]) {
      assert.ok(
        assets.some((f) => f.startsWith(prefix) && f.endsWith(".js")),
        `expected lazy chunk ${prefix}*.js in out/renderer/assets`,
      );
    }
    console.log(
      `PASS: renderer startup code split (entry ${(entryBytes / 1000).toFixed(1)} kB raw, 6 lazy chunks verified)`,
    );
  } else {
    console.log("PASS: renderer startup code split (source + chip cache verified; no out/ build present)");
  }
}

main();
