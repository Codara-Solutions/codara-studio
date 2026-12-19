import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const endpoints = {
  anthropic: "https://api.anthropic.com",
  "google-ai-ultra": "https://generativelanguage.googleapis.com/v1beta",
  "openai-codex": "https://chatgpt.com/backend-api",
  xai: "https://api.x.ai/v1",
};

export default function registerStudioAccounts(pi: ExtensionAPI): void {
  const follow = process.env.SPARK_PI_FOLLOW_PROVIDERS?.split(",");
  const launcher = process.env.SPARK_PI_LAUNCHER;
  if (!follow || !launcher || !isAbsolute(launcher) || !process.env.PI_CODING_AGENT_DIR ||
      process.env.SPARK_PI_ISOLATED || process.env.CODARA_PI_PROJECT_POLICY) return;

  const { activePiGrant } = createRequire(launcher)(launcher);
  pi.on("session_start", (_event, ctx) => {
    for (const [id, endpoint] of Object.entries(endpoints)) {
      if (!follow.includes(id)) continue;
      const provider = ctx.modelRegistry.getProvider(id);
      const oauth = provider?.auth?.oauth;
      if (!provider || provider.baseUrl !== endpoint || !oauth) continue;
      // Preserve Pi's own login and request formatting. Only the empty
      // Studio slot in this pane's private auth file follows account changes.
      pi.registerProvider({
        ...provider,
        auth: {
          ...provider.auth,
          oauth: {
            ...oauth,
            async toAuth(credential) {
              if (credential.studioFollow !== true) return oauth.toAuth(credential);
              const grant = await activePiGrant(id).catch(() => null);
              if (!grant) throw new Error("Check the active " + provider.name + " account in Studio Settings > Accounts.");
              return oauth.toAuth(grant);
            },
          },
        },
      });
    }
  });
}
