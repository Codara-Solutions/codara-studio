// Wires the panes that hold an engine chat to the layout: what the switch core
// (lib/engineChatPanes.ts) reads and writes, and the timer that closes idle
// chats under the same settings as sleeping terminals (useAgentHibernation.ts).

import { useEffect, useRef } from "react";
import { anyAgentHibernation, policyIdleMs } from "@shared/agent-hibernation";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import type { ChatEngineApi } from "@shared/chat-engine";
import type { ChatHandoffApi } from "@shared/chat-handoff";
import { useChatDrafts } from "./useChatDrafts";
import {
  decideResume, mergeSessionStart, relocateResumePointer, type ResumeProbe,
} from "../components/Terminal/resume-policy";
import { forgetTerminalSessionMemory } from "../components/Terminal/useTerminalSession";
import { findLeaf } from "../tabs/paneTree";
import type { Tab, TerminalAgentSession, TerminalLeaf } from "../tabs/types";
import { antigravityConversationsNamedElsewhere } from "../workers/antigravity-panes";
import { antigravitySleepPointer } from "../workers/session-resume";
import { EngineChatPanes, provideEngineChatPanes, type TerminalSessionLookup } from "./engineChatPanes";

const DEFAULT_TICK_MS = 60_000;

interface Layouts {
  workspaceId: string | null;
  tabs: readonly Tab[];
  inactive: ReadonlyArray<{ workspaceId: string; tabs: readonly Tab[] }>;
}

function chatEngineApi(): ChatEngineApi | undefined {
  return (window.spark as typeof window.spark & { chatEngine?: ChatEngineApi }).chatEngine;
}

function chatHandoffApi(): ChatHandoffApi | undefined {
  return (window.spark as typeof window.spark & { chatHandoff?: ChatHandoffApi }).chatHandoff;
}

/** The conversation Chat would resume: healed and probed like a sleep's (requestAgentSleep.ts). */
export async function lookUpTerminalSession(
  paneId: string, saved: TerminalAgentSession | null, runtime: AgentSessionRuntime,
): Promise<TerminalSessionLookup> {
  const start = await window.spark.agentSession.latestStart?.(paneId).catch(() => null);
  const healed = mergeSessionStart(saved, start ?? null) ?? saved;
  let session = healed?.runtime === runtime && healed.sessionId ? healed : null;
  if (runtime === "antigravity") {
    const asleep = await window.spark.agentHibernation?.sleepingSession?.(paneId).catch(() => null);
    const kept = asleep?.runtime === "antigravity" && typeof asleep.sessionId === "string" ? asleep.sessionId : null;
    const open = kept ?? (await window.spark.antigravity?.paneConversation(paneId).catch(() => null)) ?? null;
    const pointer = session && antigravitySleepPointer(session, open, antigravityConversationsNamedElsewhere(paneId));
    if (!pointer || "skip" in pointer) {
      return { ok: false, error: "Codara cannot tell which Antigravity conversation is open here, so it stays in Terminal." };
    }
    session = pointer.session;
  }
  if (!session) return { ok: true, session: null };
  const probe = (await window.spark.agentSession.probe({
    runtime: session.runtime,
    sessionId: session.sessionId,
    cwd: session.cwd,
    transcriptPath: session.transcriptPath ?? undefined,
    capturedAt: session.capturedAt,
    nativeCodexProfileId: session.nativeCodexProfileId,
    nativeClaudeProfileId: session.nativeClaudeProfileId,
    nativeGrokProfileId: session.nativeGrokProfileId,
  }).catch(() => null)) as ResumeProbe | null;
  if (!probe || probe.error) return { ok: false, error: "Codara could not read this session. Try again." };
  const { kind } = decideResume(probe, session.runtime);
  // A missing or empty transcript means nothing was saved yet.
  if (kind !== "resume" && kind !== "repair-resume") return { ok: true, session: null };
  return { ok: true, session: relocateResumePointer(session, probe) as TerminalAgentSession | null ?? session };
}

export function useEngineChatPanes(input: Layouts & {
  updateTerminalLeaf: (paneId: string, next: (leaf: TerminalLeaf) => TerminalLeaf) => void;
}): EngineChatPanes {
  const latest = useRef(input);
  latest.current = input;
  const panes = useRef<EngineChatPanes | null>(null);
  if (!panes.current) {
    const find = (paneId: string): { leaf: TerminalLeaf; workspaceId: string | null } | null => {
      const { workspaceId, tabs, inactive } = latest.current;
      for (const layout of [{ workspaceId, tabs }, ...inactive]) {
        for (const tab of layout.tabs) {
          const leaf = tab.kind === "terminal" ? findLeaf(tab.root, paneId) : null;
          if (leaf) return { leaf, workspaceId: layout.workspaceId };
        }
      }
      return null;
    };
    panes.current = new EngineChatPanes({
      chat: chatEngineApi,
      terminal: chatHandoffApi,
      leaf: (paneId) => find(paneId)?.leaf ?? null,
      workspaceId: (paneId) => find(paneId)?.workspaceId ?? null,
      update: (paneId, next) => latest.current.updateTerminalLeaf(paneId, next),
      lookUpSession: lookUpTerminalSession,
      forgetTerminal: forgetTerminalSessionMemory,
      sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
      now: () => Date.now(),
    });
  }
  const engine = panes.current;
  provideEngineChatPanes(engine);
  useChatDrafts();

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const tick = async (): Promise<void> => {
      const policy = await window.spark.agentHibernation?.policy().catch(() => null);
      if (stopped) return;
      if (policy && anyAgentHibernation(policy)) {
        await engine.sleepIdle((workspaceId) => policyIdleMs(policy, workspaceId)).catch(() => undefined);
      }
      if (!stopped) timer = window.setTimeout(() => void tick(), Math.max(1_000, policy?.tickMs ?? DEFAULT_TICK_MS));
    };
    timer = window.setTimeout(() => void tick(), 15_000);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [engine]);
  return engine;
}
