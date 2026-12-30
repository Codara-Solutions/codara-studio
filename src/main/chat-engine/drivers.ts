import type { ChatEngineRuntime } from "@shared/chat-engine";
import type { ChatDriver } from "./driver";

// Apart from engine-modules.ts because the server without a screen
// (computers/server) loads these too, and has no Electron for the rest.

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
