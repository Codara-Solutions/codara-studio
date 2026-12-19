const assert = require("node:assert/strict");
const { once } = require("node:events");
const net = require("node:net");
const path = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const root = path.join(__dirname, "..");
  const result = await esbuild.build({
    stdin: {
      contents: [
        'export { windowsWorkspaceCaller, readWindowsCaller } from "./src/main/windows-workspace-caller"',
        'export { holdsCallerSocket } from "./src/main/session-relay/caller-peer"',
        'export { runtimeFromProcessCommand } from "./src/shared/agent-patterns"',
      ].join("\n"),
      resolveDir: root,
    },
    tsconfig: path.join(root, "tsconfig.node.json"),
    format: "cjs", platform: "node", bundle: true, write: false,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0].text)(require, mod, mod.exports);
  const { windowsWorkspaceCaller, holdsCallerSocket, runtimeFromProcessCommand } = mod.exports;
  const fixture = require("./fixtures/agent-hibernation/win11-claude-panes.json").withMcpServers;
  const mainMcp = fixture.find((row) => row.command.includes("codara-studio-mcp") && row.parentPid === 39924);
  assert.ok(mainMcp, "recorded Studio MCP launched below Claude");
  const rows = fixture.map((row) => ({
    ProcessId: row.pid, ParentProcessId: row.parentPid, CommandLine: row.command,
    CreationDate: new Date(1700000000000 + row.startOffsetMs).toISOString(),
  }));
  const paneForPid = (pid) => pid === 19492 ? "pane" : null;
  const acceptedAt = 1700000000000 + mainMcp.startOffsetMs;
  const check = (entries, peer = mainMcp.pid, accepted = acceptedAt) =>
    windowsWorkspaceCaller(peer, 50000, 50100, accepted, paneForPid, async () => JSON.stringify(entries));
  assert.equal(await check(rows, mainMcp.pid, acceptedAt - 1), null, "a recycled owner started after accept");
  assert.equal(await check(rows, mainMcp.pid, NaN), null, "missing acceptance time");
  const bound = await check(rows);
  assert.equal(bound.paneId, "pane");
  const agent = bound.processes.find((entry) => entry.pid === 39924);
  assert.equal(runtimeFromProcessCommand(agent.command), "claude");
  assert.equal(Date.parse(agent.startedAt), 1700000000000);
  assert.equal(await check(rows, 1), null);
  assert.equal(await check(rows.filter((row) => row.ProcessId !== 39924)), null);
  const changedParent = (date) => rows.map((row) => row.ProcessId === 39924 ? { ...row, CreationDate: date } : row);
  assert.equal(await check(changedParent(null)), null);
  assert.equal(await check(changedParent(new Date(1800000000000).toISOString())), null);
  assert.equal(await check([...rows, rows[0]]), null);
  assert.equal(await windowsWorkspaceCaller(2, 1, 2, acceptedAt, paneForPid, async () => { throw Error("peer lookup failed"); }), null);

  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const accepted = once(server, "connection");
  const serverPort = server.address().port;
  const client = net.connect(serverPort, "127.0.0.1");
  const [socket] = await accepted;
  const connectedAt = Date.now();
  try {
    const clientPort = socket.remotePort;
    if (process.platform === "win32") {
      const ownerPane = (pid) => pid === process.ppid ? "test parent" : null;
      const read = mod.exports.readWindowsCaller;
      const evidence = await read(process.pid, clientPort, serverPort);
      const result = await windowsWorkspaceCaller(process.pid, clientPort, serverPort, connectedAt, ownerPane, async () => evidence);
      assert.equal(result?.paneId, "test parent", "socket verified but the live parent was not identified");
      assert.equal(await windowsWorkspaceCaller(process.ppid, clientPort, serverPort, connectedAt, ownerPane), null);
    } else if (process.platform === "linux" || process.platform === "darwin") {
      assert.equal(await holdsCallerSocket(process.pid, clientPort, serverPort), true);
      assert.equal(await holdsCallerSocket(process.ppid, clientPort, serverPort), false);
    }
  } finally {
    client.destroy();
    socket.destroy();
    server.close();
  }
  console.log("Workspace caller ancestry fixtures and native loopback ownership passed.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
