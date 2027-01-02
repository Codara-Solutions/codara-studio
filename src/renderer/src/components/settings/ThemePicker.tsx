import type { ThemePref } from "@shared/types";
import { APP_THEME_IDS } from "@shared/types";

// Swatches are bg, panel, accent, ink: enough to draw a tiny window preview
// without loading the theme itself.
const APP_THEME_META: Readonly<
  Record<
    ThemePref,
    {
      label: string;
      mode: "dark" | "light";
      swatches: readonly [string, string, string, string];
    }
  >
> = {
  graphite: {
    label: "Graphite",
    mode: "dark",
    swatches: ["#181818", "#131313", "#818cf0", "#f0f0f0"],
  },
  "graphite-light": {
    label: "Graphite Light",
    mode: "light",
    swatches: ["#ffffff", "#f4f4f6", "#4f5bd5", "#111214"],
  },
};

const GROUPS = (["dark", "light"] as const).map((mode) => ({
  mode,
  label: mode === "dark" ? "Dark" : "Light",
  themes: APP_THEME_IDS.filter((id) => APP_THEME_META[id].mode === mode),
}));

export default function ThemePicker({
  value,
  onChange,
}: {
  value: ThemePref;
  onChange: (next: ThemePref) => void;
}) {
  return (
    <div className="st-themes">
      {GROUPS.map((group) => (
        <div key={group.mode} className="st-themes__group" role="group" aria-label={`${group.label} themes`}>
          <span className="st-themes__label">{group.label}</span>
          <div className="st-themes__grid">
            {group.themes.map((id) => {
              const meta = APP_THEME_META[id];
              const active = value === id;
              const [bg, panel, accent, ink] = meta.swatches;
              return (
                <button
                  key={id}
                  type="button"
                  aria-label={`Use ${meta.label} theme`}
                  aria-pressed={active}
                  className={`st-theme${active ? " is-active" : ""}`}
                  onClick={() => onChange(id)}
                >
                  <span
                    aria-hidden
                    className="st-theme__preview"
                    style={{ background: bg, borderColor: panel }}
                  >
                    <span className="st-theme__side" style={{ background: panel }} />
                    <span className="st-theme__lines">
                      <span style={{ background: ink, opacity: 0.85, width: "78%" }} />
                      <span style={{ background: ink, opacity: 0.4, width: "52%" }} />
                      <span style={{ background: accent, width: "34%" }} />
                    </span>
                  </span>
                  <span className="st-theme__name">
                    {active ? (
                      <svg
                        aria-hidden
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M5 12.5l4.5 4.5L19 7" />
                      </svg>
                    ) : null}
                    {meta.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
