export type PiGoogleAction =
  | { kind: "list" }
  | { kind: "login"; label: string }
  | { kind: "reconnect"; id: string }
  | { kind: "remove"; id: string }
  | { kind: "cancel" }
  | { kind: "use"; id: string | null };

export interface PiGoogleState {
  available: boolean;
  profiles: { id: string; label: string }[];
  active?: string;
  signingIn?: boolean;
  error?: string;
}
