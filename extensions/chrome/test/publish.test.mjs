import assert from "node:assert/strict";

import { store } from "../build/publish.mjs";

/** A store that answers from a list, and keeps what it was asked. */
function fakeStore(...answers) {
  const asked = [];
  const fetch = async (url, options) => {
    asked.push(`${options.method ?? "GET"} ${new URL(url).pathname.replace(/.*(upload|fetchStatus|publish)$/, "$1")}`);
    assert.equal(options.headers.authorization, "Bearer FAKE_token");
    const { status = 200, ...body } = answers.shift();
    return new Response(JSON.stringify(body), { status });
  };
  return { asked, web: store({ publisher: "pub-1", token: "FAKE_token", fetch, pause: async () => {} }) };
}

export async function run() {
  const slow = fakeStore({ uploadState: "IN_PROGRESS" }, { lastAsyncUploadState: "IN_PROGRESS" }, { lastAsyncUploadState: "SUCCEEDED" }, { state: "PENDING_REVIEW" });
  assert.deepEqual(await slow.web.publish(Buffer.from("zip")), { state: "PENDING_REVIEW", warnings: [] });
  assert.deepEqual(slow.asked, ["POST upload", "GET fetchStatus", "GET fetchStatus", "POST publish"]);

  const refused = fakeStore({ uploadState: "FAILED" });
  await assert.rejects(refused.web.publish(Buffer.from("zip")), /Nothing was submitted/);
  assert.deepEqual(refused.asked, ["POST upload"]);

  for (const answer of [{ state: "REJECTED" }, {}]) {
    await assert.rejects(fakeStore({ uploadState: "SUCCEEDED" }, answer).web.publish(Buffer.from("zip")), /did not submit it/);
  }

  const old = fakeStore({ status: 400, error: { message: "Version is not higher" } });
  await assert.rejects(old.web.publish(Buffer.from("zip")), /400: Version is not higher/);

  assert.throws(() => store({ publisher: "", token: "FAKE_token" }), /CWS_PUBLISHER/);
  return "publish: submits only a package the store took, waits while it reads it, and passes on why it was refused";
}
