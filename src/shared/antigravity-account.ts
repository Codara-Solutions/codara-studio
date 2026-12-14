export interface AntigravityModel {
  id: string;
  label: string;
}

export interface AntigravityQuota {
  group: string;
  window: "weekly" | "five-hour";
  remaining: number;
  resetAt?: number;
}

export type AntigravityAccount =
  | { state: "missing" | "unknown" | "signed-out" }
  | { state: "signed-in"; email?: string; quotas: AntigravityQuota[] };
