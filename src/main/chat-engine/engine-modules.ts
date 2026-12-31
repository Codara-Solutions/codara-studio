// The parts the engine loads on first use, so a Studio without Chat never does.

export { loadChatDriver } from "./drivers";

export async function loadVisualModules() {
  const [apps, store] = await Promise.all([import("../chat-visuals/mcp-app"), import("../chat-visuals/store")]);
  return { apps, store };
}
