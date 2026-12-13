import { makeId } from "@shared/ids";
import type { ActionsWatch } from "@shared/actions-watch";
import type { PublishInput } from "./types";
import type { ConditionalGitHubReader } from "../github-conditional";

const RUN_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)(?:\/(?:job|attempts)\/\d+)?\/?(?:[?#]\S*)?$/i;

export function parseActionsRun(input: unknown, localRepo?: string) {
  if (typeof input !== "string" || input.length > 2_048) return null;
  const raw = input.trim();
  const match = RUN_URL.exec(raw);
  const repo = (match?.[1] ?? localRepo ?? "").toLowerCase();
  const id = match?.[2] ?? raw;
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/.test(repo) || /\/\.{1,2}$/.test(repo)) return null;
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  return { repo, id };
}

interface Destination {
  workspaceId: string;
  label: string;
  origin?: PublishInput["origin"];
  queue?: (text: string) => boolean;
}

interface Watch {
  row: ActionsWatch;
  dest: Destination;
  timer?: NodeJS.Timeout;
}

interface Dependencies {
  reader: Pick<ConditionalGitHubReader, "get">;
  changed(): void;
  publish(input: PublishInput): void;
}

// Keep the watch in main across panel and tab changes. An in-flight GitHub
// read can outlive a cancellation or a replacement watch for the same URL.
export function createActionsWatches(deps: Dependencies) {
  const active = new Map<string, Watch>();

  function finish(watch: Watch, outcome: "approval" | "complete" | "failed", title: string) {
    const { row, dest } = watch;
    if (!active.delete(row.id)) return;
    const queued = dest.queue?.(title + " · " + row.url);
    deps.publish({
      kind: outcome === "approval" ? "git.actions-approval" : outcome === "failed" ? "git.actions-failed" : "git.actions-complete",
      sourceKey: row.id,
      title,
      body: row.label + (queued ? " · Queued for the session" : ""),
      target: { type: "workspace", workspaceId: dest.workspaceId, actionsUrl: row.url },
      origin: dest.origin,
      tone: outcome === "failed" ? "danger" : outcome === "approval" ? "warning" : "success",
      soundKind: outcome === "failed" ? "failed" : outcome === "approval" ? "needs-you" : "done",
      url: row.url,
    });
    deps.changed();
  }

  async function poll(watch: Watch, run: { repo: string; id: string }) {
    const { row } = watch;
    const path = "repos/" + run.repo + "/actions/runs/" + run.id;
    let status: string;
    try {
      const { value } = await deps.reader.get(path, { jq: "{id,status,conclusion,repo:.repository.full_name}" });
      if (!active.has(row.id)) return;
      if (value === null) return finish(watch, "failed", "Run unavailable. Check the URL and GitHub access.");
      const data = value as { id: number; status: string; conclusion: string | null; repo: string };
      if (data.id !== Number(run.id) || data.repo.toLowerCase() !== run.repo) throw new Error();
      if (data.conclusion === "action_required" || data.status === "action_required") {
        return finish(watch, "approval", "GitHub Actions needs review");
      }
      if (data.status === "completed" && data.conclusion) {
        if (data.conclusion === "success") return finish(watch, "complete", "GitHub Actions passed");
        if (data.conclusion === "skipped" || data.conclusion === "neutral") {
          return finish(watch, "complete", "GitHub Actions finished (" + data.conclusion + ")");
        }
        return finish(watch, "failed", data.conclusion === "cancelled" ? "GitHub Actions cancelled" : "GitHub Actions failed");
      }
      status = data.status === "in_progress" ? "Running" : "Queued";
      if (data.status === "waiting") {
        // A deployment timer alone asks nothing of the user.
        const { value: pending } = await deps.reader.get(path + "/pending_deployments");
        if (Array.isArray(pending) && pending.some(p => p?.current_user_can_approve || p?.reviewers?.length)) {
          return finish(watch, "approval", "Deployment awaiting approval");
        }
        status = "Waiting";
      }
    } catch {
      status = "Can't reach GitHub. Retrying";
    }
    if (!active.has(row.id)) return;
    watch.timer = setTimeout(() => void poll(watch, run), 60_000).unref();
    if (row.status !== status) {
      row.status = status;
      deps.changed();
    }
  }

  return {
    list: () => [...active.values()].map(({ row }) => ({ ...row })),
    retain(ids: Set<string>) {
      for (const [id, watch] of active) if (!ids.has(watch.dest.workspaceId)) this.cancel(id);
    },
    start(run: { repo: string; id: string }, dest: Destination) {
      const url = "https://github.com/" + run.repo + "/actions/runs/" + run.id;
      for (const w of active.values()) {
        if (w.row.url === url && w.dest.workspaceId === dest.workspaceId &&
            w.dest.origin?.conversationId === dest.origin?.conversationId) return;
      }
      if (active.size >= 16) throw new Error("Cancel an existing watch before starting another.");
      const row = { id: makeId("actions"), url, label: run.repo + " #" + run.id, destination: dest.label, status: "Checking" };
      const watch = { row, dest };
      active.set(row.id, watch);
      deps.changed();
      void poll(watch, run);
    },
    cancel(id: string) {
      const watch = active.get(id);
      if (!watch) return;
      clearTimeout(watch.timer);
      active.delete(id);
      deps.changed();
    },
  };
}
