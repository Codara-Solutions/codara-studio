#!/usr/bin/env node
"use strict";

// The chats.* methods a paired phone uses to follow and steer an agent in
// Chat, over the real service and RPC session with fake streams: unknown while
// Chat is off, every field checked before it reaches the engine, messages
// limited per phone, and changes announced only to phones that said hello.
// What the engine does with each call is in test-chat-studio.cjs.
//
//   node scripts/test-remote-access-chats.cjs

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let failures = 0;
const check = (name, condition, detail) => {
  if (!condition) {
    failures += 1;
    if (detail !== undefined) console.log(`     got: ${JSON.stringify(detail)}`);
  }
  console.log(`${condition ? "PASS" : "FAIL"} ${name}`);
};

async function bundle(entry, outName, dir) {
  const outfile = path.join(dir, outName);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["sodium-native", "@hyperswarm/secret-stream", "ws"],
  });
  return require(outfile);
}

function makeFakeStream(rpc, keyByte) {
  const handlers = { data: [], close: [], error: [], drain: [] };
  const decoder = new rpc.FrameDecoder();
  const outbox = [];
  return {
    remotePublicKey: Buffer.alloc(32, keyByte),
    outbox,
    destroyed: false,
    ended: false,
    write(buf) {
      for (const frame of decoder.push(buf)) outbox.push(frame);
      return true;
    },
    end() {
      this.ended = true;
      for (const handler of handlers.close) handler();
    },
    destroy() {
      this.destroyed = true;
      for (const handler of handlers.close) handler();
    },
    on(event, handler) {
      handlers[event].push(handler);
    },
    inject(buf) {
      for (const handler of handlers.data) handler(buf);
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-remote-chats-"));
  // Native addons stay external and must resolve from this checkout.
  const cacheRoot = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const bundleDir = fs.mkdtempSync(path.join(cacheRoot, "remote-chats-"));
  const rpc = await bundle(path.join(ROOT, "src", "main", "remote-access", "rpc.ts"), "rpc.cjs", bundleDir);
  const remoteAccess = await bundle(path.join(ROOT, "src", "main", "remote-access", "index.ts"), "remote-access.cjs", bundleDir);

  let on = false;
  const calls = [];
  const note = (name, answer) => async (input) => { calls.push([name, input]); return answer; };
  const service = new remoteAccess.RemoteAccessService({
    remoteDir: path.join(dir, "remote"),
    deviceName: "Chats Test",
    appVersion: "test",
    listWorkspaces: async () => [],
    engineChats: {
      enabled: () => on,
      list: () => [{ chatId: "chat-1" }],
      read: note("read", { chatId: "chat-1", seq: 7, items: [] }),
      send: note("send", { delivery: "accepted" }),
      stop: note("stop"),
      respond: async (input) => {
        calls.push(["respond", input]);
        if (input.requestId === "gone") throw new Error("This was already answered.");
      },
    },
    createTerminal: async () => { throw new Error("not used"); },
    log: () => {},
  });

  let nextId = 1;
  const call = async (stream, method, params) => {
    const id = nextId++;
    stream.inject(rpc.encodeFrame({ id, method, params }));
    for (let turn = 0; turn < 5; turn += 1) await flush();
    return stream.outbox.find((frame) => frame.id === id);
  };
  const connect = (keyByte) => {
    const stream = makeFakeStream(rpc, keyByte);
    service.onAuthorizedStream(stream);
    return stream;
  };

  try {
    const phone = connect(1);
    check("nothing answers before hello", (await call(phone, "chats.list", {}))?.error?.code === "not-connected");
    await call(phone, "hello", {
      protocol: rpc.RPC_PROTOCOL_VERSION, device: { publicKey: "claimed", name: "Phone", role: "phone", version: "1" },
    });

    const methods = ["chats.list", "chats.read", "chats.send", "chats.stop", "chats.respond"];
    const off = [];
    for (const method of methods) off.push(await call(phone, method, { chatId: "chat-1" }));
    check("while Chat is off the methods do not exist", off.every((reply) => reply?.error?.code === "unknown-method") && calls.length === 0, off);

    on = true;
    check("the open chats are listed", (await call(phone, "chats.list", {}))?.result?.chats?.length === 1);
    const read = await call(phone, "chats.read", { chatId: "chat-1" });
    check("a chat is read", read?.result?.chat?.seq === 7, read);
    const same = await call(phone, "chats.read", { chatId: "chat-1", ifSeq: 7 });
    check("an unchanged chat is not sent again", same?.result?.notModified === true && !same.result.chat, same);

    calls.length = 0;
    const bad = [
      await call(phone, "chats.read", {}),
      await call(phone, "chats.read", { chatId: "chat-1", before: 4 }),
      await call(phone, "chats.read", { chatId: "chat-1", ifSeq: "7" }),
      await call(phone, "chats.send", { chatId: "chat-1", message: "  ", clientMessageId: "m" }),
      await call(phone, "chats.send", { chatId: "chat-1", message: "hello" }),
      await call(phone, "chats.stop", { chatId: 5 }),
      await call(phone, "chats.respond", { chatId: "chat-1", requestId: "r" }),
      await call(phone, "chats.respond", { chatId: "chat-1", requestId: "r", response: { type: "approval" } }),
      await call(phone, "chats.respond", { chatId: "chat-1", response: { type: "approval", optionId: "yes" } }),
    ];
    check("malformed calls never reach the engine", bad.every((reply) => reply?.error?.code === "invalid-params") && calls.length === 0, bad);

    await call(phone, "chats.respond", { chatId: "chat-1", requestId: "r", response: { type: "approval", optionId: "yes", evil: 1 } });
    check("an answer is rebuilt from known fields",
      JSON.stringify(calls) === JSON.stringify([["respond", { chatId: "chat-1", requestId: "r", response: { type: "approval", optionId: "yes" } }]]), calls);
    const gone = await call(phone, "chats.respond", { chatId: "chat-1", requestId: "gone", response: { type: "approval", optionId: "yes" } });
    check("a refusal is told in words", gone?.error?.message === "This was already answered.", gone);
    check("a turn is stopped", (await call(phone, "chats.stop", { chatId: "chat-1" }))?.result?.ok === true);

    calls.length = 0;
    const sent = [];
    for (let index = 0; index < remoteAccess.CORA_SEND_BURST + 1; index += 1) {
      sent.push(await call(phone, "chats.send", { chatId: "chat-1", message: " hello ", clientMessageId: `m-${index}` }));
    }
    check("messages are limited per phone", sent.slice(0, -1).every((reply) => reply?.result?.delivery === "accepted") &&
      sent.at(-1)?.error?.code === "rate-limited" && calls.length === remoteAccess.CORA_SEND_BURST, sent.at(-1));

    const stranger = connect(2);
    service.notifyEngineChatsChanged(["chat-1"]);
    const events = (stream) => stream.outbox.filter((frame) => frame.event === "chats.changed");
    check("a change names its chat, to connected phones only",
      events(phone).length === 1 && events(phone)[0].payload.chatIds[0] === "chat-1" && events(stranger).length === 0, events(phone));
  } finally {
    await service.setEnabled(false).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
