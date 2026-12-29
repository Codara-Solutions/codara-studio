import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { studioCsp } from "../../../../src/main/studio-csp";

const ROOT = resolve(__dirname, "../../../..");
const HERE = __dirname;

export interface Hit { host: string; url: string; cookie: string | undefined; authorization: string | undefined }

/** A stand-in for the internet: names the harness says are public, answered by a server on this machine. */
async function startServers(dir: string) {
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=public.test", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const { readFileSync } = await import("node:fs");
  const hits: Hit[] = [];
  let udp = 0;
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    hits.push({ host: request.headers.host ?? "", url: request.url ?? "", cookie: request.headers.cookie, authorization: request.headers.authorization });
    const target = new URL(request.url ?? "/", "https://public.test").searchParams.get("to");
    if (target) return void response.writeHead(302, { location: target, "access-control-allow-origin": "*" }).end();
    response.writeHead(200, {
      "content-type": request.url?.endsWith(".js") ? "text/javascript" : "text/plain",
      "access-control-allow-origin": "*",
      "set-cookie": "visual=1; Path=/; Secure; SameSite=None",
    });
    response.end(request.url?.endsWith(".js") ? "window.remoteScript = true;" : "ok");
  };
  const secure = createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, answer);
  const local = createHttp(answer);
  for (const server of [secure, local]) {
    server.on("upgrade", (request, socket) => {
      hits.push({ host: request.headers.host ?? "", url: `upgrade ${request.url}`, cookie: undefined, authorization: undefined });
      socket.destroy();
    });
  }
  const datagrams = createSocket("udp4", () => { udp += 1; });
  await Promise.all([
    new Promise<void>((done) => secure.listen(0, "127.0.0.1", done)),
    new Promise<void>((done) => local.listen(0, "127.0.0.1", done)),
    new Promise<void>((done) => datagrams.bind(0, "127.0.0.1", done)),
  ]);
  const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
  return {
    hits,
    udpHits: () => udp,
    securePort: port(secure),
    localPort: port(local),
    udpPort: datagrams.address().port,
    close: () => {
      for (const server of [secure, local]) { server.closeAllConnections(); server.close(); }
      datagrams.close();
    },
  };
}

export type Servers = Awaited<ReturnType<typeof startServers>>;

const SHARED = join(ROOT, "src/shared");

async function bundle(dir: string): Promise<void> {
  const stubs: Record<string, string> = {
    "./store": "store", "../preferences-store": "preferences-store", "../main-window-trust": "main-window-trust",
    "../fs-sandbox": "fs-sandbox", "../file-log": "file-log",
  };
  const plugin = {
    name: "stubs",
    setup(builder: import("esbuild").PluginBuild) {
      builder.onResolve({ filter: /^\.\.?\// }, (args) => {
        const stub = args.importer.includes("chat-visuals") || args.path.endsWith("/chat-visuals/store") ? stubs[args.path.replace(/^.*\/chat-visuals\/store$/, "./store")] : undefined;
        return stub ? { path: join(HERE, "stubs", `${stub}.ts`) } : undefined;
      });
    },
  };
  const shared = { bundle: true, logLevel: "error", alias: { "@shared": SHARED } } as const;
  await Promise.all([
    build({ ...shared, entryPoints: [join(HERE, "main.ts")], outfile: join(dir, "main.js"), platform: "node", format: "cjs", external: ["electron"], plugins: [plugin] }),
    build({ ...shared, entryPoints: [join(HERE, "preload.ts")], outfile: join(dir, "preload.js"), platform: "node", format: "cjs", external: ["electron"] }),
    build({
      ...shared, entryPoints: [join(HERE, "renderer.tsx")], outfile: join(dir, "renderer.js"), platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      loader: { ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl" },
    }),
    build({ entryPoints: [join(ROOT, "src/renderer/src/styles.css")], outfile: join(dir, "styles.css"), bundle: true, logLevel: "error", loader: { ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl" } }),
  ]);
  await writeFile(join(dir, "index.html"), `<!doctype html><html data-theme="codara-classic" data-theme-mode="dark"><head>
<meta http-equiv="Content-Security-Policy" content="${studioCsp()}">
<meta charset="utf-8"><link rel="stylesheet" href="styles.css"><link rel="stylesheet" href="renderer.css">
<style>html,body{height:auto!important;overflow:auto!important}</style></head>
<body><div id="root" style="height:auto;overflow:visible"></div><script src="renderer.js"></script></body></html>`);
}

export interface Harness {
  app: ElectronApplication;
  page: Page;
  dir: string;
  servers: Servers;
  close(): Promise<void>;
}

export async function launchVisualFrames(): Promise<Harness> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codara-visual-frames-")));
  await mkdir(join(dir, "user-data"));
  const [servers] = await Promise.all([startServers(dir), bundle(dir)]);
  const names = ["public.test", "private.test", "loopback.test", "mixed.test", "metadata.test"];
  const app = await electron.launch({
    args: [join(dir, "main.js")],
    env: {
      ...process.env as Record<string, string>,
      VISUAL_FRAMES_DIR: dir,
      // Every name leads to the same server, so a request that gets past the guard is seen.
      VISUAL_FRAMES_RULES: names.map((name) => `MAP ${name}:443 127.0.0.1:${servers.securePort}`).join(", "),
      VISUAL_FRAMES_HOSTS: JSON.stringify({
        "public.test": ["93.184.216.34"], "private.test": ["10.0.0.5"], "loopback.test": ["127.0.0.1"],
        "mixed.test": ["93.184.216.34", "192.168.1.10"], "metadata.test": ["169.254.169.254"],
      }),
    },
  });
  const page = await app.firstWindow();
  await page.waitForFunction(() => typeof (window as unknown as { show?: unknown }).show === "function");
  return {
    app, page, dir, servers,
    close: async () => {
      await app.close();
      servers.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
