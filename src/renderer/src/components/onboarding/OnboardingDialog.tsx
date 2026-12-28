import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CodaraMark } from "../BrandMarks";
import { StatusGlyph } from "../settings/SettingsPrimitives";
import { checkSetupTools, useSetupTools } from "../agent-install/setupToolsStore";
import "./onboarding.css";

const Accounts = lazy(() =>
  import("../SettingsDialog").then((module) => ({ default: module.AccountsSettings })),
);

/**
 * The first-run guide: an agent and a folder, both on one screen and both
 * optional. It closes by itself once a folder is picked and an agent is ready.
 */
export default function OnboardingDialog({ workspaceName, onChooseFolder, onClose }: {
  workspaceName?: string;
  /** Resolves to whether a folder was picked. */
  onChooseFolder: () => Promise<boolean>;
  onClose: (skipped: boolean) => void;
}) {
  const { checking, unavailable } = useSetupTools();
  const [ready, setReady] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  async function choose() {
    setPicking(true);
    setError(null);
    try {
      if (await onChooseFolder() && ready) onClose(false);
    } catch (reason) {
      setError(`Could not open that folder: ${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      setPicking(false);
    }
  }

  return (
    <div
      className="onboarding-backdrop"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!picking) onClose(true);
        }
        if (event.key !== "Tab") return;
        const elements = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]',
          ) ?? [],
        ).filter((element) => element.getClientRects().length > 0);
        const first = elements[0];
        const last = elements[elements.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && (active === first || active === dialogRef.current)) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
    >
      <div ref={dialogRef} tabIndex={-1} className="onboarding-dialog" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
        <div className="onboarding-body">
          <header>
            <h1 id="onboarding-title"><CodaraMark size={24} /> Welcome to Codara Studio</h1>
            <p>Tell an agent what you want and it works in your folder, on your computer. You use the account you already have.</p>
          </header>

          <section aria-labelledby="onboarding-agent">
            <h2 id="onboarding-agent">
              {ready ? "Your agent" : "Choose an agent"}
              {!unavailable && <button type="button" className="onboarding-link" disabled={checking} onClick={() => void checkSetupTools()}>
                {checking ? "Checking…" : "Check again"}
              </button>}
            </h2>
            {unavailable && <p role="alert" className="onboarding-error">Quit and open Codara Studio again to finish its update.</p>}
            <Suspense fallback={<p role="status">Looking for agents on this computer…</p>}>
              <Accounts guided onReady={setReady} />
            </Suspense>
          </section>

          <section aria-labelledby="onboarding-folder">
            <h2 id="onboarding-folder">Choose a folder</h2>
            <div className="onboarding-folder">
              <span>
                {workspaceName
                  ? <><StatusGlyph tone="ok" /> <b>{workspaceName}</b></>
                  : "The project you want to work on, or an empty folder to start something new. Your files stay where they are."}
              </span>
              <button type="button" className={`spark-btn${ready && !workspaceName ? " is-primary" : ""}`} disabled={picking} onClick={() => void choose()}>
                {workspaceName ? "Choose another" : "Choose a folder"}
              </button>
            </div>
            {error && <p role="alert" className="onboarding-error">{error}</p>}
          </section>
        </div>

        <footer className="onboarding-footer">
          <span>You can open this again in Settings, General.</span>
          <button type="button" className={`spark-btn${workspaceName ? " is-primary" : ""}`} disabled={picking} onClick={() => onClose(!workspaceName)}>
            {!workspaceName ? "Skip for now" : ready ? "Start" : "Continue without an agent"}
          </button>
        </footer>
      </div>
    </div>
  );
}
