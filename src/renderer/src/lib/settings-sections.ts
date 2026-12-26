import type { SettingsTab } from "../components/SettingsDialog";

// Sections a `spark:open-settings` event may deep-link to with
// `detail.section`. Kept out of SettingsDialog so the eager App bundle can
// validate a request without loading the lazily split dialog. A Record, so a
// tab added to SettingsTab fails the typecheck here until it is listed.
const SETTINGS_SECTIONS: Record<SettingsTab, true> = {
  general: true,
  appearance: true,
  privacy: true,
  notifications: true,
  editor: true,
  terminal: true,
  "quick-commands": true,
  git: true,
  browser: true,
  agents: true,
  sessions: true,
  machines: true,
  "remote-access": true,
  "shared-pages": true,
  keybindings: true,
  runs: true,
  about: true,
};

export function isSettingsTab(value: unknown): value is SettingsTab {
  return typeof value === "string" && Object.hasOwn(SETTINGS_SECTIONS, value);
}
