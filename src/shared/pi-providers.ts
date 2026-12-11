/** The native Pi CLI's custom providers. Only public model IDs and labels leave main. */
export interface PiCustomProvider {
  id: string;
  name: string;
  configured: string[];
  discovered?: string[];
  issue?: string;
}

export interface PiProviderList {
  revision: string;
  providers: PiCustomProvider[];
  error?: string;
  backup?: string;
}

export interface PiProviderTarget {
  id: string;
  revision: string;
}

export type PiProviderEdit = PiProviderTarget & (
  | { action: "add"; models: string[] }
  | { action: "remove" }
);
