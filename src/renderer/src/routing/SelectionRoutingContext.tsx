import React, { createContext, useContext } from "react";

// Where something the user sends (a review, a git problem to fix, a quick
// command) can land: the agent in any terminal pane, a new Chat draft, or the
// workspace inbox that any agent pulls with codara_preview_inbox. App.tsx builds the list and the
// route; sends to a pane or inbox go through main's delivery service
// (src/main/agent-delivery.ts), so every runtime gets the same text.

export type RoutingDestinationKind = "pane" | "chat-new" | "inbox";

export interface RoutingDestination {
  // "pane:<paneId>", "chat-new" or "inbox".
  id: string;
  kind: RoutingDestinationKind;
  label: string;
  // Muted text after the label ("focused", "open", "any agent pulls it").
  sublabel?: string;
  disabled?: boolean;
  disabledReason?: string;
  group: "agents" | "chat" | "inbox";
  paneId?: string;
}

export interface SelectionPayload {
  // What produced it; the inbox lists it.
  // "git" is a Fix with agent send from Source Control.
  source: "tab" | "git";
  // The full text the agent receives.
  text: string;
}

export interface RouteResult {
  outcome: "pasted" | "chat" | "queued" | "draft" | "cancelled";
  // The destination's label, for a confirmation.
  label: string;
}

export interface SelectionRoutingApi {
  workspaceId: string | null;
  // The menu for a send from this browser tab: every pane, the
  // new draft option, the inbox, and the default pick.
  destinationsFor: (tabId: string | null) => { destinations: RoutingDestination[]; defaultId: string };
  route: (payload: SelectionPayload, destinationId: string) => Promise<RouteResult>;
  // Who drives the tab, in words ("Codex · Terminal 2", "Archived run · Fix nav").
  tabSession: (tabId: string) => string | null;
}

const SelectionRoutingContext = createContext<SelectionRoutingApi | null>(null);

export function SelectionRoutingProvider({
  value,
  children,
}: {
  value: SelectionRoutingApi;
  children: React.ReactNode;
}) {
  return (
    <SelectionRoutingContext.Provider value={value}>
      {children}
    </SelectionRoutingContext.Provider>
  );
}

export function useSelectionRouting(): SelectionRoutingApi {
  const ctx = useContext(SelectionRoutingContext);
  if (!ctx) {
    throw new Error(
      "useSelectionRouting must be used inside <SelectionRoutingProvider>",
    );
  }
  return ctx;
}

/** The routing API when one is mounted; previews rendered outside App (tests, storybooks) have none. */
export function useOptionalSelectionRouting(): SelectionRoutingApi | null {
  return useContext(SelectionRoutingContext);
}
