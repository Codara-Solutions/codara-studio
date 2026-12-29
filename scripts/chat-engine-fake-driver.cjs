"use strict";

// A ChatDriver the chat engine suites script by hand. Every call an agent
// would answer waits in `calls` until the test resolves or rejects it, so a
// test decides what happens between a request and its answer. Methods listed
// in `auto` answer by themselves.

const ALL = {
  images: true, files: true, steer: true, fork: true, rewind: true, compact: true, fastMode: true,
  modelChange: true, effortChange: true, permissionModes: [{ id: "ask", label: "Ask" }], mcpApps: false, stopBackground: true,
};

/** Beyond any real process, because the engine looks below it and may end what it finds. */
const AGENT_PID = 999_999_999;

function deferred() {
  const out = {};
  out.promise = new Promise((resolve, reject) => Object.assign(out, { resolve, reject }));
  return out;
}

function createFakeDriver({ runtime = "codex", capabilities = {}, auto = ["open", "close", "configure"], refusal = null, history = [], extra = {} } = {}) {
  const fake = {
    /** One entry for each process this driver started. */
    processes: [],
    refusal,
    history,
    auto: new Set(auto),
    get last() { return fake.processes.at(-1); },
    running: () => fake.processes.filter((process) => process.alive).length,
    driver: {
      runtime,
      unsupported: async () => fake.refusal,
      open(context) {
        const process = {
          context, calls: [], alive: true, background: [],
          emit: (event) => context.emit(event),
          exit(info = { expected: false }) {
            process.alive = false;
            context.exited(info);
          },
          turn(id, at = Date.now()) { context.emit({ type: "turn-started", turnId: id, at }); },
          end(id, status = "done") { context.emit({ type: "turn-ended", turnId: id, status }); },
          named: (name) => process.calls.filter((call) => call.name === name),
          /** The oldest unanswered call of that name. */
          pending(name) {
            const call = process.calls.find((entry) => entry.name === name && !entry.settled);
            if (!call) throw new Error(`no pending ${name}; calls: ${process.calls.map((entry) => entry.name).join(", ")}`);
            return call;
          },
        };
        const call = (name, answer) => (...args) => {
          const entry = { name, args, settled: false, ...deferred() };
          for (const how of ["resolve", "reject"]) {
            const settle = entry[how];
            entry[how] = (value) => { entry.settled = true; settle(value); };
          }
          process.calls.push(entry);
          if (fake.auto.has(name)) entry.resolve(answer?.());
          return entry.promise;
        };
        fake.processes.push(process);
        for (const item of fake.history) context.emit({ type: "item", item });
        const session = {
          capabilities: { ...ALL, ...capabilities },
          send: call("send"),
          steer: call("steer"),
          stop: call("stop"),
          respond: call("respond"),
          configure: call("configure"),
          compact: call("compact"),
          stopBackground: call("stopBackground"),
          pid: AGENT_PID,
          rewind: call("rewind"),
          fork: call("fork"),
          earlier: call("earlier"),
          close: () => call("close", () => ({ nativeSessionId: context.request.nativeSessionId ?? process.sessionId ?? null, settings: {} }))()
            .then((result) => { process.alive = false; return result; }),
          background: () => process.background,
          wakesSoon: () => process.wakesSoon === true,
          ...extra,
        };
        process.session = session;
        return call("open", () => session)().catch((error) => { process.alive = false; throw error; });
      },
    },
  };
  return fake;
}

module.exports = { AGENT_PID, createFakeDriver, deferred };
