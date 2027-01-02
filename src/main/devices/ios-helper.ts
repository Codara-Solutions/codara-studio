// What runs on the Mac: serve-sim (Apache-2.0) under a small Node script of
// ours. Everything is fetched once, pinned by checksum, into one folder.

const TOOLS = "$HOME/.codara/device-tools";
const SERVE_SIM = ["https://registry.npmjs.org/serve-sim/-/serve-sim-0.1.51.tgz", "2b93d9e473faf36b11378cfef293ead00c2e10e7591c723742ed1606ce78d4e0"];
const WS = ["https://registry.npmjs.org/ws/-/ws-8.21.0.tgz", "d08b726b3aae3a0fed5218a0d9a4b2ac8d75d4ad453a9271db55fe38e94eb4cf"];
const NODE = ["https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz", "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515"];

/** Installs what is missing and prints two lines: the Node to use and the serve-sim folder. */
export function installScript(tools = TOOLS): string {
  return `set -eu
tools="${tools}"; sim="$tools/serve-sim-0.1.51"; own="$tools/node-26.15.1"
[ "$(uname -m)" = arm64 ] || { echo "The iPhone simulator needs a Mac with Apple silicon." >&2; exit 1; }
mkdir -p "$tools"; part=$(mktemp -d "$tools/part.XXXXXX"); trap 'rm -rf "$part"' EXIT
get() { curl -fsSL --retry 2 -o "$part/$1" "$2"; echo "$3  $part/$1" | shasum -a 256 -c - >/dev/null; }
if [ ! -d "$sim" ]; then
  get sim.tgz ${SERVE_SIM.join(" ")}; get ws.tgz ${WS.join(" ")}
  mkdir -p "$part/sim/node_modules/ws"
  tar -xzf "$part/sim.tgz" -C "$part/sim" --strip-components 1
  tar -xzf "$part/ws.tgz" -C "$part/sim/node_modules/ws" --strip-components 1
  mv "$part/sim" "$sim"
fi
node=
for found in "$(command -v node || true)" /opt/homebrew/bin/node /usr/local/bin/node "$own"; do
  [ -x "$found" ] && "$found" -e 'process.exit(process.versions.node.split(".")[0] >= 22 ? 0 : 1)' && { node=$found; break; }
done
if [ -z "$node" ]; then
  get node.tgz ${NODE.join(" ")}
  tar -xzf "$part/node.tgz" -C "$part" --strip-components 2 node-v26.15.1-darwin-arm64/bin/node
  mv "$part/node" "$own"; node=$own
fi
printf '%s\\n%s\\n' "$node" "$sim"`;
}

/**
 * Serves one simulator on a loopback port of the Mac that answers only with
 * the token. The token comes over stdin, out of sight of \`ps\`. The end of
 * stdin is the end of the session, however it ended, and so is a minute without
 * a line on it: a dead network closes nothing. A simulator this script booted
 * then shuts down.
 */
export const HELPER_SCRIPT = `
import http from "node:http";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const ended = new Promise((done) => {
  lines.once("close", done);
  const quiet = setTimeout(done, 60_000);
  lines.on("line", () => quiet.refresh());
});
const { udid, token, root } = JSON.parse(await new Promise((line) => lines.once("line", line)));
const simctl = (...args) => new Promise((done) => execFile("xcrun", ["simctl", ...args], { maxBuffer: 1e8 }, (error, out) => done(out)));
const devices = JSON.parse(await simctl("list", "devices", "-j")).devices;
const booted = Object.values(devices).flat().find((device) => device.udid === udid)?.state === "Shutdown";
void ended.then(async () => { if (booted) await simctl("shutdown", udid); process.exit(0); });
const { simMiddleware, startDeviceInProcess } = await import("file://" + encodeURI(root) + "/dist/middleware.js");
const serve = simMiddleware({ basePath: "", device: udid, authToken: token, requireTokenOnLoopback: true, allowExec: false });
const server = http.createServer((request, response) => serve(request, response, () => response.writeHead(404).end()));
server.on("upgrade", (request, socket, head) => serve.handleUpgrade(request, socket, head));
server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  const error = await startDeviceInProcess(udid, port, "").catch((reason) => reason);
  console.log(JSON.stringify({ port, booted, error: error ? String(error.message ?? error) : undefined }));
});
`;
