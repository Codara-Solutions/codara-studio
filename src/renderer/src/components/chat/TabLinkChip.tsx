import { openTabLink } from "../../tabs/tabLinkBridge";
import { useLinkTarget } from "../agent-board/openAgents";
import { AgentMark } from "../chat-engine/icons";

/** A codara:// link in chat text: the tab it names, or that the tab is closed. */
export default function TabLinkChip({ href, text }: { href: string; text: string }) {
  const target = useLinkTarget(href);
  const written = text.startsWith("codara:") ? "" : text.replace(/^@/, "");
  const name = target?.name ?? (written || (href.startsWith("codara://group") ? "Tab group" : "Tab"));
  return <a href={href} className={target ? "cora-tab-chip" : "cora-tab-chip is-closed"} rel="noreferrer"
    title={target ? "Go to this tab" : "This tab is closed"} aria-disabled={!target || undefined}
    onAuxClick={event => event.preventDefault()}
    onClick={event => {
      event.preventDefault();
      if (target) openTabLink(href);
    }}>
    {target?.runtime && <AgentMark runtime={target.runtime} size={13} />}<span>{name}</span>{!target && <small>closed</small>}
  </a>;
}
