// Uploads the packed extension to the Chrome Web Store and submits it for
// review, from .github/workflows/chrome-extension.yml (see ../STORE.md):
//
//   node extensions/chrome/build/publish.mjs            upload and submit
//   node extensions/chrome/build/publish.mjs --status   only say where it stands
//
// CWS_PUBLISHER is the publisher ID of the store's dashboard, and CWS_TOKEN a
// short-lived token of the robot login the workflow signs in as.

import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { pack } from "./pack.mjs";

const ITEM = "naefnckhpahogojgfpgbhaomphahamfh";
const API = "https://chromewebstore.googleapis.com";
const POLLS = 60;
const POLL_MS = 5_000;

export function store({ publisher, token, fetch = globalThis.fetch, pause = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  if (!/^[\w-]+$/.test(publisher ?? "") || !token) throw new Error("CWS_PUBLISHER and CWS_TOKEN are needed.");
  const item = `v2/publishers/${publisher}/items/${ITEM}`;
  const call = async (path, options = {}) => {
    const answer = await fetch(`${API}/${path}`, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } });
    const body = await answer.json().catch(() => ({}));
    if (!answer.ok) throw new Error(`The store answered ${answer.status}: ${body.error?.message ?? "no reason given"}`);
    return body;
  };
  const revision = (status) => status && { state: status.state, version: status.distributionChannels?.[0]?.crxVersion };
  const status = async () => {
    const now = await call(`${item}:fetchStatus`);
    return { published: revision(now.publishedItemRevisionStatus), submitted: revision(now.submittedItemRevisionStatus), upload: now.lastAsyncUploadState, warned: now.warned, takenDown: now.takenDown };
  };
  return {
    status,
    async publish(zip) {
      let { uploadState } = await call(`upload/${item}:upload`, { method: "POST", body: zip, headers: { "content-type": "application/zip" } });
      // The reference names the waiting state two ways.
      for (let polls = 0; /IN_PROGRESS$/.test(uploadState) && polls < POLLS; polls += 1) {
        await pause(POLL_MS);
        uploadState = (await status()).upload;
      }
      if (uploadState !== "SUCCEEDED") throw new Error(`The store did not take the package (${uploadState}). Nothing was submitted.`);
      const { state, warningInfo } = await call(`${item}:publish`, { method: "POST" });
      // The store can answer 200 and still not have it in review.
      if (!/^(PENDING_REVIEW|PUBLISHED|PUBLISHED_TO_TESTERS)$/.test(state)) throw new Error(`The store took the package but did not submit it (${state}).`);
      return { state, warnings: (warningInfo?.warnings ?? []).map(({ description, reason }) => description ?? reason) };
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const web = store({ publisher: process.env.CWS_PUBLISHER, token: process.env.CWS_TOKEN });
    console.log("In the store:", JSON.stringify(await web.status()));
    if (!process.argv.includes("--status")) {
      const { file, version } = pack(tmpdir());
      const { state, warnings } = await web.publish(readFileSync(file));
      for (const warning of warnings) console.log(`::warning::${warning}`);
      console.log(`Submitted ${version}: ${state}`);
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
