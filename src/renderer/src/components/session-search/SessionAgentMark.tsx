import type { SessionSearchAgent } from "@shared/session-search";
import { RuntimeMark } from "../BrandMarks";

export default function SessionAgentMark({ agent, size = 13 }: { agent: SessionSearchAgent; size?: number }) {
  return (
    <span
      aria-hidden
      className="ss-mark-icon"
      style={{ color: `var(--agent-${agent})` }}
    >
      <RuntimeMark runtime={agent} size={size} />
    </span>
  );
}
