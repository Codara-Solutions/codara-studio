import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import { build as esbuild } from "esbuild";
import type { Plugin } from "vite";
import packageJson from "./package.json";
import { applyStudioCsp } from "./src/main/studio-csp";
import { asciiRegexpPlugin, escapeScriptRegexpsToAscii } from "./scripts/build/ascii-regexp";

// Electron always uses WOFF2. Fontsource also references a second copy for
// legacy browsers, which Vite would otherwise include in every installer.
function studioFonts(): Plugin {
  return {
    name: "studio-fonts",
    enforce: "pre",
    transform(css, id) {
      if (!/\/@fontsource\/(?:inter|jetbrains-mono)\/\d+\.css$/.test(id)) return;
      return css.replace(
        /url\((\.\/files\/[\w-]+)\.woff2\) format\('woff2'\), url\(\1\.woff\) format\('woff'\)/g,
        "url($1.woff2) format('woff2')",
      );
    },
  };
}

function developmentVersion(): string {
  try {
    const description = execFileSync(
      "git",
      ["describe", "--tags", "--match", "v[0-9]*", "--long", "--abbrev=7"],
      { cwd: __dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    ).trim();
    const match = /^v(\d+\.\d+\.\d+)-(\d+)-g([a-f0-9]+)$/.exec(description);
    if (match) return `${match[1]}-dev.${match[2]}+g${match[3]}`;
  } catch {
    // Source archives and checkouts without release tags still support dev.
  }
  return `${packageJson.version}-dev`;
}

// The workflow sandbox, browser code kernel and usage scan threads start from source text
// (`eval: true`), so each file must be one self-contained CommonJS bundle (the
// sandbox's with QuickJS inside): a relative require or a rollup chunk would
// not resolve from an eval'd worker. They are built beside the main bundle
// with esbuild instead of as rollup inputs. The Windows uninstaller runs the
// claude-follow cleanup the same way, a self-contained script started by the
// app's executable as plain Node (package.json unpacks it from the asar), and
// so does the helper that relaunches Studio after a lost display connection.
const THREAD_WORKERS: ReadonlyArray<{ entry: string; outfile: string }> = [
  { entry: "src/main/quickjs-worker.ts", outfile: "quickjs-worker.js" },
  { entry: "src/main/usage-scan-worker.ts", outfile: "usage-scan-worker.js" },
  { entry: "src/main/session-search/session-index-worker.ts", outfile: "session-index-worker.js" },
  { entry: "src/main/claude-follow/uninstall-entry.ts", outfile: "claude-follow-uninstall.js" },
  { entry: "src/main/session-loss-relauncher.ts", outfile: "session-loss-relauncher.js" },
  // The pane's Node runs this shell integration independently of Electron.
  { entry: "src/main/pi-shell-launch.ts", outfile: "../shell-integration/pi-launch.cjs" },
  { entry: "src/main/pi-mcp-sdk.ts", outfile: "../shell-integration/pi-mcp-sdk.cjs" },
];

function threadWorkersPlugin(): Plugin {
  let outDir = resolve(__dirname, "out/main");
  return {
    name: "codara-thread-workers",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async writeBundle() {
      await Promise.all(
        THREAD_WORKERS.map(async (worker) => {
          const outfile = resolve(outDir, worker.outfile);
          const built = await esbuild({
            entryPoints: [resolve(__dirname, worker.entry)],
            outfile,
            write: false,
            bundle: true,
            platform: "node",
            format: "cjs",
            target: "node22",
            minify: true,
            charset: "ascii",
            legalComments: "none",
            logLevel: "warning",
            alias: { "@shared": resolve(__dirname, "src/shared") },
          });
          // Pure ASCII like the rollup chunks (scripts/build/ascii-regexp.ts).
          for (const file of built.outputFiles) {
            await mkdir(dirname(file.path), { recursive: true });
            await writeFile(file.path, escapeScriptRegexpsToAscii(file.text, worker.outfile));
          }
        }),
      );
    },
  };
}

// Runs after every other HTML transform (Vite's client and the React refresh
// preamble included) so the policy it writes hashes the final inline scripts.
function studioCspPlugin(): Plugin {
  return {
    name: "codara-studio-csp",
    transformIndexHtml: { order: "post", handler: (html) => applyStudioCsp(html) },
  };
}

export default defineConfig(({ command }) => ({
  main: {
    plugins: [threadWorkersPlugin(), asciiRegexpPlugin("script")],
    esbuild: {
      charset: "ascii",
    },
    resolve: {
      alias: {
        "@shared": resolve(__dirname, "src/shared"),
      },
    },
    build: {
      // Externalizes every key of package.json `dependencies`
      // (scripts/test-declared-deps.cjs relies on that rule).
      // electron-updater is BUNDLED (not externalized): electron-builder's
      // module collector mis-walks this hoisted npm tree and shipped an asar
      // missing half of electron-updater's dependency closure (debug, js-yaml,
      // sax, ...), which broke every update check in the packaged app with
      // "Cannot find module 'debug'". Bundling it into the main chunk removes
      // the runtime dependency on asar node_modules resolution entirely.
      externalizeDeps: { exclude: ["electron-updater"] },
      minify: "esbuild",
      // For scripts/measure-spawns.cjs: the spawn census names source lines.
      sourcemap: process.env.CODARA_MAIN_SOURCEMAP === "1",
      rollupOptions: {
        input: { index: resolve(__dirname, "src/main/index.ts") },
        // CommonJS keeps descriptive import aliases by default. These names
        // travel only between chunks of this same build.
        output: { minifyInternalExports: true },
      },
    },
  },
  preload: {
    plugins: [asciiRegexpPlugin("script")],
    esbuild: {
      charset: "ascii",
    },
    resolve: {
      alias: {
        "@shared": resolve(__dirname, "src/shared"),
      },
    },
    build: {
      externalizeDeps: true,
      minify: "esbuild",
      rollupOptions: {
        input: {
          // Main renderer preload — exposes window.spark.
          index: resolve(__dirname, "src/preload/index.ts"),
          // Webview-side preload used by the browser pane's inspect mode.
          // Loaded into the embedded <webview>'s renderer via the `preload`
          // attribute on the tag; communicates with the host via
          // `ipcRenderer.sendToHost`.
          "inspector-preload": resolve(__dirname, "src/preload/inspector-preload.ts"),
          // The hidden page that encodes browser recordings to video with
          // WebCodecs (src/main/browser/record/video-encoder.ts).
          "record-encoder": resolve(__dirname, "src/preload/record-encoder.ts"),
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    esbuild: {
      charset: "ascii",
    },
    // Vite's default is inside node_modules, which a worktree can share with
    // the main checkout. Its config hash includes the root, so a run in one
    // would delete the deps the other's live window is still importing.
    cacheDir: resolve(__dirname, ".vite-cache"),
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(
        command === "serve" ? developmentVersion() : packageJson.version,
      ),
    },
    plugins: [react(), studioFonts(), studioCspPlugin(), asciiRegexpPlugin("module")],
    resolve: {
      alias: {
        "@shared": resolve(__dirname, "src/shared"),
        "@": resolve(__dirname, "src/renderer/src"),
      },
    },
    build: {
      minify: "esbuild",
      target: "chrome128",
      modulePreload: { polyfill: false },
      chunkSizeWarningLimit: 1500,
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
        },
        output: {
          manualChunks(id: string) {
            if (!id.includes("node_modules")) return undefined;
            // react-dom/server is only used by the Share packager, which renders
            // Markdown to a page off screen. Without its own chunk it would ride
            // in the eager react-vendor chunk below and load with every window.
            if (/[\\/]node_modules[\\/]react-dom[\\/](server|cjs[\\/]react-dom-server)/.test(id)) return "react-dom-server-vendor";
            // react-vendor must stay a leaf chunk (no imports back into "vendor",
            // which would make the chunk graph circular), so react-dom's runtime
            // helpers ride along with it.
            // Anchor to node_modules/react(-dom)/ — a bare /react/ segment also
            // matches @xyflow/react's own source, which would yank the flow
            // editor into react-vendor and create a flow-vendor <-> react-vendor
            // cycle.
            if (
              /[\\/]node_modules[\\/](react|react-dom)[\\/]/.test(id) ||
              /[\\/]node_modules[\\/](scheduler|loose-envify|js-tokens|use-sync-external-store)[\\/]/.test(
                id,
              )
            )
              return "react-vendor";
            // Anything codemirror-shaped (@codemirror/*, @uiw/react-codemirror,
            // @replit/codemirror-vim, the `codemirror` meta-package) plus the
            // micro-helpers only codemirror imports — splitting any of these out
            // creates a vendor <-> codemirror-vendor cycle.
            if (
              id.includes("codemirror") ||
              id.includes("@lezer") ||
              id.includes("@uiw/") ||
              /[\\/]node_modules[\\/](crelt|style-mod|w3c-keyname|@marijn)[\\/]/.test(id)
            )
              return "codemirror-vendor";
            if (id.includes("@xterm")) return "xterm-vendor";
            // @xyflow/react (the node-graph editor) + its deps. Isolated so it
            // doesn't bloat the generic vendor chunk; it only imports React
            // (the leaf react-vendor), so no vendor <-> flow-vendor cycle.
            // zustand rides here too (@xyflow is its only consumer); leaving it
            // in the generic "vendor" chunk creates a vendor <-> react-vendor
            // cycle via its use-sync-external-store dep, which we keep pinned to
            // the leaf react-vendor (it's a React-runtime helper).
            if (
              id.includes("@xyflow") ||
              id.includes("classcat") ||
              /[\\/]node_modules[\\/]zustand[\\/]/.test(id) ||
              /[\\/]node_modules[\\/]d3-(drag|zoom|selection|transition|color|dispatch|ease|interpolate|timer)[\\/]/.test(
                id,
              )
            )
              return "flow-vendor";
            if (id.includes("react-virtuoso")) return "virtuoso-vendor";
            if (id.includes("@iconify")) return "icons-vendor";
            // pdf.js is only imported by the lazily-loaded PdfPreview chunk;
            // keeping it out of the eager "vendor" chunk means the ~1MB
            // library loads only when a PDF is first previewed.
            if (id.includes("pdfjs-dist")) return "pdfjs-vendor";
            // docx-preview (+ its jszip dep) is only imported by the lazily-
            // loaded DocxPreview chunk — same reasoning as pdfjs-vendor.
            if (id.includes("docx-preview") || id.includes("jszip")) return "docx-vendor";
            // pptx-preview + the echarts stack it renders slide charts with,
            // only reachable from the lazy PptxPreview chunk. jszip is shared
            // with docx-vendor rather than duplicated (opening a deck pulls
            // that chunk too, which is just the zip reader). uuid is not
            // pinned here: pptx-preview is its only user since mermaid 12, so
            // rollup already puts it in this chunk without a rule.
            if (
              id.includes("pptx-preview") ||
              /[\\/]node_modules[\\/](echarts|zrender|lodash)[\\/]/.test(id)
            )
              return "pptx-vendor";
            return undefined;
          },
        },
      },
    },
  },
}));
