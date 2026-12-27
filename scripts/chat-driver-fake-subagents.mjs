// What Grok 1.0.116, Antigravity 1.6.4 and Oh My Pi 19 send about their
// subagents, as recorded from the real agents. For chat-driver-fake-acp.mjs.
export function subagentScripts({ style, session, write, update, say, ask, pause, note }) {
  const notify = (method, value, sessionId = session) => write({ jsonrpc: "2.0", method, params: { sessionId, update: value, _meta: { agentTimestampMs: Date.now() } } });
  const options = [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }];

  const grok = {
    cancelled: new Map(),
    call: (id, description, background, extra = {}) => update({
      sessionUpdate: "tool_call", toolCallId: id, title: "spawn_subagent", rawInput: { description, prompt: `${description} please`, background }, _meta: { "x.ai/tool": { name: "spawn_subagent" } }, ...extra,
    }),
    spawned: (child, description, method = "_x.ai/session_notification", parent = session) => notify(method, {
      sessionUpdate: "subagent_spawned", subagent_id: child, child_session_id: child, parent_session_id: parent, subagent_type: "general-purpose", description, model: "grok-small",
    }, parent),
    finished: (child, status, result, method = "_x.ai/session_notification") => notify(method, {
      sessionUpdate: "subagent_finished", subagent_id: child, child_session_id: child, status, ...result, will_wake: false,
    }),
    completed: (id, child, output) => update({
      sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { type: "SubagentCompleted", output, subagent_id: child },
      content: [{ type: "content", content: { type: "text", text: `${output}\n\n<subagent_meta>id=${child}</subagent_meta>` } }],
    }),
    started: (id, child) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { type: "Text", text: `Subagent started in background.\nsubagent_id: ${child}\ndescription: x` } }),
    async work(child, call = "c1") {
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "the prompt" } }, child);
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${child} looks` } }, child);
      update({ sessionUpdate: "tool_call", toolCallId: call, title: "Execute `ls`", kind: "execute", rawInput: { command: "ls" } }, child);
      update({ sessionUpdate: "plan", entries: [{ content: "the child's own plan", status: "pending" }] }, child);
      update({ sessionUpdate: "tool_call_update", toolCallId: call, status: "completed", rawOutput: { output: "a.txt\n", exit_code: 0 } }, child);
      notify("_x.ai/session_notification", { sessionUpdate: "turn_completed" }, child);
    },
  };

  const GROK = {
    async agents() {
      grok.call("g1", "Read one", false);
      grok.call("g2", "Read two", false);
      grok.spawned("kid-2", "Read two");
      grok.spawned("kid-1", "Read one");
      await Promise.all([grok.work("kid-1"), grok.work("kid-2")]);
      grok.finished("kid-1", "completed", { output: "one is fine" });
      grok.finished("kid-2", "failed", { error: "the model is down" });
      grok.completed("g1", "kid-1", "one is fine");
      update({ sessionUpdate: "tool_call_update", toolCallId: "g2", status: "failed", rawOutput: { error: "tool_execution_failed", message: "the model is down" }, content: [] });
      say("both read");
    },
    async agentasks() {
      grok.call("g3", "Asks", false);
      grok.spawned("kid-3", "Asks");
      const answer = await ask("session/request_permission", { toolCall: { toolCallId: "p1", kind: "execute", rawInput: { command: "rm x" }, _meta: { "x.ai/requestingSessionId": "kid-3" } }, options });
      note({ childAnswer: answer });
      update({ sessionUpdate: "tool_call_update", toolCallId: "p1", status: "completed", rawOutput: { output: "gone" } }, "kid-3");
      grok.finished("kid-3", "completed", { output: "asked" });
      grok.completed("g3", "kid-3", "asked");
    },
    async agentbackground() {
      grok.call("g4", "Long look", true);
      grok.spawned("kid-4", "Long look");
      grok.started("g4", "kid-4");
      say("it runs");
      void (async () => {
        await pause(150);
        const answer = await ask("session/request_permission", { toolCall: { toolCallId: "p2", kind: "execute", rawInput: { command: "curl x" }, _meta: { "x.ai/requestingSessionId": "kid-4" } }, options });
        note({ lateAnswer: answer });
        grok.finished("kid-4", "completed", { output: "a long answer" });
      })();
    },
    async agentstop() {
      grok.call("g5", "Endless", true);
      grok.spawned("kid-5", "Endless");
      grok.started("g5", "kid-5");
    },
    async agentnested() {
      grok.call("g6", "Outer", false);
      grok.spawned("kid-6", "Outer");
      update({ sessionUpdate: "tool_call", toolCallId: "in1", title: "spawn_subagent", rawInput: { description: "Inner", prompt: "deeper" }, _meta: { "x.ai/tool": { name: "spawn_subagent" } } }, "kid-6");
      grok.spawned("kid-7", "Inner", "_x.ai/session_notification", "kid-6");
      await grok.work("kid-7");
      grok.finished("kid-7", "completed", { output: "inner done" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "in1", status: "completed", rawOutput: { type: "SubagentCompleted", output: "inner done", subagent_id: "kid-7" } }, "kid-6");
      grok.finished("kid-6", "completed", { output: "outer done" });
      grok.completed("g6", "kid-6", "outer done");
    },
  };

  const agy = (id, name, rawInput, status, extra = {}) => update({ sessionUpdate: status === "in_progress" || status === "pending" ? "tool_call" : "tool_call_update", toolCallId: id, name, title: `Run ${name}`, kind: name === "run_command" ? "execute" : "other", status, rawInput, ...extra });
  const start = (id, Role) => {
    const input = { Prompt: `${Role} the folder`, Role, TypeName: "self", ...(Role === "Tester" ? { Model: "flash" } : { Model: "inherit" }) };
    agy(id, "invoke_subagent", input, "in_progress");
    agy(id, "invoke_subagent", input, "completed");
  };
  const childAsks = async (child) => {
    const call = { toolCallId: `${child}:1`, name: "run_command", kind: "execute", rawInput: { CommandLine: `ls ${child}` } };
    agy(call.toolCallId, "run_command", call.rawInput, "pending");
    await ask("session/request_permission", { toolCall: call, options });
    agy(call.toolCallId, "run_command", call.rawInput, "completed", { rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nx\n", exit_code: 0 } });
  };
  const ANTIGRAVITY = {
    async agents() { start("i1", "Checker"); await childAsks("conv-1"); say("checked"); },
    async agentpair() { start("i2", "Checker"); start("i3", "Tester"); await Promise.all([childAsks("conv-2"), childAsks("conv-3")]); say("both"); },
    async agentfails() {
      agy("i4", "invoke_subagent", { Role: "Broken" }, "in_progress");
      agy("i4", "invoke_subagent", { Role: "Broken" }, "failed", { content: [{ type: "content", content: { type: "text", text: "Prompt is required" } }] });
    },
  };

  const progress = (name, status, more = {}) => ({ id: name, agent: "task", status, task: `Complete assignment thoroughly:\n\n${name} it`, assignment: `${name} it`, recentOutput: [], ...more });
  const batch = (id, state, list, status = "in_progress") => update({ sessionUpdate: "tool_call_update", toolCallId: id, status, rawOutput: { content: [{ type: "text", text: "Spawned" }], details: { results: [], progress: list, async: { state, type: "task" } } } });
  const model = { resolvedModelIdentity: "fake/small", resolvedModel: "fake/small:high" };
  const OMP = {
    async agents() {
      update({ sessionUpdate: "tool_call", toolCallId: "o1", name: "task", title: "task", kind: "other", status: "pending", rawInput: { context: "c", tasks: [] } });
      batch("o1", "running", [progress("One", "pending"), progress("Two", "pending")]);
      batch("o1", "running", [progress("One", "pending"), progress("Two", "pending")], "completed");
      batch("o1", "running", [progress("One", "running", model), progress("Two", "running", model)]);
      say("they run");
      setTimeout(() => batch("o1", "running", [progress("One", "completed", { ...model, recentOutput: ["second", "first"] }), progress("Two", "running", model)]), 150);
      setTimeout(() => batch("o1", "completed", [progress("One", "completed", { ...model, recentOutput: ["second", "first"] }), progress("Two", "failed", { ...model, retryFailure: { errorMessage: "quota" } })], "completed"), 300);
    },
    async agentfails() {
      update({ sessionUpdate: "tool_call", toolCallId: "o2", name: "task", title: "task", kind: "other", status: "pending", rawInput: {} });
      update({ sessionUpdate: "tool_call_update", toolCallId: "o2", status: "failed", rawOutput: { content: [{ type: "text", text: "Not a batch" }], details: { results: [] }, isError: true }, content: [{ type: "content", content: { type: "text", text: "Not a batch" } }] });
    },
  };

  /** A stored conversation, in the order the agent repeats it. */
  const replay = () => {
    const user = (text) => update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    user("start them");
    if (style === "grok") {
      const again = "_x.ai/session/update";
      const stored = (id, description, output) => update({ sessionUpdate: "tool_call", toolCallId: id, title: description, status: "completed", rawInput: { variant: "Task", description, prompt: "p" }, rawOutput: output });
      const background = (child) => ({ type: "Text", text: `Subagent started in background.\nsubagent_id: ${child}\ndescription: x` });
      grok.spawned("kid-1", "Front", again);
      grok.finished("kid-1", "completed", { output: "front answer" }, again);
      stored("g1", "Front", { type: "SubagentCompleted", output: "front answer", subagent_id: "kid-1" });
      grok.spawned("kid-2", "Behind", again);
      stored("g2", "Behind", background("kid-2"));
      grok.spawned("kid-3", "Lost", again);
      stored("g3", "Lost", background("kid-3"));
      grok.finished("kid-2", "completed", { output: "late answer" }, again);
      user("<system-reminder>\nWhile you were idle, 1 background subagent completed\n</system-reminder>");
      say("it came");
    } else if (style === "antigravity") {
      update({ sessionUpdate: "tool_call", toolCallId: "i1", name: "invoke_subagent", title: "Run invoke_subagent", kind: "other", status: "completed", rawInput: { Prompt: "Look", Role: "Checker" } });
    } else {
      update({ sessionUpdate: "tool_call", toolCallId: "o1", name: "task", title: "task", kind: "other", status: "pending", rawInput: {} });
      batch("o1", "running", ["One", "Two", "Three", "Lost"].map((name) => progress(name, "pending")), "completed");
      user("Background job One finished after 584ms: One\nBackground job Two failed (exit code 1) after 2s: Two");
      user("Background job Three was cancelled after 2s: Three");
      say("it came");
    }
  };

  return {
    turns: { grok: GROK, antigravity: ANTIGRAVITY, omp: OMP }[style] ?? {},
    replay,
    cancelAgent: (id) => {
      if (id !== "kid-5") return { result: { subagentId: id, cancelled: false, outcome: { kind: "not_found" } } };
      setTimeout(() => grok.finished(id, "cancelled", { error: "Subagent was cancelled" }), 20);
      return { result: { subagentId: id, cancelled: true } };
    },
  };
}
