import { join } from "node:path";
import { nativeHome } from "./delegate-defaults";
import { readCodexCliAccountIdentity } from "./orchestration/native-cli-account-identity";
import { GIT_AGENTS, resolveGitModel, type GitAgent, type GitDraftModel } from "@shared/git-draft-models";
import { validSessionModel } from "@shared/agent-sessions";
import { antigravityAccount, antigravityModels } from "./antigravity-account";
import { nativeCliAccounts } from "./orchestration/native-cli-accounts";
import { inspectWorkerModelCatalog } from "./orchestration/worker-model-catalog";
import { runGitDraftCli } from "./git-draft-cli";

export async function gitDraftModels(refresh = false, selection?: string): Promise<GitDraftModel[]> {
  const agyOnly = selection?.split(":")[0] === "antigravity";
  const [claude, codex, catalog] = await Promise.all([
    agyOnly ? null : nativeCliAccounts.inspect("claude").catch(() => null),
    agyOnly ? null : nativeHome("codex")
      .then(home => readCodexCliAccountIdentity(join(home, "auth.json"))).catch(() => null),
    agyOnly ? null : inspectWorkerModelCatalog(refresh).catch(() => null),
  ]);
  const models: GitDraftModel[] = [];
  function add(runtime: GitAgent, rows: { id: string; label: string }[]) {
    models.push({ runtime, label: GIT_AGENTS[runtime] + " default" });
    for (const { id, label } of rows) {
      if (validSessionModel(runtime, id)) models.push({ runtime, id, label });
    }
  }
  for (const runtime of ["claude", "codex"] as const) {
    // A Codex API key can be connected but has no ChatGPT identity.
    if (runtime === "codex" ? !codex?.fingerprint : !claude?.runtimes[0]?.profiles.some(p => p.isDefault && p.connected)) continue;
    const provider = runtime === "claude" ? "anthropic" : "openai-codex";
    add(runtime, (catalog?.models ?? []).filter(row => row.provider === provider &&
      (row.sources.includes("provider") || row.sources.includes("cli")) &&
      // The catalog's sign-in flag refers to the worker login. The CLI
      // subscription above is independent and can use the last known list.
      (!row.unavailable || row.unavailable === "Not signed in")));
  }
  // Don't start Antigravity just to generate a Claude or Codex draft.
  if (!selection || agyOnly || (selection === "auto" && !models.length)) {
    const agy = await antigravityAccount().catch(() => null);
    if (agy?.state === "signed-in") add("antigravity", await antigravityModels().catch(() => []));
  }
  return models;
}

export async function runGitDraft(input: { modelSelection: string; systemPrompt: string; prompt: string }) {
  const route = resolveGitModel(input.modelSelection, await gitDraftModels(false, input.modelSelection));
  if (!route) return null;
  const text = await runGitDraftCli({
    runtime: route.runtime,
    model: route.id,
    systemPrompt: input.systemPrompt,
    prompt: input.prompt,
  });
  return { text };
}
