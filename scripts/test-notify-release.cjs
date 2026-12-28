"use strict";
const assert = require("node:assert/strict");
const { notifyRelease } = require("./notify-release.cjs");

(async () => {
  assert.equal(await notifyRelease({}, () => { throw new Error("must not fetch"); }), false);
  const calls = [];
  assert.equal(await notifyRelease({ ACTIONS_ID_TOKEN_REQUEST_URL: "https://identity.test/token?a=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-test" }, async (url, init) => {
    calls.push({ url: String(url), init });
    return calls.length === 1 ? new Response(JSON.stringify({ value: "identity-test" })) : new Response(null, { status: 202 });
  }), true);
  assert.equal(new URL(calls[0].url).searchParams.get("audience"), "https://studio.codarasolutions.com/hooks/releases");
  assert.equal(calls[1].init.headers.authorization, "Bearer identity-test");
  console.log("PASS authenticated release notification");
})().catch((err) => { console.error(err); process.exitCode = 1; });
