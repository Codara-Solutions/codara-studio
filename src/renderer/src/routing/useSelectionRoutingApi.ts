import { useCallback, useEffect, useMemo, useRef } from "react";
import type { AgentDeliveryTarget } from "@shared/agent-delivery";
import { isRemotePath } from "@shared/remote";
import type { OpenAgentDraft } from "./useAgentDraft";
import type { RunState, Workspace } from "@shared/types";
import { previewTabOwner } from "../components/Preview/registry";
import { isDockLeaf } from "../tabs/dock";
import type { Tab } from "../tabs/types";
import {
  chatDestinations,
  defaultDestination,
  findPaneLeaf,
  INBOX_DESTINATION,
  paneDestinations,
} from "./agent-destinations";
import type {
  RouteOptions,
  RouteResult,
  RoutingDestination,
  SelectionAttachment,
  SelectionPayload,
  SelectionRoutingApi,
} from "./SelectionRoutingContext";

// The routing API App.tsx provides to browser tabs: the destination menu
// for a send, its default, and the send itself. Kept out of App.tsx so the
// menu rules live with their tests (scripts/test-agent-destinations.cjs).

export interface SelectionRoutingInputs {
  activeWorkspace: Workspace | null;
  runs: RunState[];
  // Terminal tabs on screen for the active run, as the workbench shows them.
  tabs: Tab[];
  // The tab on screen and its focused pane, when it is a terminal grid.
  activeTab: Tab | null;
  activePaneId: string | null;
  // Panes main reports an agent CLI in, for the active workspace.
  detectedAgents: Readonly<Record<string, true>>;
  paneRuntime: { readonly current: ReadonlyMap<string, { altScreenActive?: boolean }> };
  openDraft: OpenAgentDraft;
}

// Native CLIs can read image paths. Only save new images after an agent is chosen.
async function imageAttachmentsForChat(attachments: readonly SelectionAttachment[] | undefined) {
  const out: string[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.sourcePath) {
      out.push(attachment.sourcePath);
      continue;
    }
    if (!attachment.data || !attachment.mimeType?.startsWith("image/")) {
      throw new Error(`Could not attach ${attachment.name} to the draft.`);
    }
    let dataUrl = `data:${attachment.mimeType};base64,${attachment.data}`;
    if (attachment.mimeType !== "image/png") {
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error("Could not read an image to attach."));
        image.src = dataUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d")?.drawImage(image, 0, 0);
      dataUrl = canvas.toDataURL("image/png");
    }
    out.push(await window.spark.drawing.save({ dataUrl }));
  }
  return out;
}

function deliveryTarget(destinationId: string): AgentDeliveryTarget | null {
  if (destinationId === "inbox") return { kind: "inbox", paneId: null };
  if (destinationId.startsWith("pane:")) return { kind: "pane", paneId: destinationId.slice("pane:".length) };
  return null;
}

export function useSelectionRoutingApi(inputs: SelectionRoutingInputs): SelectionRoutingApi {
  const { activeWorkspace, runs, tabs, activeTab, activePaneId, detectedAgents, paneRuntime, openDraft } = inputs;

  // The terminal pane the user was last in, whatever is on screen now: a send
  // from a browser tab defaults to the agent there. A browser cell docked in
  // the grid is not a terminal, so focusing it keeps the previous pane.
  const lastFocusedPaneId = useRef<string | null>(null);
  useEffect(() => {
    if (!activePaneId || activeTab?.kind !== "terminal") return;
    const leaf = findPaneLeaf(activeTab.root, activePaneId);
    if (leaf && !isDockLeaf(leaf)) lastFocusedPaneId.current = activePaneId;
  }, [activeTab, activePaneId]);

  const destinationsFor = useCallback(
    (tabId: string | null): { destinations: RoutingDestination[]; defaultId: string } => {
      const owner = tabId ? previewTabOwner(tabId) : null;
      const altScreen = new Set<string>();
      for (const [paneId, state] of paneRuntime.current) if (state.altScreenActive) altScreen.add(paneId);
      const panes = paneDestinations(tabs, runs, { detected: detectedAgents, altScreen }, lastFocusedPaneId.current);
      const chats = chatDestinations(Boolean(activeWorkspace && !activeWorkspace.remote && !isRemotePath(activeWorkspace.cwd)));
      const destinations: RoutingDestination[] = [...panes, ...chats, INBOX_DESTINATION];
      return { destinations, defaultId: defaultDestination(destinations, owner) };
    },
    [activeWorkspace, detectedAgents, paneRuntime, runs, tabs],
  );

  const route = useCallback(
    async (payload: SelectionPayload, destinationId: string, options: RouteOptions = {}): Promise<RouteResult> => {
      const workspace = activeWorkspace;
      if (!workspace) throw new Error("Open a workspace first.");
      const label = destinationsFor(payload.tabId ?? null).destinations.find((d) => d.id === destinationId)?.label ?? destinationId;
      if (destinationId === "chat-new") {
        const opened = await openDraft(workspace, async () => {
          const paths = await imageAttachmentsForChat(payload.attachments);
          return [payload.text, ...paths.map((path) => `Attached: ${path}`)].join("\n");
        });
        return { outcome: opened ? "draft" : "cancelled", label };
      }
      const target = deliveryTarget(destinationId);
      if (!target) throw new Error(`Unknown destination: ${destinationId}`);
      const result = await window.spark.agentDelivery.deliver({
        workspaceId: workspace.id,
        target,
        text: payload.text,
        attachments: payload.attachments,
        submit: options.submit === true,
        source: payload.source === "inspect" ? "picker" : payload.source === "draw" ? "comment" : payload.source === "git" ? "git" : "tab",
        ...(payload.tabId ? { tabId: payload.tabId } : {}),
        ...(payload.url ? { url: payload.url } : {}),
      });
      return { outcome: result.outcome, label };
    },
    [activeWorkspace, destinationsFor, openDraft],
  );

  const tabSession = useCallback(
    (tabId: string): string | null => {
      const owner = previewTabOwner(tabId);
      if (owner?.paneId) {
        const pane = paneDestinations(tabs, runs, { detected: detectedAgents, altScreen: new Set() }, null)
          .find((d) => d.paneId === owner.paneId);
        return pane ? pane.label : `agent pane ${owner.paneId}`;
      }
      if (owner?.runId) {
        const run = runs.find((candidate) => candidate.id === owner.runId);
        return `Archived run ${owner.runId}${run?.title ? ` (${run.title})` : ""}`;
      }
      return null;
    },
    [detectedAgents, runs, tabs],
  );

  return useMemo(
    () => ({ workspaceId: activeWorkspace?.id ?? null, destinationsFor, route, tabSession }),
    [activeWorkspace?.id, destinationsFor, route, tabSession],
  );
}
