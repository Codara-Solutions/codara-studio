import { useEffect, useRef, useState } from "react";
import { familyForRuntime } from "@shared/agent-families";
import type { PiSubscriptionProvider, PiSubscriptionSystemOffer } from "@shared/types";
import { agentBrandColor } from "../lib/agent-brand";
import type { AccountProviderDescriptor } from "../lib/account-provider-descriptors";
import AnchoredMenu from "./chat/composer/AnchoredMenu";
import {
  ActionButton,
  INPUT_STYLE,
  SETTINGS_MENU_Z,
} from "./AccountCardPrimitives";
import AccountCard, {
  accountCardNeedsUser,
  type AccountCardActions,
  type AccountCardView,
} from "./AccountCard";
import { MissingAgentInstall } from "./agent-install/AgentInstall";
import { RuntimeMark, type BrandRuntime } from "./BrandMarks";
import { PiGoogle } from "./settings/PiGoogle";
import { AntigravityAccountGroup, type AntigravityAccountView } from "./settings/SessionAccounts";

/**
 * One provider group: the descriptor that names it, its cards, and the
 * state of the one sign-in flow every provider shares. A card is one account
 * with two halves paired in the main process (see AccountCard).
 */
export interface AccountProviderView {
  descriptor: AccountProviderDescriptor;
  /** The full switching rules, shown under "How switching works". */
  detail: string;
  cards: AccountCardView[];
  /** Muted count beside the provider name, e.g. "2 of 4 ready". */
  footer?: string;
  /** Account actions are unavailable until the Pi runtime is installed. */
  disabled: boolean;
  /** A browser sign-in or account mutation is in flight. */
  busy: boolean;
  /** The terminal-side store could not be read, so its halves cannot show. */
  cliError: boolean;
  /** The name typed into the Add-account picker while this provider is selected. */
  addLabel: string;
  /** A signed-in System login no row uses yet, offered as one line. */
  systemOffer?: PiSubscriptionSystemOffer;
  /**
   * No row is Active, so new sessions use the CLI's own login. Said only
   * when the provider has rows, since the empty state covers the rest.
   */
  systemActive: boolean;
  /** A managed row is Active and no System row exists: offer the way back. */
  canUseSystemLogin: boolean;
}

export interface AccountActions extends AccountCardActions {
  antigravity: AntigravityAccountView;
  onBeginAdd: (provider: PiSubscriptionProvider) => void;
  onAddLabel: (label: string) => void;
  /** Start the one sign-in that writes both halves of a new account. */
  onAdd: (provider: PiSubscriptionProvider) => void;
  onCancelAdd: () => void;
  /** Add the System login as a row (Use in Codara). */
  onAddSystemAccount: (provider: PiSubscriptionProvider) => void;
  onDismissSystemOffer: (provider: PiSubscriptionProvider) => void;
  /** New sessions use the CLI's own login; nothing of it is written. */
  onUseSystemLogin: (provider: PiSubscriptionProvider) => void;
}

function AccountOption({ runtime, name, subtitle, disabled, onClick, anchor }: {
  runtime: BrandRuntime;
  name: string;
  subtitle: React.ReactNode;
  disabled?: boolean;
  onClick: () => void;
  anchor?: string;
}) {
  const brand = agentBrandColor(runtime);
  return (
    <button
      type="button"
      role="option"
      data-setting-anchor={anchor}
      data-runtime={runtime}
      aria-selected="false"
      className="spark-menu-item st-acct-picker__option"
      disabled={disabled}
      onClick={onClick}
    >
      <span
        aria-hidden
        className="st-acct-picker__mark"
        style={{ color: brand }}
      >
        <RuntimeMark runtime={runtime} size={18} />
      </span>
      <span className="st-acct-picker__option-text">
        <span className="st-acct-picker__option-name">{name}</span>
        <span className="st-acct-picker__option-sub">{subtitle}</span>
      </span>
      <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="st-chevron">
        <path d="M9 6l6 6-6 6" />
      </svg>
    </button>
  );
}

export function AccountAddPicker({
  providers,
  actions,
  inline = false,
  current,
}: {
  providers: ReadonlyArray<AccountProviderView>;
  actions: AccountActions;
  inline?: boolean;
  current?: AccountProviderView;
}) {
  const [open, setOpen] = useState(false);
  const [selectedProvider, setSelectedProvider] =
    useState<PiSubscriptionProvider | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<BrandRuntime | null>(null);
  const selectedView = providers.find(
    (view) => view.descriptor.provider === selectedProvider,
  );
  const selectedFamily = selectedView
    ? familyForRuntime(selectedView.descriptor.runtime)
    : null;
  // The local Google login remains available without the Pi runtime.
  const providerDisabled = (view: AccountProviderView) => view.disabled || view.busy;
  const disabled = providers.some((view) => view.busy);

  const close = () => {
    if (selectedProvider) actions.onCancelAdd();
    setOpen(false);
    setSelectedProvider(null);
  };

  const finish = () => {
    setOpen(false);
    setSelectedProvider(null);
  };

  const back = () => {
    returnTo.current = selectedView?.descriptor.runtime ?? null;
    actions.onCancelAdd();
    setSelectedProvider(null);
  };

  useEffect(() => {
    if (!inline || selectedProvider || !returnTo.current) return;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-runtime="${returnTo.current}"]`)?.focus();
    returnTo.current = null;
  }, [inline, selectedProvider]);

  const choose = (view: AccountProviderView) => {
    setSelectedProvider(view.descriptor.provider);
    actions.onBeginAdd(view.descriptor.provider);
  };

  useEffect(() => {
    if (!disabled) return;
    setOpen(false);
    setSelectedProvider(null);
  }, [disabled]);

  const pi = !/Win/i.test(navigator.platform) && <AccountOption
    runtime="pi"
    name="Pi"
    subtitle="Google AI Ultra"
    anchor="Google AI Ultra in Pi"
    onClick={() => {
      finish();
      actions.antigravity.openPi();
    }}
  />;
  const content = (
    <div
      className={inline ? "st-acct-picker is-inline" : "st-acct-picker"}
      onKeyDown={(event) => {
        if (!inline) return;
        if (selectedProvider && event.key === "Escape") {
          event.preventDefault();
          back();
          return;
        }
        const rows = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);
        if (!rows.length) return;
        const i = rows.indexOf(event.target as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
          : event.key === "ArrowDown" ? (i + 1) % rows.length
          : event.key === "ArrowUp" ? (i + rows.length - 1) % rows.length : -1;
        if (next < 0) return;
        event.preventDefault();
        rows[next].focus();
      }}
    >
      <div className="st-acct-picker__head">
        <div className="st-acct-picker__titles">
          <span className="st-acct-picker__title">
            {selectedView ? `Sign in to ${selectedView.descriptor.cliLabel}` : "Add an account"}
          </span>
          <span className="st-acct-picker__sub">
            {selectedView
              ? `Continue in your browser. Studio keeps this sign-in separate from ${selectedView.descriptor.systemHome}.`
              : "Choose the agent you want to use."}
          </span>
        </div>
        {!inline && (
          <button type="button" className="spark-icon-btn st-icon-btn" aria-label="Close account picker" onClick={close}>
            <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
      </div>
      {!selectedView ? (
        <div ref={listRef} role="listbox" aria-label="Agent" className="st-acct-picker__list">
          {providers.map((view) => {
            const { runtime, provider, label, cliLabel } = view.descriptor;
            return (
              <AccountOption
                key={provider}
                anchor={label}
                runtime={runtime}
                name={cliLabel}
                subtitle={runtime === "claude" ? "Claude" : runtime === "codex" ? "ChatGPT" : label}
                disabled={providerDisabled(view)}
                onClick={() => choose(view)}
              />
            );
          })}
          {!inline && pi}
          <AccountOption
            runtime="antigravity"
            name="Antigravity"
            subtitle="Google"
            anchor="Antigravity account"
            disabled={!!actions.antigravity.busy}
            onClick={() => {
              finish();
              actions.antigravity.manage();
            }}
          />
          {inline && pi}
        </div>
      ) : (
        <form
          aria-label={`Name for the new ${selectedFamily?.displayName} account`}
          onSubmit={(event) => {
            event.preventDefault();
            if (providerDisabled(selectedView)) return;
            actions.onAdd(selectedView.descriptor.provider);
            finish();
          }}
          className="st-acct-picker__form"
        >
          {inline && <MissingAgentInstall id={selectedView.descriptor.runtime} />}
          <input
            autoFocus
            data-menu-autofocus=""
            aria-label={`Name for the new ${selectedFamily?.displayName} account`}
            className="spark-input"
            maxLength={80}
            placeholder="Account name (optional)"
            value={selectedView.addLabel}
            onChange={(event) => actions.onAddLabel(event.currentTarget.value)}
            style={INPUT_STYLE}
          />
          <div className="st-acct-picker__buttons">
            <ActionButton onClick={back}>Back</ActionButton>
            <button type="submit" className="spark-btn is-primary" disabled={providerDisabled(selectedView)}>
              Sign in
            </button>
          </div>
        </form>
      )}
    </div>
  );
  if (inline) return content;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="spark-btn st-btn-quiet st-acct-add"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Add an account"
        disabled={disabled || current?.disabled}
        onClick={() => {
          if (open) {
            close();
            return;
          }
          if (current) choose(current);
          setOpen(true);
        }}
      >
        <svg aria-hidden width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <path d="M12 5v14M5 12h14" />
        </svg>
        Add account
      </button>
      {/* Portalled because Settings' scrolling pane clips in-place popovers. */}
      <AnchoredMenu
        anchorRef={triggerRef}
        open={open}
        onClose={close}
        className="spark-menu"
        role="dialog"
        ariaLabel="Add an account"
        placement="below"
        align="end"
        focusSignal={selectedProvider ?? "provider"}
        zIndex={SETTINGS_MENU_Z}
      >
        {content}
      </AnchoredMenu>
    </>
  );
}

function systemOfferText(cliLabel: string, offer: PiSubscriptionSystemOffer): string {
  if (offer.email) return `${cliLabel} on this computer is signed in as ${offer.email}.`;
  if (offer.apiKey) return `${cliLabel} on this computer is signed in with an API key.`;
  return `${cliLabel} on this computer is signed in.`;
}

function AccountProviderGroup({
  view,
  actions,
}: {
  view: AccountProviderView;
  actions: AccountActions;
}) {
  const { descriptor } = view;
  const brand = agentBrandColor(descriptor.brand);

  return (
    <section
      aria-labelledby={`accounts-${descriptor.provider}-title`}
      className="st-provider"
    >
      <div className="st-provider__head">
        <span id={`accounts-${descriptor.provider}-title`} className="st-provider__title">
          {descriptor.cliLabel}
        </span>
        <span className="st-provider__count" title={view.footer}>
          {descriptor.runtime === "claude" ? "Claude" : descriptor.runtime === "codex" ? "ChatGPT" : descriptor.label}
        </span>
      </div>

      {view.systemOffer ? (
        <div className="st-acct-system-line" role="group" aria-label={`${descriptor.cliLabel} login on this computer`}>
          <span className="st-acct-system-line__text">
            {systemOfferText(descriptor.cliLabel, view.systemOffer)}
          </span>
          <span className="st-acct-system-line__actions">
            <ActionButton
              disabled={view.disabled || view.busy}
              onClick={() => actions.onAddSystemAccount(descriptor.provider)}
            >
              Use in Codara
            </ActionButton>
            <ActionButton
              quiet
              disabled={view.busy}
              onClick={() => actions.onDismissSystemOffer(descriptor.provider)}
            >
              Dismiss
            </ActionButton>
          </span>
        </div>
      ) : null}
      {view.systemActive ? (
        <div className="st-acct-system-line" role="status">
          <span className="st-acct-system-line__text">
            No account is Active. New sessions use your own {descriptor.cliLabel} login.
          </span>
        </div>
      ) : null}

      {view.cliError ? (
        <div role="alert" className="st-acct-status st-acct-status--danger">
          The {descriptor.cliLabel} sign-in status could not be loaded. Try again.
        </div>
      ) : null}

      <MissingAgentInstall id={descriptor.runtime} next={view.cards.length || view.disabled || view.busy ? undefined
        : { label: "Sign in", run: () => actions.onAdd(descriptor.provider) }} />

      <div className="st-list st-acct-list">
        {view.cards.map((card, position) => (
          <AccountCard
            key={card.key}
            card={card}
            descriptor={descriptor}
            disabled={view.disabled || view.busy}
            actions={actions}
            position={position}
          />
        ))}
        {view.cards.length === 0 ? (
          <div className="st-acct-empty">
            <span aria-hidden className="st-acct-empty__mark" style={{ color: brand }}>
              <RuntimeMark runtime={descriptor.runtime} size={18} />
            </span>
            <span className="st-acct-empty__text">
              <span className="st-acct-empty__title">No {descriptor.label} account yet.</span>
              <span className="st-acct-empty__body">
                Sign in once and Studio and {descriptor.cliLabel} both use it.
              </span>
            </span>
            {/* view.busy covers any sign-in in flight, for every provider:
                only one browser login may run at a time. */}
            <span className="st-acct__actions">
              <ActionButton
                disabled={view.disabled || view.busy}
                onClick={() => actions.onAdd(descriptor.provider)}
              >
                Sign in to {descriptor.label}
              </ActionButton>
              <span aria-hidden className="st-acct__menu-slot" />
            </span>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export default function AccountCards({
  providers, actions, first, choosing, switching, explanation, anchor,
}: {
  providers: ReadonlyArray<AccountProviderView>;
  actions: AccountActions;
  first: boolean;
  choosing: boolean;
  switching: React.ReactNode;
  explanation: React.ReactNode;
  anchor?: string;
}) {
  const agy = actions.antigravity;
  const supportsPi = !/Win/i.test(navigator.platform);
  const tabs: { runtime: BrandRuntime; name: string; anchor: string; count: number; issue: boolean }[] =
    providers.map(({ descriptor, cards, cliError }) => ({
      runtime: descriptor.runtime, name: descriptor.cliLabel, anchor: descriptor.label, count: cards.length,
      issue: cliError || cards.some((card) => accountCardNeedsUser(card, descriptor)),
    }));
  tabs.push({
    runtime: "antigravity", name: "Antigravity", anchor: "Antigravity account",
    count: Number(agy.account?.state === "signed-in"), issue: agy.account?.state === "unknown" || !!agy.error,
  });
  if (supportsPi) tabs.push({
    runtime: "pi", name: "Pi", anchor: "Google AI Ultra in Pi", count: agy.piCount, issue: agy.piReadFailed,
  });
  const [chosen, setChosen] = useState<BrandRuntime>();
  const linked = tabs.find((tab) => tab.anchor === anchor)?.runtime;
  const selected = linked ?? chosen ?? tabs.find((tab) => tab.count)?.runtime
    // Connected without a profile yet: a Pi sign-in is still running.
    ?? (agy.piConnected ? "pi" : undefined)
    ?? providers.find((view) => view.systemOffer)?.descriptor.runtime
    ?? tabs.find((tab) => tab.issue)?.runtime ?? tabs[0].runtime;
  // Pin the initial tab while a refresh, a switch or a delayed Google read
  // changes the counts. Returning to the first chooser starts a fresh choice.
  useEffect(() => {
    if (choosing) setChosen(undefined);
    else if (!first || linked) setChosen(selected);
  }, [selected, first, linked, choosing]);
  const current = providers.find((view) => view.descriptor.runtime === selected);
  const google = {
    ...agy,
    manage: () => { setChosen("antigravity"); agy.manage(); },
    openPi: () => { setChosen("pi"); agy.openPi(); },
  };
  return (
    <div className={first ? "st-first-google" : "st-providers"}>
      {!first && <div role="tablist" aria-label="Agent accounts" className="st-provider-tabs">
        {tabs.map(({ runtime, name, count, anchor, issue }, index) => (
          <button key={runtime} type="button" role="tab" id={`account-tab-${runtime}`}
            data-setting-anchor={anchor} aria-controls="account-panel"
            aria-selected={runtime === selected} tabIndex={runtime === selected ? 0 : -1}
            title={issue ? `${name}: check account status` : name}
            aria-label={`${name}, ${count} ${count === 1 ? "account" : "accounts"}${issue ? ", check account status" : ""}`}
            onClick={() => setChosen(runtime)}
            onKeyDown={(event) => {
              const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                : event.key === "ArrowRight" ? (index + 1) % tabs.length
                : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : -1;
              if (next < 0) return;
              event.preventDefault();
              setChosen(tabs[next].runtime);
              document.getElementById(`account-tab-${tabs[next].runtime}`)?.focus();
            }}>
            <span aria-hidden style={{ color: agentBrandColor(runtime) }}><RuntimeMark runtime={runtime} size={19} /></span>
            {count > 1 && <small>{count}</small>}
            {issue && <i aria-hidden />}
          </button>
        ))}
      </div>}
      <div id="account-panel" role={first ? undefined : "tabpanel"} aria-labelledby={first ? undefined : `account-tab-${selected}`}>
        {!first && current && <AccountProviderGroup key={current.descriptor.provider} view={current} actions={actions} />}
        {(first || selected === "antigravity") && <AntigravityAccountGroup view={google} first={first} />}
        {supportsPi && <PiGoogle request={agy.piSetup} onConnected={agy.setPiConnected} onCount={agy.setPiCount}
          visible={first || selected === "pi"} onReadFailed={agy.setPiReadFailed} first={first} onClose={agy.closePi} />}
      </div>
      {!first && <div className="st-acct-toolbar">
        {switching}
        {current && <span data-setting-anchor="Add account">
          <AccountAddPicker providers={providers} current={current} actions={{
            ...actions, antigravity: google,
            onAdd: (provider) => {
              setChosen(providers.find((view) => view.descriptor.provider === provider)?.descriptor.runtime);
              actions.onAdd(provider);
            },
          }} />
        </span>}
      </div>}
      {!first && explanation && <>
        {explanation}
        {current?.canUseSystemLogin && <div>
          <ActionButton quiet disabled={current.disabled || current.busy}
            title={`New sessions use the ${current.descriptor.cliLabel} login on this computer. Running sessions keep their account.`}
            onClick={() => actions.onUseSystemLogin(current.descriptor.provider)}>
            Use your {current.descriptor.cliLabel} login
          </ActionButton>
        </div>}
        <p className="st-acct-footnote">
          MCP servers that need a sign-in must be connected once in each Codara account.
        </p>
      </>}
    </div>
  );
}
