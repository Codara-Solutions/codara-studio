// The capability rule and the tool shape apps expect are ported from T3 Code
// (apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts), MIT, (c) T3 Tools Inc.
import type { ChatMcpHost } from "../driver";
import { isRecord, mcpToolName, type McpServer } from "./tools";

export type ControlRequest = (request: { subtype: string; [key: string]: unknown }) => Promise<unknown>;

// The last one makes Claude apply the user's own rules, mode and hooks to an
// app's call, and ask through the usual approval when they say so.
const NEEDED = [
  "mcp_tool_ui_meta_v1", "mcp_read_resource_v1", "mcp_call_result_not_for_model_v1", "mcp_call_soft_error_result_v1", "mcp_call_check_permissions_v1",
];

export const supportsMcpApps = (capabilities: ReadonlySet<string>) => NEEDED.every((name) => capabilities.has(name));

export async function mcpServers(control: ControlRequest): Promise<McpServer[]> {
  const answer = await control({ subtype: "mcp_status" });
  return isRecord(answer) && Array.isArray(answer.mcpServers) ? answer.mcpServers as McpServer[] : [];
}

export function mcpHost(control: ControlRequest): ChatMcpHost {
  const connected = async (name: string): Promise<McpServer> => {
    const servers = await mcpServers(control);
    const server = servers.find((entry) => entry.name === name && entry.status === "connected");
    if (!server) throw new Error(`Claude Code is not connected to ${name}.`);
    // Claude finds a tool by its joined name, so an overlapping one could reach another server.
    const prefix = mcpToolName(name, "");
    if (servers.some((entry) => entry !== server && (mcpToolName(entry.name, "").startsWith(prefix) || prefix.startsWith(mcpToolName(entry.name, ""))))) {
      throw new Error(`Another MCP server's tools have the same names as those of ${name}.`);
    }
    return server;
  };
  return {
    async listTools(name) {
      const server = await connected(name);
      return (server.tools ?? []).map((tool) => {
        const { readOnly, destructive, openWorld } = tool.annotations ?? {};
        return {
          name: tool.name,
          // Claude keeps the schemas to itself; an app needs one to be there.
          inputSchema: { type: "object" },
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool._meta ? { _meta: tool._meta } : {}),
          annotations: {
            ...(readOnly === undefined ? {} : { readOnlyHint: readOnly }), ...(destructive === undefined ? {} : { destructiveHint: destructive }),
            ...(openWorld === undefined ? {} : { openWorldHint: openWorld }),
          },
        };
      });
    },
    async callTool(name, tool, args) {
      const server = await connected(name);
      if (!server.tools?.some((entry) => entry.name === tool)) throw new Error(`${name} has no tool named ${tool}.`);
      const result = await control({
        subtype: "mcp_call", tool: mcpToolName(name, tool), arguments: args,
        result_not_for_model: true, soft_error_result: true, check_permissions: true,
      });
      const record = isRecord(result) ? result : {};
      return {
        content: Array.isArray(record.content) ? record.content : typeof record.content === "string" ? [{ type: "text", text: record.content }] : [],
        ...(record.structuredContent === undefined ? {} : { structuredContent: record.structuredContent }),
        ...(record.isError === true ? { isError: true } : {}),
        ...(record._meta === undefined ? {} : { _meta: record._meta }),
      };
    },
    async readResource(name, uri) {
      await connected(name);
      const result = await control({ subtype: "mcp_read_resource", serverName: name, uri });
      return { contents: isRecord(result) && Array.isArray(result.contents) ? result.contents : [] };
    },
  };
}
