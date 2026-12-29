import type { ChatEngineRuntime } from "@shared/chat-engine";
import type { ChatDriver } from "./driver";

// The parts the engine loads on first use, so a Studio without Chat never does.

export async function loadChatDriver(runtime: ChatEngineRuntime): Promise<ChatDriver> {
  switch (runtime) {
    case "codex": return (await import("./codex")).codexDriver;
    case "claude": return (await import("./claude")).claudeDriver;
    case "grok": return (await import("./grok")).grokDriver;
    case "antigravity": return (await import("./antigravity")).antigravityDriver;
    case "pi": return (await import("./pi")).piDriver;
    case "omp": return (await import("./omp")).ompDriver;
  }
}

export async function loadVisualModules() {
  const [apps, store] = await Promise.all([import("../chat-visuals/mcp-app"), import("../chat-visuals/store")]);
  return { apps, store };
}
