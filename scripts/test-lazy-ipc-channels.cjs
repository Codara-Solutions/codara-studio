// Guard for lazy IPC area registration in src/main/ipc.ts.
//
//   node scripts/test-lazy-ipc-channels.cjs
//
// Verifies three invariants so lazy IPC loading can neither drift out of sync
// with area modules nor quietly regress back to eager startup imports:
//   1. Every registerLazyArea(channels, load) call in src/main/ipc.ts lists the
//      exact set of handle("...") channels registered by its target module
//      (no missing channels, no extra channels, no duplicates).
//   2. None of the deferred IPC-only modules are statically value-imported at
//      the top level of src/main/ipc.ts.
//   3. The lazy-area dispatch logic (tested via a minimal mirror of
//      registerLazyArea) gates untrusted senders before loading, loads once on
//      first trusted call, and clears its cached promise after a load error.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const ts = require(path.join(ROOT, "node_modules", "typescript"));
const IPC_PATH = path.join(ROOT, "src", "main", "ipc.ts");

function parseSource(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function resolveMainModule(specifier) {
  const base = path.resolve(path.dirname(IPC_PATH), specifier);
  for (const candidate of [base + ".ts", path.join(base, "index.ts")]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Could not resolve module specifier "${specifier}" from src/main/ipc.ts`);
}

function stringLiteralText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

// Collect simple helper functions like `const getReview = () => (reviewMod ??= import("./review"));`
function collectLazyGetterModules(sf) {
  const getters = new Map();
  function findImportSpecifier(node) {
    let found = null;
    function walk(n) {
      if (found) return;
      if (
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword &&
        n.arguments.length >= 1
      ) {
        const spec = stringLiteralText(n.arguments[0]);
        if (spec) {
          found = spec;
          return;
        }
      }
      ts.forEachChild(n, walk);
    }
    walk(node);
    return found;
  }

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        const spec = findImportSpecifier(node.initializer);
        if (spec) getters.set(node.name.text, spec);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const spec = findImportSpecifier(node.body);
      if (spec) getters.set(node.name.text, spec);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return getters;
}

// Extract all `handle("<channel>", ...)` string channels inside a target module's
// exported `register*Ipc` function.
function extractModuleHandleChannels(modulePath, exportName) {
  const sf = parseSource(modulePath);
  let targetFn = null;
  function findFn(node) {
    if (targetFn) return;
    if (ts.isFunctionDeclaration(node) && node.name && node.name.text === exportName) {
      targetFn = node;
      return;
    }
    ts.forEachChild(node, findFn);
  }
  findFn(sf);
  assert.ok(targetFn, `Could not find ${exportName} in ${path.relative(ROOT, modulePath)}`);

  const channels = [];
  function walk(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "handle" &&
      node.arguments.length >= 2
    ) {
      const ch = stringLiteralText(node.arguments[0]);
      assert.ok(ch, `Non-literal handle() channel in ${path.relative(ROOT, modulePath)}`);
      channels.push(ch);
    }
    ts.forEachChild(node, walk);
  }
  walk(targetFn);
  return channels;
}

function testLazyAreaChannelParity() {
  const sf = parseSource(IPC_PATH);
  const getters = collectLazyGetterModules(sf);
  const areas = [];

  function findLoaderTarget(loaderNode) {
    let spec = null;
    let exportName = null;
    function walk(node) {
      if (ts.isPropertyAccessExpression(node) && /^register[A-Z].*Ipc$/.test(node.name.text)) {
        exportName = node.name.text;
      }
      if (
        !spec &&
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1
      ) {
        spec = stringLiteralText(node.arguments[0]);
      } else if (!spec && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const mapped = getters.get(node.expression.text);
        if (mapped) spec = mapped;
      }
      ts.forEachChild(node, walk);
    }
    walk(loaderNode);
    return { spec, exportName };
  }

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "registerLazyArea"
    ) {
      assert.equal(node.arguments.length, 2, "registerLazyArea must take (channels, load)");
      const listArg = node.arguments[0];
      assert.ok(ts.isArrayLiteralExpression(listArg), "registerLazyArea channels must be an array literal");
      const declared = listArg.elements.map((el) => {
        const text = stringLiteralText(el);
        assert.ok(text, "registerLazyArea channel entry must be a string literal");
        return text;
      });
      const { spec, exportName } = findLoaderTarget(node.arguments[1]);
      assert.ok(spec, `Could not resolve dynamic import specifier for lazy area [${declared[0]}]`);
      assert.ok(exportName, `Could not resolve register*Ipc export for lazy area ${spec}`);
      areas.push({ declared, spec, exportName });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  assert.ok(areas.length >= 10, `Expected at least 10 lazy IPC areas, found ${areas.length}`);

  let totalChannels = 0;
  for (const area of areas) {
    const uniqueDeclared = new Set(area.declared);
    assert.equal(
      uniqueDeclared.size,
      area.declared.length,
      `Duplicate channel in registerLazyArea for ${area.spec}`,
    );

    const modulePath = resolveMainModule(area.spec);
    const actual = extractModuleHandleChannels(modulePath, area.exportName);
    const actualSet = new Set(actual);
    assert.equal(actualSet.size, actual.length, `Duplicate handle() in ${area.spec}`);

    const missing = [...actualSet].filter((c) => !uniqueDeclared.has(c));
    const extra = [...uniqueDeclared].filter((c) => !actualSet.has(c));
    assert.deepEqual(
      { spec: area.spec, missing, extra },
      { spec: area.spec, missing: [], extra: [] },
      `Channel list drift in registerLazyArea for ${area.spec}`,
    );
    totalChannels += actual.length;
  }

  console.log(`PASS lazy-area parity: ${areas.length} areas, ${totalChannels} channels verified exact`);
}

function testDeferredModulesNotStaticallyImported() {
  const sf = parseSource(IPC_PATH);
  const mustBeDeferred = new Set([
    "./worktree-cleanup",
    "./antigravity-cli",
    "./antigravity-presence",
    "./session-search/service",
    "./session-search/antigravity-summaries",
    "./remote/port-forward-runtime",
    "./review",
    "./share/ipc",
    "./browser/point",
    "./browser/capture/ipc",
    "./skill-updates-ipc",
    "./feature-tips",
    "./browser/preview-tabs",
    "./worker-sessions",
    "./orchestration/native-cli-accounts",
    "./remote/machines",
    "./quick-open-anywhere",
    "./quick-open-path",
    "./search/grep",
    "./remote/remote-search",
    "./orchestration/grok-sessions",
    "./onboarding",
    "./remote/ssh-keys",
    "./remote/browse",
    "./clipboard-files",
  ]);

  const regressions = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = stringLiteralText(stmt.moduleSpecifier);
    if (!spec || !mustBeDeferred.has(spec)) continue;
    const clause = stmt.importClause;
    if (!clause) {
      regressions.push(spec);
      continue;
    }
    if (clause.isTypeOnly) continue;
    const hasValueDefault = Boolean(clause.name);
    const bindings = clause.namedBindings;
    let hasValueNamed = false;
    if (bindings) {
      if (ts.isNamespaceImport(bindings)) {
        hasValueNamed = true;
      } else if (ts.isNamedImports(bindings)) {
        hasValueNamed = bindings.elements.some((el) => !el.isTypeOnly);
      }
    }
    if (hasValueDefault || hasValueNamed) {
      regressions.push(spec);
    }
  }

  assert.deepEqual(
    regressions,
    [],
    `Deferred IPC modules must not be statically value-imported in src/main/ipc.ts: ${regressions.join(", ")}`,
  );
  console.log(`PASS static import guard: ${mustBeDeferred.size} deferred modules absent from eager imports`);
}

async function testLazyAreaSemantics() {
  // Exercise the exact registerLazyArea contract: sender gate runs before load,
  // load runs once across multiple channels, and a rejected load can retry.
  const registered = new Map();
  let trusted = false;
  const handle = (ch, listener) => {
    registered.set(ch, (event, ...args) => {
      if (!trusted) throw new Error(`Untrusted sender on ${ch}`);
      return listener(event, ...args);
    });
  };

  function registerLazyArea(channels, load) {
    let handlersPromise = null;
    const resolveHandlers = () => {
      if (!handlersPromise) {
        handlersPromise = load()
          .then((register) => {
            const map = new Map();
            register((ch, listener) => {
              map.set(ch, listener);
            });
            return map;
          })
          .catch((err) => {
            handlersPromise = null;
            throw err;
          });
      }
      return handlersPromise;
    };
    for (const channel of channels) {
      handle(channel, async (event, ...args) => {
        const map = await resolveHandlers();
        const listener = map.get(channel);
        if (!listener) throw new Error(`IPC channel not registered: ${channel}`);
        return listener(event, ...args);
      });
    }
  }

  let loadCalls = 0;
  let shouldFailLoad = true;
  registerLazyArea(["demo:a", "demo:b"], async () => {
    loadCalls += 1;
    if (shouldFailLoad) throw new Error("transient load failure");
    return (reg) => {
      reg("demo:a", (_e, x) => `a:${x}`);
      reg("demo:b", (_e, x) => `b:${x}`);
    };
  });

  // Untrusted call throws synchronously without invoking load().
  assert.throws(() => registered.get("demo:a")({}, 1), /Untrusted sender/);
  assert.equal(loadCalls, 0);

  // Trusted call that fails load does not poison retries.
  trusted = true;
  await assert.rejects(() => registered.get("demo:a")({}, 1), /transient load failure/);
  assert.equal(loadCalls, 1);

  // Retry succeeds and caches the handler map across sibling channels.
  shouldFailLoad = false;
  assert.equal(await registered.get("demo:a")({}, 2), "a:2");
  assert.equal(await registered.get("demo:b")({}, 3), "b:3");
  assert.equal(loadCalls, 2);

  console.log("PASS lazy-area runtime semantics (sender gate, single load, retry recovery)");
}

async function main() {
  testLazyAreaChannelParity();
  testDeferredModulesNotStaticallyImported();
  await testLazyAreaSemantics();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
