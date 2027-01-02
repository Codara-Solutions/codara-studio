// The real EngineChat in headless Chromium, against a scripted chat engine.
// Used by test-chat-engine-browser.cjs.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const chatDir = path.join(root, "src/renderer/src/components/chat-engine");

const PAGE = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { applyChatEvent } from "@shared/chat-engine";
  import { continueTime } from "@shared/chat-limit";
  import EngineChat from "${chatDir}/EngineChat";
  import PaneAgents from "${root}/src/renderer/src/components/Terminal/PaneAgents";
  import SubagentPanel from "${root}/src/renderer/src/tabs/SubagentPanel";
  import { subagentPanel, subagentPanelsVersion, subscribeSubagentPanels } from "${root}/src/renderer/src/lib/subagentPanels";

  const listeners = new Set();
  const cwd = "/work/atlas";
  const now = Date.now();
  const engine = window.engine = {
    calls: [], replies: {}, openResult: null, chat: null, earlierPages: [],
    base(patch = {}) {
      return {
        id: "chat-1", runtime: "claude", cwd, paneId: "pane-1", nativeSessionId: "session-1", seq: 0, state: "idle", turnId: null,
        capabilities: { images: true, files: true, steer: true, fork: true, rewind: true, compact: true, fastMode: true, modelChange: true, effortChange: true, mcpApps: false,
          permissionModes: [
            { id: "ask", label: "Ask first", description: "Asks before it edits files or runs commands", isDefault: true },
            { id: "edits", label: "Accept edits", description: "Edits files freely and asks before commands" },
            { id: "plan", label: "Plan", description: "Reads and plans, and changes nothing" },
            { id: "bypass", label: "Bypass permissions", description: "Runs everything without asking", dangerous: true },
          ] },
        settings: { model: "large", effort: "high", fastMode: false, permissionMode: "ask" },
        models: [
          { id: "large", label: "Large 5", description: "Most capable, for hard problems", efforts: ["low", "medium", "high", "max"].map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) })), defaultEffort: "medium", fastMode: true, images: true, isDefault: true },
          { id: "medium", label: "Medium 5", description: "Fast and capable for everyday work", efforts: ["low", "medium", "high"].map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) })), defaultEffort: "medium", images: true },
          { id: "small", label: "Small 4.5", description: "Quickest, for simple tasks", efforts: [], images: false },
        ],
        commands: [
          { name: "review", kind: "command", description: "Review the current changes", hint: "[branch]", scope: "project" },
          { name: "security-review", kind: "command", description: "Look for security problems in the diff" },
          { name: "release-notes", kind: "skill", description: "Write release notes from merged pull requests", scope: "user", path: "/skills/release-notes" },
          { name: "impeccable", kind: "skill", description: "Design and refine interfaces", scope: "user" },
        ],
        usage: { contextTokens: 68400, contextWindow: 200000, limits: [{ label: "5 hour limit", usedPercent: 41, resetsAt: now + 2.4 * 3600e3 }, { label: "Weekly limit", usedPercent: engine.tight ?? 63, resetsAt: now + 3 * 86400e3 }] },
        items: [], requests: [], queue: [], earlier: false, ...patch,
      };
    },
    set(patch) { engine.chat = engine.base(patch); },
    emit(event, skip = false) {
      engine.chat = applyChatEvent(engine.chat, { id: engine.chat.id, seq: engine.chat.seq + 1, event });
      if (!skip) for (const listener of listeners) listener({ id: engine.chat.id, seq: engine.chat.seq, event });
    },
  };
  const call = (name, fallback) => async (...args) => {
    engine.calls.push([name, ...args]);
    const reply = engine.replies[name];
    return typeof reply === "function" ? reply(...args) : reply ?? fallback?.(...args) ?? { ok: true, value: undefined };
  };
  window.spark = {
    chatEngine: {
      open: call("open", async () => { engine.chat ??= engine.base(); return { ok: true, value: engine.chat }; }),
      snapshot: async id => { engine.calls.push(["snapshot", id]); return engine.chat?.id === id ? engine.chat : null; },
      forPane: async () => engine.live ? engine.chat : null,
      earlier: call("earlier", async () => ({ ok: true, value: engine.earlierPages.shift() ?? { items: [], earlier: false } })),
      send: call("send", async (id, input, { clientId }) => {
        const images = input.images?.map((image, i) => ({ id: "i" + i, name: image.name, mime: image.mime, url: URL.createObjectURL(new Blob([image.bytes], { type: image.mime })) }));
        if (engine.chat.state === "working") {
          engine.emit({ type: "patch", patch: { queueHeld: false, queue: [...engine.chat.queue, { id: "q" + clientId, images, text: input.text, imageCount: images?.length ?? 0, at: Date.now() }] } });
          return { ok: true, value: { delivery: "queued" } };
        }
        engine.emit({ type: "item", item: { id: "user:" + clientId, type: "user", turnId: null, at: Date.now(), text: input.text, images, files: input.files, delivery: "accepted", clientId } });
        return { ok: true, value: { delivery: "accepted" } };
      }),
      dismiss: call("dismiss", async (id, item) => {
        engine.emit({ type: "remove-items", ids: [item] });
        return { ok: true, value: undefined };
      }),
      unqueue: call("unqueue", async (id, queued) => {
        const item = engine.chat.queue.find(entry => entry.id === queued);
        engine.emit({ type: "patch", patch: { queue: engine.chat.queue.filter(entry => entry !== item) } });
        return { ok: true, value: { text: item.text } };
      }),
      editQueued: call("editQueued", async (id, queued, input) => {
        engine.emit({ type: "patch", patch: { queue: engine.chat.queue.map(entry => entry.id === queued ? { ...entry, text: input.text } : entry) } });
        return { ok: true, value: undefined };
      }),
      reorderQueue: call("reorderQueue", async (id, ids) => {
        engine.emit({ type: "patch", patch: { queue: ids.map(id => engine.chat.queue.find(entry => entry.id === id)) } });
        return { ok: true, value: undefined };
      }),
      stopBackground: call("stopBackground"), stop: call("stop"), respond: call("respond"), configure: call("configure", async (id, settings) => {
        engine.emit({ type: "patch", patch: { settings: { ...engine.chat.settings, ...settings } } });
        return { ok: true, value: undefined };
      }), compact: call("compact"),
      continueAtReset: call("continueAtReset", async (id, item) => {
        engine.emit({ type: "patch", patch: { continuesAt: continueTime(engine.chat.items.find(entry => entry.id === item).limit.resetsAt) } });
        return { ok: true, value: undefined };
      }),
      cancelContinue: call("cancelContinue", async () => {
        engine.emit({ type: "patch", patch: { continuesAt: null } });
        return { ok: true, value: undefined };
      }),
      rewind: call("rewind", async (id, item) => {
        const { items } = engine.chat;
        const index = items.findIndex(entry => entry.id === item);
        engine.emit({ type: "remove-items", ids: items.slice(index).map(entry => entry.id) });
        return { ok: true, value: { text: items[index].text } };
      }),
      fork: call("fork", async () => ({ ok: true, value: { nativeSessionId: "forked" } })), close: call("close"),
      trustFolder: call("trustFolder"), continueTargets: call("continueTargets", async () => engine.targets ?? ["claude", "codex", "grok"]),
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    },
    fs: {
      listFiles: async () => ({ files: ["src/app.ts", "src/server/router.ts", "src/server/session.ts", "README.md", "docs/routing notes.md"].map(file => ({ path: cwd + "/" + file })), truncated: false }),
      getPathForFile: file => file.name === "notes.pdf" ? "/work/notes.pdf" : "",
      readText: async () => ({ text: "" }), exists: async () => ({ exists: false }),
    },
    chatStudio: {
      children: async parent => { engine.parent = parent; return structuredClone(engine.children ?? []); },
      stopChild: call("stopChild", async () => null), continueChild: call("continueChild", async () => null),
      openSession: call("openSession", async id => ({ title: "Session", opening: { runtime: "codex", cwd, paneId: id, nativeSessionId: "s" } })),
    },
    paneAgent: {
      delegateDefaults: async () => ({}), children: async target => { engine.target = target; return structuredClone(engine.agents ?? []); },
      inspectChild: call("inspectChild", async () => ["Read the first page."]),
    },
    servers: { launchArgs: { get: async () => ({ args: {} }), check: async () => ({ ok: true, argv: [] }) } },
    workerModels: { catalog: async () => ({ models: [] }) },
    agentCliUpdates: { installed: async () => engine.installed ?? ["claude", "codex"] },
    chatVisuals: { openSecrets: async () => engine.openSecrets ?? [], answerSecret: call("answerSecret", async () => ({ ok: true })), holdSecret: call("holdSecret", async () => undefined), image: async () => ({ ok: false, error: "No picture here." }) },
    clipboard: { writeText: async text => { engine.copied = text; } },
    openExternal: async url => { engine.calls.push(["openExternal", url]); },
    preferences: { load: async () => ({}), onChanged: () => () => {} },
  };
  let mount = null;
  window.opened = [];
  let props;
  // As TerminalStack draws it, beside the pane.
  const Side = () => {
    React.useSyncExternalStore(subscribeSubagentPanels, subagentPanelsVersion);
    const view = subagentPanel("pane-1");
    const narrow = window.innerWidth < 700;
    return view ? <SubagentPanel paneId="pane-1" view={view} visible width={460} min={300} max={700} covers={narrow} onWidth={() => {}} /> : null;
  };
  const render = () => mount.render(<React.StrictMode><EngineChat {...props} /><Side /></React.StrictMode>);
  window.show = (patch = {}) => {
    mount?.unmount();
    mount = createRoot(document.getElementById("pane"));
    props = { chatId: null, opening: { runtime: "claude", cwd, paneId: "pane-1" }, visible: true, active: true, draftKey: "pane-1",
      onOpened: snapshot => window.opened.push(snapshot.id), onOpenInTerminal: () => engine.calls.push(["terminal"]), onForked: id => engine.calls.push(["forked", id]),
      onContinueWith: call("continueWith", async () => ({ ok: false, error: "No agent here." })), ...patch };
    render();
  };
  // The same list over a terminal, in the controls TerminalStack draws there.
  window.terminal = () => {
    mount = createRoot(document.getElementById("pane"));
    mount.render(<><div className="spark-pane-controls" style={{ position: "absolute", top: 8, left: 8, right: 8 }}><PaneAgents paneId="pane-1" runtime="claude" sessionId="session-1" /></div><Side /></>);
  };
  window.update = patch => { props = { ...props, ...patch }; render(); };
  window.hide = () => { mount?.unmount(); mount = null; };
`;

async function bundle() {
  const { outputFiles } = await esbuild.build({
    stdin: { loader: "tsx", resolveDir: root, contents: PAGE },
    outdir: "out", bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    alias: { "@shared": path.join(root, "src/shared") }, external: ["mermaid"],
    loader: { ".svg": "dataurl", ".png": "dataurl", ".woff2": "dataurl", ".woff": "dataurl" }, logLevel: "error",
    plugins: [{
      // Vite expands import.meta.glob; esbuild does not know it.
      name: "vite-glob",
      setup(build) {
        build.onLoad({ filter: /ChatVisualView\.tsx$/ }, args => {
          const frames = path.join(path.dirname(args.path), "frames");
          const names = fs.existsSync(frames) ? fs.readdirSync(frames).filter(name => /^(HtmlVisual|McpAppVisual)\.tsx$/.test(name)) : [];
          const map = `({${names.map(name => `"./frames/${name}": () => import("./frames/${name}")`).join(", ")}})`;
          const source = fs.readFileSync(args.path, "utf8");
          const contents = source.replace(/import\.meta\.glob<\w+>\([^)]*\)/, map);
          if (contents === source) throw new Error("ChatVisualView no longer loads its frames with import.meta.glob");
          return { loader: "tsx", contents };
        });
      },
    }],
  });
  const text = suffix => outputFiles.filter(file => file.path.endsWith(suffix)).map(file => file.text).join("\n");
  const fonts = await esbuild.build({
    stdin: { loader: "js", resolveDir: root, contents: `
      import "@fontsource/inter/400.css"; import "@fontsource/inter/500.css"; import "@fontsource/inter/600.css";
      import "@fontsource/jetbrains-mono/400.css"; import "./src/renderer/src/styles.css";` },
    outdir: "out", bundle: true, write: false, loader: { ".woff2": "dataurl", ".woff": "dataurl", ".png": "dataurl", ".svg": "dataurl" }, logLevel: "error",
  });
  return { script: text(".js"), css: fonts.outputFiles.filter(file => file.path.endsWith(".css")).map(file => file.text).join("\n") + "\n" + text(".css") };
}

async function openPage(browser, built, { width = 960, height = 720, theme = "codara-graphite", mode = "dark", reducedMotion = "no-preference" } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  page.on("console", entry => { if (entry.type() === "error") errors.push(entry.text()); });
  await page.route("https://chat.test/", route => route.fulfill({ contentType: "text/html", body:
    `<!doctype html><html data-theme="${theme}" data-theme-mode="${mode}" data-glass="off"><body style="margin:0"><div id="pane" style="position:fixed;inset:0"></div></body></html>` }));
  await page.goto("https://chat.test/");
  await page.addStyleTag({ content: built.css });
  await page.addScriptTag({ content: built.script });
  return { page, errors, close: () => context.close() };
}

module.exports = { bundle, openPage };
