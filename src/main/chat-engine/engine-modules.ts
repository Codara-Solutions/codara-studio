import type { ChatEngineRuntime, ChatItem } from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { ChatDriver, ChatMcpHost } from "./driver";

// The parts the engine loads on first use. Listed with import.meta.glob, not
// import(): a part this build does not carry is then missing from the list and
// can be reported, where a plain import would fail the whole build.

type Loader = () => Promise<Record<string, unknown>>;

const DRIVERS: Record<ChatEngineRuntime, { folder: string; name: string }> = {
  codex: { folder: "codex", name: "codexDriver" },
  claude: { folder: "claude", name: "claudeDriver" },
  grok: { folder: "grok", name: "grokDriver" },
  antigravity: { folder: "antigravity", name: "antigravityDriver" },
  pi: { folder: "pi", name: "piDriver" },
  omp: { folder: "pi", name: "ompDriver" },
};

/** Null when this build has no driver for the agent. */
export async function loadChatDriver(runtime: ChatEngineRuntime): Promise<ChatDriver | null> {
  const modules = import.meta.glob("./{codex,claude,grok,antigravity,pi}/index.ts") as Record<string, Loader>;
  const { folder, name } = DRIVERS[runtime];
  const loaded = await modules[`./${folder}/index.ts`]?.();
  return (loaded?.[name] as ChatDriver | undefined) ?? null;
}

export interface McpAppsModule {
  captureMcpApp(input: {
    chatId: string; paneId: string | null; item: Extract<ChatItem, { type: "tool" }>; host: ChatMcpHost;
  }): Promise<ChatVisual | null>;
  setMcpHostResolver(resolve: (chatId: string) => ChatMcpHost | null): void;
  appContextFor(chatId: string): { key: string; text: string }[] | Promise<{ key: string; text: string }[]>;
}

export interface VisualStoreModule {
  provideShowVisual(show: (paneId: string, visual: ChatVisual) => boolean): void;
  listVisuals(owner: { chatId: string; paneId: string | null; sessionId: string | null }): Promise<ChatVisual[]>;
}

export async function loadVisualModules(): Promise<{ apps: McpAppsModule | null; store: VisualStoreModule | null }> {
  const modules = import.meta.glob("../chat-visuals/{mcp-app,store}.ts") as Record<string, Loader>;
  const load = async (name: string) => await modules[`../chat-visuals/${name}.ts`]?.().catch(() => null) ?? null;
  const [apps, store] = await Promise.all([load("mcp-app"), load("store")]);
  return { apps: apps as McpAppsModule | null, store: store as VisualStoreModule | null };
}
