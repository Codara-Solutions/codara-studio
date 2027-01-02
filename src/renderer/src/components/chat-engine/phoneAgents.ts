import type { ChatEngineRuntime } from "@shared/chat-engine";
import type { PhoneChatAgent } from "@shared/phone-chats";
import { defaultRow, loadDelegateModels, loadStartupDefaults, pickerModels } from "../Terminal/loadDelegateModels";
import { agentPreview, chosenAgent, starredModels } from "./agentMemory";

/** What Home's own pickers offer for each agent, for a phone that starts a chat. */
export function phoneAgents(runtimes: readonly ChatEngineRuntime[]): Promise<PhoneChatAgent[]> {
  const chosen = chosenAgent().settings;
  return Promise.all(runtimes.map(async (runtime) => {
    const defaults = chosen[runtime] ?? {};
    const own = await loadStartupDefaults(runtime);
    let preview = agentPreview(runtime, "", defaults, [], own.permissionMode);
    if (!preview.models.length) {
      // An agent whose models cannot be listed still starts with its own.
      const listed = await loadDelegateModels(runtime).catch(() => []);
      preview = agentPreview(runtime, "", defaults, pickerModels(listed, defaultRow(listed, own.model)?.id ?? own.model, own.effort), own.permissionMode);
    }
    return {
      runtime, models: preview.models, favourites: starredModels(runtime),
      permissionModes: preview.capabilities.permissionModes, defaults,
      ...(preview.commands ? { commands: preview.commands } : {}),
    };
  }));
}
