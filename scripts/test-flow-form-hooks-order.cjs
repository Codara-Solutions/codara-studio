#!/usr/bin/env node
"use strict";

// The automation flow's WorkerForm and StepForm (NodeContextPanel.tsx) call
// every hook before any early return, so a render that takes the early return
// never calls fewer hooks than the one before (Rules of Hooks). Read from the
// TypeScript syntax tree: the repository has no hooks linter, and the panel
// mounts each form only for its own node kind, so no render reaches the early
// return today.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");

function testNodeContextPanelHooksOrder() {
  const filePath = path.join(ROOT, "src/renderer/src/components/automations/flow/NodeContextPanel.tsx");
  const src = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  const hookNames = new Set(["useState", "useEffect", "useLayoutEffect", "useMemo", "useCallback", "useRef"]);
  const targets = new Set(["WorkerForm", "StepForm"]);
  const checked = new Set();

  function inspectTopLevelStatements(fnNode) {
    assert.ok(fnNode.body && ts.isBlock(fnNode.body), `${fnNode.name.text} must have a block body`);
    let seenEarlyReturn = false;
    function containsHookCall(node) {
      let found = null;
      function walk(n) {
        if (found) return;
        // Skip nested callbacks/functions inside hooks or event handlers.
        if (ts.isFunctionLike(n)) return;
        if (ts.isCallExpression(n)) {
          if (ts.isIdentifier(n.expression) && hookNames.has(n.expression.text)) {
            found = n.expression.text;
            return;
          }
          if (
            ts.isPropertyAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "React" &&
            hookNames.has(n.expression.name.text)
          ) {
            found = n.expression.name.text;
            return;
          }
        }
        ts.forEachChild(n, walk);
      }
      walk(node);
      return found;
    }

    function containsTopLevelReturn(stmt) {
      let found = false;
      function walk(n) {
        if (found || ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n)) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      }
      walk(stmt);
      return found;
    }

    for (const stmt of fnNode.body.statements) {
      const hook = containsHookCall(stmt);
      if (hook) {
        assert.equal(
          seenEarlyReturn,
          false,
          `${fnNode.name.text} calls hook ${hook} after an early return`,
        );
      }
      if (containsTopLevelReturn(stmt)) {
        seenEarlyReturn = true;
      }
    }
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name && targets.has(node.name.text)) {
      checked.add(node.name.text);
      inspectTopLevelStatements(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  assert.equal(checked.size, targets.size, "Expected to verify both WorkerForm and StepForm");
  console.log("PASS: WorkerForm and StepForm call every hook before an early return");
}

testNodeContextPanelHooksOrder();
