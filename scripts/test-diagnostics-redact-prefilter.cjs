#!/usr/bin/env node
"use strict";

// Parity fuzz test and throughput guard for the redaction prefilters in
// src/main/diagnostics/redact.ts. Compares against an un-prefiltered reference
// implementation on 50,000 deterministic mixed inputs and verifies the speedup.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const REDACT_TS = path.join(ROOT, "src", "main", "diagnostics", "redact.ts");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Reference un-prefiltered implementation matching pre-prefilter behavior.
function makeReference(redactMod) {
  const REDACTED = redactMod.REDACTED;
  const REDACTED_EMAIL = redactMod.REDACTED_EMAIL;
  const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const TOKEN_SHAPES = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
    /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
    /\bsk-(?:or-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    /\bglpat-[A-Za-z0-9_-]{16,}/g,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
    /\bxai-[A-Za-z0-9_-]{16,}/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bAIza[0-9A-Za-z_-]{30,}/g,
    /\bnpm_[A-Za-z0-9]{30,}/g,
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g,
  ];
  const SENSITIVE_NAME =
    "[A-Za-z0-9_.-]{0,64}?(?:token|secret|password|passwd|passphrase|pass|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth|authorization|cookie|session[_-]?id|credentials?|signature)";
  const RULES = [
    [/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:"'<>]+(?::[^\s/@"'<>]*)?@/gi, `$1${REDACTED}@`],
    [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`],
    [/([?&#](?:access_token|refresh_token|id_token|token|key|api_key|apikey|secret|password|sig|signature|code|auth|client_secret)=)[^&#\s"'<>]+/gi, `$1${REDACTED}`],
    [/(--?(?:token|api-key|apikey|password|secret|auth-token|access-token)(?:=|\s+))[^\s"']+/gi, `$1${REDACTED}`],
    [new RegExp(`(["']?)\\b(${SENSITIVE_NAME}s?)\\1(\\s*[:=]\\s*)(["']?)(?!${escapeRegExp(REDACTED)})[^"'\\s,;&}\\]]+`, "gi"), `$1$2$1$3$4${REDACTED}`],
  ];
  const EMAIL = /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
  const OTHER_HOMES = [
    [/(^|[^A-Za-z0-9_~.-])(\/(?:Users|home))\/(?!<user>)[^/\\\s"'`<>:;,)]+/g, "$1$2/<user>"],
    [/\b([A-Za-z]:)(\\\\|\\|\/)(Users|Documents and Settings)\2(?!<user>)[^\\/\s"'`<>:;,)]+/gi, "$1$2$3$2<user>"],
  ];
  const OPAQUE = /\b(?=[A-Za-z0-9_]*[0-9])(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{32,}\b/g;
  const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  function homeSpellings(home) {
    const trimmed = home.replace(/[\\/]+$/, "");
    if (trimmed.length < 2) return [];
    const forward = trimmed.replace(/\\/g, "/");
    const back = trimmed.replace(/\//g, "\\");
    return [...new Set([trimmed, forward, back, back.replace(/\\/g, "\\\\"), encodeURI(forward), encodeURIComponent(forward)])]
      .filter((v) => v.length >= 2)
      .sort((a, b) => b.length - a.length);
  }
  function refCreds(text) {
    let out = String(text);
    for (const s of TOKEN_SHAPES) out = out.replace(s, REDACTED);
    for (const [re, rep] of RULES) out = out.replace(re, rep);
    return out;
  }
  function refText(text, ctx) {
    let out = refCreds(text);
    out = out.replace(EMAIL, REDACTED_EMAIL);
    const spellings = new Set();
    for (const h of ctx.homeDirs) for (const s of homeSpellings(h)) spellings.add(s);
    for (const s of [...spellings].sort((a, b) => b.length - a.length)) {
      out = out.replace(new RegExp(`${escapeRegExp(s)}(?![A-Za-z0-9_-])`, "gi"), "~");
    }
    for (const [re, rep] of OTHER_HOMES) out = out.replace(re, rep);
    out = out.replace(OPAQUE, (m) => (COMMIT_HASH.test(m) ? m : REDACTED));
    return out;
  }
  return { refCreds, refText };
}

function buildFuzzFragments() {
  return [
    "plain log line 2026-12-01T12:00:00Z worker compiled module.ts in 14ms",
    "Authorization: Bearer FAKE_BEARER_TOKEN_1234567890",
    "Basic FAKE_BASIC_AUTH_VALUE_12345",
    "https://alice:FAKE_PASS_123@example.com/repo.git",
    "https://example.com/cb?code=FAKE_CODE_987654&sig=FAKE_SIG_12345",
    "--api-key=FAKE_API_KEY_99999 --token FAKE_CLI_TOK_888",
    '{"access_token":"FAKE_JSON_TOK_123","password":"FAKE_PWD_456","safe":true}',
    "sk-ant-FAKE_ANTHROPIC_1234567890",
    "sk-proj-FAKE_OPENAI_1234567890abcdef",
    "ghp_FAKE0123456789abcdef0123456789",
    "github_pat_FAKE_0123456789abcdef012345",
    "glpat-FAKE_GITLAB_1234567890abcd",
    "xoxb-FAKE-1234567890-abcdef",
    "xai-FAKE_XAI_KEY_0123456789abcdef",
    "AKIAFAKE0123456789AB",
    "AIzaFAKE0123456789abcdef0123456789ABCD",
    "npm_FAKE0123456789abcdef0123456789abcdef",
    "eyJFAKEheader.eyJFAKEpayload.FAKEsig123",
    "-----BEGIN RSA PRIVATE KEY-----\nFAKE_KEY_BODY\n-----END RSA PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----\nFAKE_TRUNCATED_KEY",
    "contact user@example.org or git@github.com:org/repo.git",
    "/home/alice/project/src/index.ts",
    "/Users/bob/Documents/app/main.ts",
    "C:\\Users\\carol\\AppData\\Local\\app",
    "C:\\Documents and Settings\\dan\\file.txt",
    "commit 0123456789abcdef0123456789abcdef01234567",
    "opaque AbCdEf0123456789GhIjKl0123456789MnOp",
    "CREDENTIAL=FAKE_UPPER_123 SIGNATURE=FAKE_SIG_789 COOKIE=FAKE_CK_456",
    "SESSION_ID: FAKE_SESS_999 PWD=FAKE_PWD_111",
    "",
  ];
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-redact-"));
  try {
    const out = path.join(tmp, "redact.cjs");
    await esbuild.build({ entryPoints: [REDACT_TS], outfile: out, bundle: true, platform: "node", format: "cjs", logLevel: "silent" });
    const mod = require(out);
    const { refCreds, refText } = makeReference(mod);
    const ctx = { homeDirs: ["/home/alice", "C:\\Users\\carol"] };
    const frags = buildFuzzFragments();
    const rng = mulberry32(0xc0da2a01);

    // 1. 50,000-input parity fuzz test across single, combined, and case-varied fragments.
    for (let i = 0; i < 50_000; i += 1) {
      const count = 1 + Math.floor(rng() * 3);
      let s = "";
      for (let k = 0; k < count; k += 1) {
        if (k > 0) s += rng() < 0.5 ? " " : "\n";
        let f = frags[Math.floor(rng() * frags.length)];
        if (rng() < 0.15) f = f.toUpperCase();
        else if (rng() < 0.15) f = f.toLowerCase();
        s += f;
      }
      assert.equal(mod.redactCredentials(s), refCreds(s), `redactCredentials mismatch at i=${i}`);
      assert.equal(mod.redactText(s, ctx), refText(s, ctx), `redactText mismatch at i=${i}`);
    }

    // 2. Throughput guard on 25,000 realistic log lines (98% clean, 2% with secrets).
    const lines = [];
    for (let i = 0; i < 25_000; i += 1) {
      lines.push(
        i % 50 === 0
          ? `Authorization: Bearer FAKE_TOKEN_ABCDEF1234567890_${i} for /home/alice/project/file-${i}.ts`
          : `2026-12-01T12:00:00Z [worker-${i % 8}] compiled src/renderer/components/Item${i % 40}.tsx in 14ms`,
      );
    }
    // Warm up JIT.
    for (let i = 0; i < 1000; i += 1) { mod.redactCredentials(lines[i]); refCreds(lines[i]); }

    const tRef0 = performance.now();
    let refSum = 0;
    for (const line of lines) refSum += refCreds(line).length;
    const refMs = performance.now() - tRef0;

    const tFast0 = performance.now();
    let fastSum = 0;
    for (const line of lines) fastSum += mod.redactCredentials(line).length;
    const fastMs = performance.now() - tFast0;

    assert.equal(fastSum, refSum, "total redacted output length must match reference");
    assert.ok(fastMs * 2 < refMs, `expected >= 2x speedup from prefilter (got fast=${fastMs.toFixed(2)}ms vs ref=${refMs.toFixed(2)}ms)`);
    console.log(`test-diagnostics-redact-prefilter: ok (50,000 fuzz parity pass; 25k lines ${refMs.toFixed(2)}ms -> ${fastMs.toFixed(2)}ms, ${(refMs / fastMs).toFixed(2)}x faster)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
