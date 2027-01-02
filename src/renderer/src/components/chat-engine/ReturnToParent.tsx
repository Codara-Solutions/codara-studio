import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { Icon } from "./icons";

/** In a subagent's own tab: the way back into the panel beside the chat that started it. */
export default function ReturnToParent({ tabId, paneId }: { tabId: string; paneId: string }) {
  return <button type="button" className="ce-ghost has-text" title="Close this tab and show the chat beside the one that started it"
    onClick={() => getAgentBoardSources().returnToParent?.(tabId, paneId)}><Icon name="chevron" size={12} className="is-back" />Back to parent</button>;
}
