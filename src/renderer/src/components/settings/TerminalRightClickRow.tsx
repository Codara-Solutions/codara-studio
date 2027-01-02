import { normalizeTerminalRightClick } from "@shared/terminal-right-click";
import { usePreferences } from "../../preferences/usePreferences";
import { Segmented, SettingRow } from "./SettingsPrimitives";

export default function TerminalRightClickRow() {
  const { preferences, setPreference } = usePreferences();
  const rightClick = normalizeTerminalRightClick(preferences.terminalRightClick);
  return (
    <SettingRow
      title="Right-click in a terminal"
      desc={
        rightClick === "menu"
          ? "Opens a menu with Copy and Paste. Shift+right-click copies the selection or pastes."
          : "Copies the selection, or pastes when nothing is selected. Shift+right-click opens a menu."
      }
      control={
        <Segmented
          ariaLabel="Right-click in a terminal"
          value={rightClick}
          onChange={(next) => void setPreference("terminalRightClick", next)}
          options={[
            { value: "paste", label: "Copy or paste" },
            { value: "menu", label: "Open menu" },
          ]}
        />
      }
    />
  );
}
