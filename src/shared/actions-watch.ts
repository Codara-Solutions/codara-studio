export interface ActionsWatch {
  id: string;
  url: string;
  label: string;
  destination: string;
  status: string;
}

export type ActionsCommand = { type: "list" } | { type: "watch"; input: string } | { type: "cancel"; id: string };
