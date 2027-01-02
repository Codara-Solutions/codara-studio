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
 * a line on it: a dead network closes nothing. A simulator a helper booted then
 * shuts down with the last helper on it, which may be another Studio's or one
 * whose connection died.
 *
 * In `running` beside serve-sim, `<udid>` holds the time of the boot that is
 * Codara's, so a file a crash left behind never claims a later boot, and
 * `<udid>.<pid>` stands for each helper on it. A helper first says it is
 * leaving and then looks for others; a new one first says it is there and then
 * waits for who is leaving, so one of the two always sees the other.
 */
export const HELPER_SCRIPT = `
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
const lines = createInterface({ input: process.stdin });
const ended = new Promise((done) => {
  lines.once("close", done);
  const quiet = setTimeout(done, 60_000);
  lines.on("line", () => quiet.refresh());
});
const { udid, token, root } = JSON.parse(await new Promise((line) => lines.once("line", line)));
// A shutdown that hangs would hold up every later helper. A first boot may be slow.
const simctl = (...args) => new Promise((done) => execFile("xcrun", ["simctl", ...args], { maxBuffer: 1e8, timeout: args[0] === "shutdown" ? 60_000 : 0 },
  (error, out, problem) => done({ ok: !error, out, problem })));
const simulator = async () => Object.values(JSON.parse((await simctl("list", "devices", "-j")).out).devices).flat().find((device) => device.udid === udid);
const folder = join(dirname(root), "running");
const owner = join(folder, udid);
const here = owner + "." + process.pid;
const leaving = here + ".leaving";
// The pid of a helper that crashed may be another program's by now.
const isHelper = (pid) => {
  try { return execFileSync("ps", ["-ww", "-o", "command=", "-p", pid], { encoding: "utf8" }).includes("simMiddleware"); } catch (error) { return error.status !== 1; }
};
const others = (state) => readdirSync(folder).filter((name) => {
  const [id, pid, is] = name.split(".");
  if (id !== udid || !pid || Number(pid) === process.pid) return false;
  if (!isHelper(pid)) { rmSync(join(folder, name), { force: true }); return false; }
  return is === state;
});
const isOurs = (found) => {
  try { return found.state !== "Shutdown" && found.lastBootedAt === readFileSync(owner, "utf8"); } catch { return false; }
};
let over = false;
const claim = async () => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(here, "");
  while (!over && others("leaving").length) await sleep(200);
  let found = await simulator();
  while (!over && found?.state === "Shutting Down") { await sleep(200); found = await simulator(); }
  if (over) return false;
  if (found?.state !== "Shutdown") return isOurs(found);
  const boot = await simctl("boot", udid);
  if (!boot.ok) {
    // serve-sim would boot it itself, and nobody would shut it down.
    if ((await simulator())?.state === "Shutdown") throw new Error(boot.problem.trim() || "It did not boot.");
    return false;
  }
  writeFileSync(owner, String((await simulator()).lastBootedAt));
  return true;
};
const claimed = claim();
void ended.then(async () => {
  over = true;
  await claimed.catch(() => undefined);
  renameSync(here, leaving);
  if (!others(undefined).length) {
    if (isOurs(await simulator())) await simctl("shutdown", udid);
    rmSync(owner, { force: true });
  }
  rmSync(leaving);
  process.exit(0);
});
const { simMiddleware, startDeviceInProcess } = await import("file://" + encodeURI(root) + "/dist/middleware.js");
const serve = simMiddleware({ basePath: "", device: udid, authToken: token, requireTokenOnLoopback: true, allowExec: false });
const server = http.createServer((request, response) => serve(request, response, () => response.writeHead(404).end()));
server.on("upgrade", (request, socket, head) => serve.handleUpgrade(request, socket, head));
let problem;
const booted = await claimed.catch((error) => { problem = error.message; return false; });
if (problem) console.log(JSON.stringify({ port: 0, booted, error: problem }));
else if (!over) server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  const error = await startDeviceInProcess(udid, port, "").catch((reason) => reason);
  console.log(JSON.stringify({ port, booted, error: error ? String(error.message ?? error) : undefined }));
});
`;
