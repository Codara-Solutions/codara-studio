import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ONBOARDING_STEPS,
  SETUP_TOOLS,
  STUDIO_TOUR,
  isOnboardingServiceUnavailable,
  type OnboardingProgress,
  type OnboardingStep,
  type StudioTourFeature,
} from "@shared/onboarding";
import "./onboarding.css";
import { usePreferences } from "../../preferences/usePreferences";
import { AGENT_REPORT_CONTENTS, AGENT_REPORT_OPTIONS, DEFAULT_AGENT_REPORT_MODE, type AgentReportMode } from "@shared/agent-reports";
import { RadioRows } from "../settings/SettingsPrimitives";
import { CodaraMark } from "../BrandMarks";
import { OnboardingCoach } from "./OnboardingCoach";
import ChromeConnectCard from "../chrome/ChromeConnectCard";
import { useChromeLink } from "../chrome/useChromeLink";
import { AgentInstallList } from "../agent-install/AgentInstall";
import { checkSetupTools, useSetupTools } from "../agent-install/setupToolsStore";

const Accounts = lazy(() =>
  import("../SettingsDialog").then((module) => ({
    default: module.AccountsSettings,
  })),
);
const LABELS = [
  "Welcome",
  "Your tools",
  "Connect an account",
  "Your workspace",
  "Explore Studio",
  "Your first idea",
];

interface Props {
  progress: OnboardingProgress;
  workspaceName?: string;
  onProgress: (value: OnboardingProgress) => void;
  onClose: () => void;
  onCreateWorkspace: () => Promise<void>;
  onExplore: (feature: StudioTourFeature) => void;
}

export default function OnboardingDialog({
  progress,
  workspaceName,
  onProgress,
  onClose,
  onCreateWorkspace,
  onExplore,
}: Props) {
  const { preferences, hydrated } = usePreferences();
  const [savingFeedback, setSavingFeedback] = useState(false);
  const [step, setStep] = useState<OnboardingStep>(progress.step);
  const { snapshot, checking, error: setupError, unavailable } = useSetupTools();
  const installing = snapshot?.install?.state === "running";
  const [saving, setSaving] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountReady, setAccountReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveUnavailable, setSaveUnavailable] = useState(false);
  const serviceUnavailable = unavailable || saveUnavailable;
  const [feature, setFeature] = useState(0);
  const [exploring, setExploring] = useState(false);
  const [visited, setVisited] = useState<StudioTourFeature[]>([]);
  const [pickingWorkspace, setPickingWorkspace] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const saveQueue = useRef(Promise.resolve());
  const index = ONBOARDING_STEPS.indexOf(step);
  const currentFeature = STUDIO_TOUR[feature];
  const busy = saving || savingFeedback || accountBusy || pickingWorkspace;

  async function setAgentReports(mode: AgentReportMode) {
    setSavingFeedback(true);
    setError(null);
    try {
      await window.spark.preferences.set("agentProblemReports", mode);
    } catch {
      setError("Could not save your choice. Try again in Settings > Privacy.");
    } finally {
      setSavingFeedback(false);
    }
  }

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void window.spark.piSubscriptions
        .status()
        .then((status) => {
          if (active)
            setAccountReady(
              status.runtimeInstalled &&
                status.connections.some(
                  (connection) =>
                    connection.connected &&
                    (!connection.expired || connection.canRefresh),
                ),
            );
        })
        .catch(() => {
          if (active) setAccountReady(false);
        });
    };
    refresh();
    const off = window.spark.piSubscriptions.onEvent(refresh);
    return () => {
      active = false;
      off();
    };
  }, []);

  useEffect(() => {
    if (exploring) return;
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, [exploring]);

  async function move(next: OnboardingStep, dismiss = false) {
    if (busy) return;
    if (serviceUnavailable || !window.spark.onboarding) {
      if (dismiss) onClose();
      else setSaveUnavailable(true);
      return;
    }
    setSaving(true);
    setError(null);
    const value: OnboardingProgress = {
      version: 1,
      step: next,
      dismissed: dismiss,
    };
    try {
      // Step writes must keep their order even when navigation is clicked twice.
      const write = saveQueue.current
        .then(() => window.spark.onboarding.save(value))
        .then(() => {});
      saveQueue.current = write.catch(() => {});
      await write;
      onProgress(value);
      setStep(next);
      setExploring(false);
      if (dismiss) onClose();
    } catch (err) {
      if (isOnboardingServiceUnavailable(err)) setSaveUnavailable(true);
      else setError(`Could not save your progress: ${(err as Error).message}`);
      // Leaving the guide must remain possible when persistence is unavailable.
      if (dismiss) onClose();
    } finally {
      setSaving(false);
    }
  }

  function explore() {
    onExplore(currentFeature.id);
    setVisited((items) =>
      items.includes(currentFeature.id) ? items : [...items, currentFeature.id],
    );
    setExploring(true);
  }

  const nextFeature = () => {
    if (feature < STUDIO_TOUR.length - 1) {
      setFeature(feature + 1);
      setExploring(false);
    } else void move("ready");
  };

  if (exploring)
    return (
      <OnboardingCoach
        label="Studio tour guide"
        eyebrow={`YOUR STUDIO · ${feature + 1} / ${STUDIO_TOUR.length}`}
        title={currentFeature.title}
        actions={
          <>
            <button className="spark-btn" onClick={() => setExploring(false)}>
              Back to guide
            </button>
            <button
              className="spark-btn onboarding-primary"
              disabled={busy}
              onClick={nextFeature}
            >
              Next stop
            </button>
          </>
        }
        footer={error && <p role="alert">{error}</p>}
      >
        <p>{currentFeature.task}</p>
      </OnboardingCoach>
    );

  return (
    <div
      className="onboarding-backdrop"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!busy) void move(step, true);
        }
        if (event.key !== "Tab") return;
        const elements = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]',
          ) ?? [],
        ).filter((element) => element.getClientRects().length > 0);
        const first = elements[0];
        const last = elements[elements.length - 1];
        if (
          event.shiftKey &&
          (document.activeElement === first ||
            document.activeElement === dialogRef.current)
        ) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="onboarding-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
      >
        <nav className="onboarding-nav" aria-label="Setup steps">
          <div className="onboarding-wordmark">
            <span className="onboarding-mark"><CodaraMark size={22} /></span> Codara Studio
          </div>
          <p className="onboarding-eyebrow">MAKE YOURSELF AT HOME</p>
          {ONBOARDING_STEPS.map((id, position) => (
            <button
              key={id}
              className="onboarding-step"
              aria-current={step === id ? "step" : undefined}
              disabled={busy || serviceUnavailable}
              onClick={() => void move(id)}
            >
              <span>{String(position + 1).padStart(2, "0")}</span>
              {LABELS[position]}
            </button>
          ))}
          <div className="onboarding-nav-note">
            Your tools. Your accounts.
            <br />A place to work together.
          </div>
        </nav>
        <div className="onboarding-main">
          <header className="onboarding-header">
            <span className="onboarding-eyebrow">
              GETTING STARTED · {index + 1} OF {ONBOARDING_STEPS.length}
            </span>
            <button
              className="spark-btn"
              disabled={busy}
              onClick={() => void move(step, true)}
            >
              {serviceUnavailable ? "Close guide" : "Finish later"}
            </button>
          </header>
          <div className="onboarding-body" key={step}>
            {serviceUnavailable && (
              <div className="onboarding-callout" role="alert">
                <strong>Restart Codara Studio to continue setup</strong>
                <p>
                  This window has updated, but the running app does not yet have
                  the setup service. Fully quit and reopen Codara Studio.
                  Reloading this window is not enough.
                </p>
                <p>Your progress has not been saved. You can close this guide.</p>
              </div>
            )}
            <h1 id="onboarding-title">
              {step === "welcome" ? (
                <>
                  Your next idea.
                  <br />
                  <span>A whole studio behind it.</span>
                </>
              ) : step === "tools" ? (
                "Give your studio its tools."
              ) : step === "account" ? (
                "Bring the account you already use."
              ) : step === "workspace" ? (
                "Give your idea a home."
              ) : step === "tour" ? (
                "This is your studio."
              ) : (
                "Start with one small idea."
              )}
            </h1>

            {step === "welcome" && (
              <>
                <p className="onboarding-lead">
                  Bring your agents, code, and ideas into one workspace. We will
                  help you set things up, connect an account, and try the parts
                  of Studio you will use every day.
                </p>
                <div className="onboarding-feedback">
                  <h2>When an agent finds a problem in Studio, should it tell Codara?</h2>
                  <p>{AGENT_REPORT_CONTENTS} You can change this in Settings &gt; Privacy.</p>
                  <RadioRows
                    ariaLabel="When an agent finds a problem in Studio, should it tell Codara?"
                    options={AGENT_REPORT_OPTIONS}
                    value={preferences.agentProblemReports ?? DEFAULT_AGENT_REPORT_MODE}
                    disabled={!hydrated}
                    onChange={(mode) => void setAgentReports(mode)}
                  />
                </div>
                <div className="onboarding-welcome-grid">
                  {[
                    [
                      "01",
                      "Set up together",
                      "Check this computer and install the tools you need.",
                    ],
                    [
                      "02",
                      "Bring your account",
                      "Sign in to your agent in your browser.",
                    ],
                    [
                      "03",
                      "Make it yours",
                      "Open a folder and take a hands-on tour of Studio.",
                    ],
                  ].map(([number, title, detail]) => (
                    <div className="onboarding-card" key={number}>
                      <span className="onboarding-eyebrow">{number}</span>
                      <h3>{title}</h3>
                      <p>{detail}</p>
                    </div>
                  ))}
                </div>
                <p className="onboarding-note">
                  No terminal experience needed to get started. You can skip a
                  step and return from Settings &gt; General.
                </p>
              </>
            )}

            {step === "tools" && (
              <>
                <p className="onboarding-lead">
                  Install the agent you plan to use. One is enough, and you can
                  add the others later in Settings &gt; Accounts.
                </p>
                <AgentInstallList
                  group="agent"
                  next={() => ({ label: "Sign in", run: () => void move("account") })}
                />
                <details className="onboarding-more">
                  <summary>Optional: more agents</summary>
                  <AgentInstallList group="more" />
                </details>
                <h2 className="onboarding-subhead">Project tools</h2>
                <AgentInstallList group="project" />
                <div className="onboarding-actions">
                  <button
                    className="spark-btn"
                    disabled={checking || installing}
                    onClick={() => void checkSetupTools()}
                  >
                    {checking ? "Checking your computer…" : "Recheck tools"}
                  </button>
                </div>
                <OnboardingBrowser />
                <p className="onboarding-note">
                  A missing tool does not prevent you from exploring Studio.
                  Project-specific dependencies come later, when you open a
                  project.
                </p>
              </>
            )}

            {step === "account" && (
              <>
                <p className="onboarding-lead">
                  Choose an account below. Your provider opens a browser so you
                  can sign in. Studio uses that account for its agent in both
                  Chat and Terminal.
                </p>
                <ol className="onboarding-instructions">
                  <li>Choose the provider whose account you want to use.</li>
                  <li>
                    Complete sign-in in your browser. If asked, copy the
                    authorization code back into the field below.
                  </li>
                  <li>
                    Return here and check that your account is connected. You
                    can add another account later.
                  </li>
                </ol>
                <p className="onboarding-note">
                  Access, limits, and any extra usage charges depend on your
                  provider plan. Installing a CLI and signing in are separate
                  steps.
                </p>
                <p className="onboarding-note">
                  Typing <code>claude</code> in your other terminals also uses
                  the Active Claude account. You can turn this off in Settings,
                  Accounts.
                </p>
                <Suspense
                  fallback={<p role="status">Loading secure sign-in…</p>}
                >
                  <Accounts guided onBusyChange={setAccountBusy} />
                </Suspense>
                {accountReady && (
                  <div className="onboarding-callout" role="status">
                    An account is connected. Continue to your workspace when you
                    are ready.
                  </div>
                )}
              </>
            )}

            {step === "workspace" && (
              <>
                <p className="onboarding-lead">
                  A workspace is a folder on your computer, together with its
                  Studio tabs and conversations. Pick an existing project or
                  create an empty folder in the folder picker.
                </p>
                <div className="onboarding-folder">
                  <span className="onboarding-eyebrow">YOUR PROJECT</span>
                  <h2>{workspaceName || "Choose a place to begin"}</h2>
                  <p>
                    {workspaceName
                      ? "This workspace is open. Its files stay in their original folder."
                      : "Your files stay on your computer. Opening a folder does not move them or upload them."}
                  </p>
                  <button
                    className="spark-btn onboarding-primary"
                    disabled={pickingWorkspace}
                    onClick={async () => {
                      setPickingWorkspace(true);
                      setError(null);
                      try {
                        await onCreateWorkspace();
                      } catch (err) {
                        setError((err as Error).message);
                      } finally {
                        setPickingWorkspace(false);
                      }
                    }}
                  >
                    {pickingWorkspace
                      ? "Choosing folder…"
                      : workspaceName
                        ? "Open another folder"
                        : "Choose a project folder"}
                  </button>
                </div>
                <div className="onboarding-welcome-grid">
                  <div className="onboarding-card">
                    <h3>One project, one home</h3>
                    <p>
                      Keep its files, conversations, terminals, and previews
                      together.
                    </p>
                  </div>
                  <div className="onboarding-card">
                    <h3>Switch without losing your place</h3>
                    <p>
                      Use the workspace rail to move between projects. Each
                      keeps its own tabs.
                    </p>
                  </div>
                  <div className="onboarding-card">
                    <h3>Local first</h3>
                    <p>
                      Start with a local folder. You can connect an SSH
                      workspace later.
                    </p>
                  </div>
                </div>
              </>
            )}

            {step === "tour" && (
              <>
                <p className="onboarding-lead">
                  Click a part of the studio to learn what it does, then open it
                  in your workspace. Your guide stays nearby while you try it.
                </p>
                <div
                  className="onboarding-studio"
                  aria-label="Interactive studio map"
                >
                  <div className="onboarding-studio-rail">
                    <span className="onboarding-mark"><CodaraMark size={22} /></span>
                    <small>{workspaceName || "Your project"}</small>
                    <button
                      aria-pressed={currentFeature.id === "files"}
                      onClick={() => setFeature(3)}
                    >
                      Files &amp; Git
                    </button>
                  </div>
                  <div className="onboarding-studio-content">
                    <div className="onboarding-studio-tabs">
                      {STUDIO_TOUR.filter((item) => item.id !== "files").map(
                        (item) => (
                          <button
                            key={item.id}
                            aria-pressed={currentFeature.id === item.id}
                            onClick={() =>
                              setFeature(STUDIO_TOUR.indexOf(item))
                            }
                          >
                            {item.label}
                            {visited.includes(item.id) && (
                              <span
                                className="onboarding-dot"
                                aria-label="Opened"
                              />
                            )}
                          </button>
                        ),
                      )}
                    </div>
                    <div className="onboarding-feature">
                      <span className="onboarding-eyebrow">
                        {String(feature + 1).padStart(2, "0")} / EXPLORE
                      </span>
                      <h2>{currentFeature.title}</h2>
                      <p>{currentFeature.detail}</p>
                      <div className="onboarding-callout">
                        <strong>Try it yourself</strong>
                        <p>{currentFeature.task}</p>
                      </div>
                      <div className="onboarding-actions">
                        <button
                          className="spark-btn onboarding-primary"
                          disabled={!workspaceName}
                          onClick={explore}
                        >
                          Open {currentFeature.label} in Studio
                        </button>
                        <button className="spark-btn" onClick={nextFeature}>
                          Next stop
                        </button>
                      </div>
                      {!workspaceName && (
                        <button
                          className="onboarding-link"
                          onClick={() => void move("workspace")}
                        >
                          Choose a workspace to try this
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <p className="onboarding-note">
                  {visited.length} of {STUDIO_TOUR.length} areas opened. Explore
                  at your own pace.
                </p>
              </>
            )}

            {step === "ready" && (
              <>
                <p className="onboarding-lead">
                  You do not need to learn everything at once. Start with a
                  small task, follow what happens, and review the result.
                </p>
                <div className="onboarding-checklist">
                  {[
                    {
                      title: "Local tools",
                      detail: snapshot
                        ? `${snapshot.tools.filter((tool) => tool.installed).map((tool) => SETUP_TOOLS.find((entry) => entry.id === tool.id)?.label).join(", ") || "Nothing"} installed. Only install what you need.`
                        : "Your tools have not been checked yet.",
                      step: "tools" as const,
                    },
                    {
                      title: "Agent account",
                      detail: accountReady
                        ? "An account is connected."
                        : "Sign in to the agent you want to use.",
                      step: "account" as const,
                    },
                    {
                      title: "Workspace",
                      detail:
                        workspaceName ||
                        "Choose a folder when you are ready to start.",
                      step: "workspace" as const,
                    },
                  ].map((item) => (
                    <button
                      key={item.title}
                      onClick={() => void move(item.step)}
                    >
                      <strong>{item.title}</strong>
                      <span>{item.detail}</span>
                      <span>Review</span>
                    </button>
                  ))}
                </div>
                <div className="onboarding-callout">
                  <h3>Your first brief</h3>
                  <p>
                    “Explain this project and suggest a small first
                    improvement.”
                  </p>
                  <p>
                    Choose New session, pick Chat and an installed agent, then
                    send your brief when you are ready.
                  </p>
                </div>
                <p className="onboarding-note">
                  Find this guide again in Settings &gt; General &gt; Getting
                  started.
                </p>
              </>
            )}
            {(error || setupError) && !serviceUnavailable && (
              <p className="onboarding-error" role="alert">
                {error || setupError}
              </p>
            )}
          </div>
          <footer className="onboarding-footer">
            <button
              className="spark-btn"
              disabled={busy || serviceUnavailable || index === 0}
              onClick={() => void move(ONBOARDING_STEPS[index - 1])}
            >
              Back
            </button>
            <span className="onboarding-note">
              {serviceUnavailable
                ? "Restart the app to enable setup."
                : accountBusy
                ? "Finish or cancel sign-in before continuing."
                : installing
                  ? "The installer will keep running if you continue."
                  : "Your progress is saved as you go."}
            </span>
            <button
              className="spark-btn onboarding-primary"
              disabled={busy || serviceUnavailable}
              onClick={async () => {
                if (step === "ready") {
                  await move("ready", true);
                } else {
                  await move(ONBOARDING_STEPS[index + 1]);
                }
              }}
            >
              {step === "ready"
                ? "Enter my studio"
                : step === "welcome"
                  ? "Let's get started"
                  : step === "account" && !accountReady
                    ? "Connect later"
                    : step === "workspace" && !workspaceName
                      ? "Choose later"
                      : "Continue"}
            </button>
          </footer>
        </div>
      </div>
    </div>
  );
}

/** Optional: the user's own browser, with the same card as Settings > Browser. */
function OnboardingBrowser(): React.ReactElement | null {
  const state = useChromeLink();
  if (!state?.enabled) return null;
  return (
    <section className="onboarding-browser" aria-labelledby="onboarding-browser-title">
      <h3 id="onboarding-browser-title">Optional: your own browser</h3>
      <p className="onboarding-note">
        Let agents use tabs you share from your browser, with your sign-ins. You can also do this
        later in Settings &gt; Browser.
      </p>
      <ChromeConnectCard state={state} />
    </section>
  );
}
