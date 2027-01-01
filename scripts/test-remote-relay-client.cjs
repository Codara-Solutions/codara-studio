"use strict";
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { buildSync } = require("esbuild");
const path = require("node:path");

(async () => {
  const sockets = [], streams = [], timers = new Set();
  const peer = Buffer.alloc(32, 7);
  class Socket extends EventEmitter {
    static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 1; bufferedAmount = 0; sent = [];
    constructor() { super(); sockets.push(this); }
    send(data, _opts, callback) { this.sent.push(data); callback?.(); }
    close() { this.readyState = 3; this.emit("close"); }
    terminate() { this.close(); }
  }
  class Noise extends EventEmitter {
    remotePublicKey = peer;
    constructor(_initiator, tunnel) { super(); this.tunnel = tunnel; streams.push(this); }
    destroy() { this.destroyed = true; this.tunnel.destroy(); this.emit("close"); }
  }
  const output = buildSync({ entryPoints: [path.join(__dirname, "../src/main/remote-access/relay-client.ts")],
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["ws", "sodium-native", "@hyperswarm/secret-stream"] }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(output, { module, exports: module.exports, Buffer, process, console,
    require(name) {
      if (name === "ws") return Socket;
      if (name === "@hyperswarm/secret-stream") return Noise;
      if (name === "sodium-native") return { crypto_sign_detached() {} };
      return require(name);
    },
    setTimeout(fn, ms) { const timer = { fn, ms, unref() {} }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  const { RemoteRelayClient } = module.exports;
  const ready = [], candidates = [], sessions = [];
  let pairingOpen = false;
  const client = new RemoteRelayClient({ url: "wss://relay.test/v1/relay",
    keyPair: { publicKey: Buffer.alloc(32, 1), secretKey: Buffer.alloc(64, 2) },
    isAuthorized: (key) => key.equals(peer), onAuthorizedStream: (stream) => sessions.push(stream),
    acceptsPairing: () => pairingOpen, onPairingCandidateStream: (stream) => candidates.push(stream),
    onReadyChanged: (value) => ready.push(value), log() {},
  });
  const control = (socket, value) => socket.emit("message", Buffer.from(JSON.stringify(value)), false);
  const started = client.start();
  const first = sockets[0];
  first.emit("open");
  control(first, { type: "ready" });
  assert.equal(await started, true);
  const deadline = [...timers].find((timer) => timer.ms === 60_000);
  assert(deadline);
  first.emit("ping");
  assert(!timers.has(deadline), "heartbeat renews the client deadline");
  for (let i = 1; i <= 5; i++) {
    control(first, { type: "incoming", streamId: i.toString(16).padStart(32, "0"), peer: peer.toString("base64") });
    streams.at(-1).emit("open");
  }
  assert.equal(first.sent.filter((data) => JSON.parse(data).type === "accept").length, 5,
    "completed handshakes do not consume the four pending-handshake slots");

  // A phone that is not paired yet: refused unless pairing is open to the
  // relay, and then only two at a time, the newest first.
  const stranger = (n) => {
    const key = Buffer.alloc(32, 100 + n);
    const before = streams.length;
    control(first, { type: "incoming", streamId: (100 + n).toString(16).padStart(32, "0"), peer: key.toString("base64") });
    const stream = streams.length > before ? streams.at(-1) : null;
    if (stream) stream.remotePublicKey = key;
    return stream;
  };
  assert.equal(stranger(1), null, "an unpaired phone is refused while pairing is closed");
  pairingOpen = true;
  const silent = stranger(1), one = stranger(2), two = stranger(3);
  assert(silent.tunnel.destroyed && !one.tunnel.destroyed, "a third unpaired phone replaces the oldest");
  const accepts = first.sent.map((data) => JSON.parse(data)).filter((value) => value.type === "accept");
  assert.deepEqual(accepts.map((value) => value.maxBytes), [...Array(5).fill(undefined), ...Array(3).fill(16384)],
    "only unpaired phones get the small byte limit");
  one.emit("open");
  assert.deepEqual(candidates, [one], "an unpaired phone reaches the pairing exchange, never a session");
  pairingOpen = false;
  two.emit("open");
  assert(two.destroyed, "a window that closed during the handshake refuses the phone");
  assert.equal(candidates.length, 1);
  assert.equal(sessions.length, 5, "only the paired phone got sessions");
  one.destroy();
  pairingOpen = true;
  const five = stranger(5), six = stranger(6);
  assert(!five.tunnel.destroyed && !six.tunnel.destroyed, "closed tunnels free their places");
  for (let i = 6; i <= 9; i++)
    control(first, { type: "incoming", streamId: i.toString(16).padStart(32, "0"), peer: peer.toString("base64") });
  assert.equal(first.sent.filter((data) => JSON.parse(data).type === "accept" && !JSON.parse(data).maxBytes).length, 8,
    "unpaired phones take no place from the eight paired tunnels");
  pairingOpen = false;

  [...timers].find((timer) => timer.ms === 60_000).fn();
  assert.equal(first.readyState, Socket.CLOSED);
  const reconnect = [...timers].find((timer) => timer.ms >= 1000 && timer.ms < 1250);
  assert(reconnect);
  reconnect.fn();
  const second = sockets[1];
  second.emit("open");
  control(second, { type: "ready" });
  first.emit("close");
  assert.equal(ready.at(-1), true, "a stale socket cannot disconnect its replacement");
  await client.stop();
  assert.equal(ready.at(-1), false);
  console.log("PASS relay heartbeat deadline, handshake capacity, relay pairing and stale socket isolation");
})().catch((err) => { console.error(err); process.exitCode = 1; });
