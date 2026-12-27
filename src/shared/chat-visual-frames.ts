import type { McpAppCallToolResult, McpAppCsp } from "./mcp-app";

/** One opened visual. The token closes it. */
export type ChatVisualFrame = { token: string; url: string } & (
  | { kind: "html" }
  | {
      kind: "mcp-app";
      /** Tells the app's own document from one it was replaced with. */
      proof: string;
      hostVersion: string;
      csp?: McpAppCsp;
      prefersBorder?: boolean;
      arguments?: unknown;
      result?: McpAppCallToolResult;
    }
);

export type McpAppToolAnswer =
  | { kind: "result"; result: McpAppCallToolResult }
  /** The tool may change something: nothing ran, and the user has to agree first. */
  | { kind: "ask"; title: string };
