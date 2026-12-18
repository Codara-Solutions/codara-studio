/** Keep the provider id intact when saving a choice or calling Pi. */
export function piProviderLabel(provider: string): string {
  switch (provider) {
    case "anthropic": return "Claude Code";
    case "openai-codex": return "Codex";
    case "xai": return "Grok";
    case "google-ai-ultra": return "Google AI Ultra";
    case "google-antigravity": return "Antigravity";
    default: return provider;
  }
}

export function piModelLabel(id: string): string {
  const slash = id.indexOf("/");
  if (slash < 1) return id;
  const provider = id.slice(0, slash);
  const label = piProviderLabel(provider);
  return provider === label ? id : label + " · " + id.slice(slash + 1);
}
