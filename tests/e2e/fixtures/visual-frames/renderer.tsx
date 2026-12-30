import { createRoot } from "react-dom/client";
import { useState } from "react";
import type { ChatVisual } from "../../../../src/shared/chat-visuals";
import HtmlVisual from "../../../../src/renderer/src/components/chat-visuals/frames/HtmlVisual";
import McpAppVisual from "../../../../src/renderer/src/components/chat-visuals/frames/McpAppVisual";

declare global {
  interface Window {
    show(visuals: ChatVisual[], spacer?: number): void;
    /** The first visual's page so far, or undefined once it is finished. */
    draw(draft: string | undefined): void;
    replies: string[];
    drafts: string[];
    laneWidth: number;
    /** False: beside a terminal, where there is no message box. */
    composer: boolean;
  }
}
window.replies = [];
window.drafts = [];
window.laneWidth = 728;
window.composer = true;

function Chat() {
  const [{ visuals, spacer }, set] = useState<{ visuals: ChatVisual[]; spacer: number }>({ visuals: [], spacer: 0 });
  const [draft, setDraft] = useState<string>();
  window.draw = setDraft;
  window.show = (next, space = 0) => set({ visuals: next, spacer: space });
  return <main style={{ width: window.laneWidth, margin: "0 auto", padding: "24px 0" }}>
    <p>Here is the page you asked for.</p>
    <div style={{ height: spacer }} />
    {visuals.map((visual) => visual.kind === "mcp-app"
      ? <McpAppVisual key={visual.id} visual={visual} chatId="chat" onReply={(text) => { window.replies.push(text); }} />
      : <HtmlVisual key={visual.id} visual={visual} chatId="chat" draft={draft}
        onReply={(text) => { window.replies.push(text); }} onDraft={window.composer ? (text) => { window.drafts.push(text); } : undefined} />)}
    <p>Anything you want changed?</p>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Chat />);
