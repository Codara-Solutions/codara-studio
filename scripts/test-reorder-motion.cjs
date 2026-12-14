// Exercise the actual handoff from the sliding preview to committed layout.
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const result = esbuild.buildSync({
  entryPoints: [path.resolve(__dirname, "../src/renderer/src/lib/selectionMotion.ts")],
  bundle: true,
  platform: "node",
  write: false,
});
const bundled = { exports: {} };
new Function("module", "require", result.outputFiles[0].text)(bundled, require);
const { captureDrop, finishListMotion } = bundled.exports;
let reduced = false;
global.window = { matchMedia: () => ({ matches: reduced }) };
global.getComputedStyle = () => ({
  getPropertyValue: (key) => key === "--motion-lift" ? "275ms" : "ease-out",
});
const animations = [];
function row(position, kind, parent = null) {
  return {
    position,
    parentElement: { closest: () => parent },
    getBoundingClientRect() { return { left: this.position, top: this.position }; },
    hasAttribute: (name) => name === kind,
    matches: (selector) => selector === `[${kind}]`,
    animate(frames, options) {
      animations.push({ ...options, finish: () => { this.finished = true; } });
      this.frames = frames;
    },
  };
}
const list = {
  isConnected: true,
  querySelector() { return this.source; },
  querySelectorAll() { return this.items; },
  getAnimations: () => animations,
};

// The neighbour has finished only 30 of its 100px slide at release.
const tab = row(0);
const neighbour = row(70);
const still = row(200);
list.items = [tab, neighbour, still];
list.source = tab;
const commit = captureDrop(list, "left", "[data-tab-id]", 112);
list.items = [neighbour, tab, still];
neighbour.position = 0;
tab.position = 100;
commit();
assert.equal(neighbour.frames[0].translate, "70px 0");
assert.equal(tab.frames[0].translate, "12px 0");
assert.equal(tab.frames[1].translate, "0 0");
assert.equal(still.frames, undefined);
finishListMotion(list);
assert.ok(tab.finished && neighbour.finished, "a second drag measures settled slots");

// Filing a workspace can replace its DOM node and move the containing
// folder. Its members must not inherit that displacement twice.
const folder = row(40, "data-workspace-group-id");
const member = row(72, "data-workspace-id", folder);
list.items = [row(0), folder, member];
const file = captureDrop(list, "top", "[data-workspace-id]", 110);
folder.position = 0;
member.position = 32;
const project = row(68, "data-workspace-id", folder);
project.nextElementSibling = row(104, "data-rail-children-of", folder);
list.source = project;
list.items = [folder, member, project, project.nextElementSibling];
file();
assert.equal(folder.frames[0].translate, "0 40px");
assert.equal(member.frames, undefined);
assert.equal(project.frames[0].translate, "0 2px");
assert.deepEqual(project.nextElementSibling.frames, project.frames);

const pending = captureDrop(list, "top", "[data-workspace-id]", 32);
const count = animations.length;
reduced = true;
pending();
assert.equal(captureDrop(list, "top", "[data-workspace-id]", 32), undefined);
assert.equal(animations.length, count);
console.log("Passed drop continuity, immediate re-grab, nested worktrees and reduced motion.");
