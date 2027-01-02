#!/usr/bin/env node
"use strict";

// What the Catch-up panel's brief says of a request and of a message
// (src/shared/catch-up-brief.ts): the request from its start and in its
// parts, the message's opening statement before its test counts, the points
// after it, and what it told the user to do. English and Spanish.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/shared/catch-up-brief.ts")],
  bundle: true, write: false, platform: "node", format: "cjs", alias: { "@shared": path.join(ROOT, "src/shared") }, logLevel: "silent",
});
const compiled = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, require);
const { catchUpRequest: request, catchUpAnswerBrief: answer, catchUpToldToDo: told } = compiled.exports;

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (error) { failed += 1; console.log(`not ok - ${name}`); console.log(error); }
}

test("a request is its start, never a later question", () => {
  assert.deepEqual(request("yes I want the command to close this session of codara studio and open the new one with these workspaces so I can try you in there... basically! also does codara studio tell agents to clean codara ?"), {
    text: "yes I want the command to close this session of codara studio and open the new one with these workspaces so I can try you in there... basically!",
    points: ["also does codara studio tell agents to clean codara ?"],
  });
  assert.equal(request("Hey! Move the button to the left of the search field. Does it fit?").text, "Move the button to the left of the search field.");
  assert.equal(request("Arregla el men\u00fa de los tres puntos del panel. \u00bfPuedes tambi\u00e9n mirar el bot\u00f3n?").text, "Arregla el men\u00fa de los tres puntos del panel.");
  assert.deepEqual(request("Yes."), { text: "Yes.", points: [] });
});

test("a request of several parts shows them, with the numbers as typed and no image marks", () => {
  assert.deepEqual(request("1 yes works quite nicely... but this doesnt work: [Image #22] the 3 dots... 2 it seems to work a little buggy it shows like sleeping and then it wakes up"), {
    text: "1 yes works quite nicely... but this doesnt work: the 3 dots...",
    points: ["2 it seems to work a little buggy it shows like sleeping and then it wakes up"],
  });
  assert.deepEqual(request("Two things to fix in the panel:\n- the menu\n- the clock").points, ["the menu", "the clock"]);
  assert.deepEqual(request("fix 2 of 3 tests in 1 minute"), { text: "fix 2 of 3 tests in 1 minute", points: [] });
  assert.equal(request("[Image #3]").text, "Image");
});

test("an answer is its opening statement; test counts stay behind it", () => {
  const ready = answer("The command is ready. It closes this Studio and opens the new one with your real workspaces.\n\n```\nnode try.cjs\n```\n\n**Tests:** 749 of 753 unit tests pass. The other four need a build.");
  assert.equal(ready.text, "The command is ready. It closes this Studio and opens the new one with your real workspaces.");
  assert.equal(ready.checks, "Tests: 749 of 753 unit tests pass. The other four need a build.");
  assert.deepEqual(ready.points, []);
  assert.equal(answer("All 12 tests pass. I fixed the date parser.").text, "I fixed the date parser.");
  assert.equal(answer("All 12 tests pass. I fixed the date parser.", "do the tests pass?").text, "All 12 tests pass. I fixed the date parser.");
  assert.equal(answer("All 12 tests pass.").text, "All 12 tests pass.", "alone, it is the news");
  assert.equal(answer("**Changed**\nFixed the dates.\n\n**Verified**\n12 checks passed.").text, "Fixed the dates.");
});

test("an agent named in an answer shows by its name, a bare link as another tab", () => {
  assert.equal(answer("I told [@Claude Code: fix the importer](codara://tab/ws-a/t2) that the export is ready.").text, "I told @Claude Code: fix the importer that the export is ready.");
  assert.equal(answer("I told codara://tab/ws-a/t2 that the export is ready.").text, "I told another tab that the export is ready.");
});

test("courtesies give way to what the message says, and stay when they are all of it", () => {
  const reply = answer("Thanks, that's clear feedback, and you're right: the home page isn't there yet. I'm starting three things now:\n\n- The menu closes as soon as it opens. I'll trace the click first.\n- A tab shows Sleeping while it works.\n\nI'll report the causes as I find them.");
  assert.match(reply.text, /^The home page isn't there yet\. /);
  assert.deepEqual(reply.points, ["The menu closes as soon as it opens. I'll trace the click first.", "A tab shows Sleeping while it works.", "I'll report the causes as I find them."]);
  assert.equal(answer("Good question. The cache is shared.").text, "The cache is shared.");
  assert.equal(answer("Buena pregunta. El men\u00fa ya se abre.\n\n**Pruebas:** 40 de 40 pasan.").text, "El men\u00fa ya se abre.");
  assert.equal(answer("OK.").text, "OK.");
  assert.equal(answer("Yes.").text, "Yes.");
  assert.equal(answer("Resuming."), null);
});

test("an answer that opens with a heading or a list still has its lead and its points", () => {
  assert.equal(answer("## Result\n\nThe cache is per user now.\n\n## Tests\n\n12 checks pass.").text, "The cache is per user now.");
  assert.deepEqual(answer("- Renamed parseRow.\n- Updated four files."), { text: "Renamed parseRow.", points: ["Updated four files."] });
  assert.deepEqual(answer("Two causes are confirmed:\n\n1. **The menu:** the same click closes it.\n   - seen twice\n2. **Sleeping:** the state is read too early.").points,
    ["The menu: the same click closes it.", "Sleeping: the state is read too early."]);
  for (const line of answer("It works. " + "This sentence goes on about one more detail of the drawer. ".repeat(12)).points) assert.match(line, /\.$/);
});

test("what the user was told to do, not what they may do and not a list of changes", () => {
  for (const [text, want] of [
    ["The build is ready. Run it in your own terminal, not in here.", "Run it in your own terminal, not in here."],
    ["Fixed. You need to restart the app to see it.", "You need to restart the app to see it."],
    ["Listo. Tienes que reiniciar la app para verlo.", "Tienes que reiniciar la app para verlo."],
    ["Done. To try it, open the app menu.", "To try it, open the app menu."],
    ["I moved the parser. Should I also delete the old file?", "Should I also delete the old file?"],
  ]) assert.equal(told(text), want);
  assert.equal(told("You need to restart the app to see it."), "You need to restart the app to see it.");
  for (const text of ["Fixed. If you want, run it in a terminal.", "You don't need to restart the app.", "Changed:\n- Run the parser first\n- Open the socket later", "The tests run in the CI.", "No tienes que reiniciar la app.", "I can't tell which step it was. Click that line to open it and see.", "Open the menu to see the old ones."]) assert.equal(told(text), null, text);
});

test("a long run of the same words is read at once", () => {
  const start = performance.now();
  for (const words of ["when the thing ", "now then next first ", "thanks, ", "a-", "the 12 of 12 tests ", "1 2 3 ", "- a b\n", "[Image ", "/a", "all the every both "]) {
    const text = words.repeat(Math.floor(6000 / words.length));
    for (const read of [request, answer, told]) read(text);
  }
  const took = performance.now() - start;
  assert.ok(took < 2000, `${Math.round(took)}ms`);
});

console.log(failed ? `${failed} failed` : "passed");
process.exit(failed ? 1 : 0);
