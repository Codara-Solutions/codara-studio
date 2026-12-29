// Chat and Terminal taking turns on one conversation, with the real codex TUI.
const assert = require("node:assert/strict");
const pty = require("node-pty");
const { processes } = require("./lab.cjs");
const { message, call } = require("./model.cjs");
const { PNG, image, pause } = require("./scenarios.cjs");

const ROUNDS = 3;

// Studio always starts Codex with overrides of its own. Without any, Codex hands
// the conversation to a shared daemon that keeps it for a minute after a quit.
const OVERRIDE = ["-c", "check_for_update_on_startup=false"];

function openTerminal(lab, id) {
  const terminal = pty.spawn(lab.binary, ["resume", id, ...OVERRIDE], { cols: 120, rows: 40, cwd: lab.cwd, env: lab.env, name: "xterm-256color" });
  const view = { terminal, screen: "", exited: new Promise(resolve => terminal.onExit(resolve)) };
  terminal.onData(data => {
    view.screen += data;
    // Codex asks the terminal where the cursor is and what it can do.
    if (data.includes("\x1b[6n")) terminal.write("\x1b[1;1R");
    if (data.includes("\x1b[c")) terminal.write("\x1b[?62c");
  });
  return view;
}

/** Opens the conversation in the real terminal UI, says one thing and quits. */
async function inTerminal(lab, id, shown, text) {
  const view = openTerminal(lab, id);
  const { terminal, exited } = view;
  const until = async (test, what) => {
    for (let tries = 0; !test(); tries++) {
      assert.ok(tries < 200, `the terminal never ${what}\n${view.screen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").slice(-1_500)}`);
      await pause(100);
    }
  };
  try {
    await until(() => view.screen.includes(shown) || view.screen.includes("Try new model"), "opened the conversation");
    if (view.screen.includes("Try new model")) terminal.write("2");
    await until(() => view.screen.includes(shown), "showed the conversation");
    await pause(500);
    let history;
    lab.model.route = body => {
      const input = JSON.stringify(body.input);
      // The terminal also asks for a title of its own.
      if (input.includes("single-line task title")) return message("A title");
      history = input;
      return message(`heard ${text}`);
    };
    terminal.write(text);
    await pause(300);
    terminal.write("\r");
    await until(() => view.screen.includes(`heard ${text}`), "showed the answer");
    await pause(500);
    terminal.write("\x03");
    await pause(200);
    terminal.write("\x03");
    await Promise.race([exited, pause(8_000).then(() => { throw new Error("the terminal did not quit"); })]);
    return history;
  } finally {
    lab.model.route = null;
    try { terminal.kill("SIGKILL"); } catch { /* it has quit */ }
  }
}

exports.handoff = {
  model: "gpt-5.5",
  async run(lab) {
    const { model } = lab;
    // A chat nobody wrote in was never saved, and the terminal cannot open it.
    const empty = await lab.open();
    const emptyId = empty.session.threadId;
    assert.equal((await empty.session.close()).nativeSessionId, null);
    const refused = openTerminal(lab, emptyId);
    const quit = await Promise.race([refused.exited, pause(15_000)]);
    refused.terminal.kill("SIGKILL");
    assert.ok(quit, `codex resume opened an unsaved conversation\n${refused.screen.slice(-1_000)}`);
    assert.match(refused.screen, /no (?:saved session|rollout) found/i);

    const said = [];
    let id;
    for (let round = 1; round <= ROUNDS; round++) {
      let chat = await lab.open({ ...(id ? { nativeSessionId: id } : {}), settings: { permissionMode: "auto" } });
      const texts = () => chat.snapshot.items.filter(item => item.type === "user").map(item => item.text);
      assert.deepEqual(texts(), said);

      model.queue.push(message(`A dot in round ${round}`));
      await chat.turn({ text: `Picture ${round}`, images: [image] });
      model.queue.push({ items: [call("exec_command", { cmd: `touch ${lab.home}/round-${round}`, sandbox_permissions: "require_escalated", justification: "May I?" })] });
      let count = chat.turns();
      await chat.start(`Approve ${round}`);
      const request = await chat.request("approval");
      await chat.session.respond(request.id, { type: "approval", optionId: request.options.find(option => option.role === "allow").id });
      await chat.ended(count + 1);

      model.queue.push({ items: [call("exec_command", { cmd: `sleep 0.5; echo working; sleep 97${round}` })] });
      count = chat.turns();
      await chat.start(`Stop ${round}`);
      await chat.until(({ items }) => items.at(-1).output?.includes("working"), "the command to start");
      await chat.session.stop();
      assert.equal((await chat.ended(count + 1)).status, "stopped");

      await chat.session.configure({ fastMode: true });
      await chat.turn(`Fast ${round}`);
      assert.equal(model.requests.at(-1).service_tier, "priority");

      model.queue.push({ items: [call("exec_command", { cmd: `sleep 1; echo working; sleep 98${round}` })] });
      await chat.start(`Killed ${round}`);
      await chat.until(({ items }) => items.at(-1).output?.includes("working"), "the command to start");
      id = chat.snapshot.nativeSessionId;
      chat.kill();
      await chat.until((_, { exits }) => exits.length === 1, "the exit");
      await chat.session.close();
      said.push(`Picture ${round}`, `Approve ${round}`, `Stop ${round}`, `Fast ${round}`, `Killed ${round}`);

      chat = await lab.open({ nativeSessionId: id });
      assert.deepEqual(texts(), said);
      const other = lab.open({ nativeSessionId: id });
      await assert.rejects(other, /open in another Codex window/);
      // A command still running when the chat closes goes with it.
      model.queue.push({ items: [call("exec_command", { cmd: `echo serving; sleep 99${round}`, yield_time_ms: 300 })] });
      await chat.turn(`Again ${round}`);
      said.push(`Again ${round}`);
      assert.equal(chat.session.background().length, 1);
      const pid = chat.pid;
      assert.equal((await chat.session.close()).nativeSessionId, id);
      assert.throws(() => process.kill(pid, 0));
      assert.deepEqual(processes().filter(entry => new RegExp(`sleep 9[789]${round}`).test(entry.command)), []);

      const line = `Terminal ${round}`;
      const history = await inTerminal(lab, id, `Again ${round}`, line);
      said.push(line);
      for (const text of said) assert.ok(history.includes(text), `the terminal lost ${text}`);
      assert.ok(history.includes(PNG.toString("base64")), "the terminal lost the picture");
    }
    const last = await lab.open({ nativeSessionId: id });
    const users = last.snapshot.items.filter(item => item.type === "user");
    assert.deepEqual(users.map(item => item.text), said);
    assert.equal(users.filter(item => item.images?.[0].url).length, ROUNDS);
    const { nativeSessionId: copy } = await last.session.fork();
    await inTerminal(lab, copy, said.at(-1), "copy");
    await last.session.close();
  },
};
