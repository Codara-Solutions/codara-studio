// codara_watch_pull_request (server.js): the agent asks Studio to wake it when
// its pull request needs something. ../pull-request-agent-watch.ts follows it;
// github-ci-watch.ts provides it at startup, so no bundle of this folder pulls
// the GitHub and terminal layers in.

import { parsePullRequestUrl, type PullRequestAgentWatch } from "../pull-request-agent-watch";
import { PreviewToolParamsError, type PreviewToolTable } from "./types";

let watch: PullRequestAgentWatch | null = null;

export function providePullRequestAgentWatch(next: PullRequestAgentWatch | null): void {
  watch = next;
}

export const pullRequestTools: PreviewToolTable = {
  "pullRequest.watch": {
    scope: "none",
    trustedRunsOnly: true,
    async run(params, _method, host) {
      const pullRequest = parsePullRequestUrl(params.url);
      if (!pullRequest) throw new PreviewToolParamsError("url must be a pull request's link, such as https://github.com/owner/name/pull/12.");
      if (!params.runId) await host.scopeToCaller(params);
      const paneId = typeof params.callerPaneId === "string" ? params.callerPaneId : "";
      if (params.runId || !paneId) return { watching: false, note: "Only an agent in its own Studio chat or terminal can be woken." };
      if (!watch) throw new Error("Studio is still starting. Try again in a moment.");
      if (params.stop === true) return { watching: false, stopped: await watch.unwatch(paneId, pullRequest) };
      const { phase, failed, pending, passed, conflict } = await watch.watch(paneId, pullRequest);
      const now = { phase, checks: { failed, pending, passed }, conflict };
      return phase === "merged" || phase === "closed" ? { watching: false, now } : { watching: true, now };
    },
  },
};
