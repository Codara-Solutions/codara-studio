import type { PointElement } from "./preview-point";
import { plainTerminalText } from "./terminal-text";

// What codara_preview_inspect returns once main has mapped the page's source
// hints to files, and the text "Copy id, URL and session" puts on the
// clipboard for an agent.

export interface ResolvedSource {
  /** Workspace-relative when inside the workspace. */
  file: string;
  line?: number;
  column?: number;
  via: string;
  component?: string;
  /** The file was found on disk. */
  exists: boolean;
}

export interface SourceCandidateHint {
  file: string;
  line: number;
  reason: string;
}

export interface PointCrop {
  mimeType: string;
  /** Base64; present when the caller asked for the bytes. */
  data?: string;
  path: string | null;
}

export interface InspectedElement extends Omit<PointElement, "sources"> {
  /** The best source location, or null when none resolved to a file. */
  source: ResolvedSource | null;
  sources: ResolvedSource[];
  /** Likely files from a workspace search, when no source resolved. */
  candidates: SourceCandidateHint[];
  crop?: PointCrop;
}

export interface PointInspection {
  /** The tab id agents pass back (tab-3, chrome:12). */
  tabId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  devicePixelRatio: number;
  elements: InspectedElement[];
  missing: Array<{ selector: string; error: string }>;
}

export interface TabReference {
  tabId: string;
  url: string;
  title?: string;
  /** Who drives the tab: an agent pane, a Cora run, or the user. */
  session?: string | null;
  workspace?: string | null;
}

export function formatTabReference(tab: TabReference): string {
  const lines = [`tabId: ${tab.tabId}`, `url: ${tab.url || "(blank)"}`];
  if (tab.title) lines.push(`title: ${tab.title}`);
  if (tab.session) lines.push(`session: ${tab.session}`);
  if (tab.workspace) lines.push(`workspace: ${tab.workspace}`);
  lines.push(`Pass "tabId": "${tab.tabId}" to any codara_preview tool, or --tabId ${tab.tabId} to \`cora tool\`.`);
  return plainTerminalText(lines.join("\n"));
}
