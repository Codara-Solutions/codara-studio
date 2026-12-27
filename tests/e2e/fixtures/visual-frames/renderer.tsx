import { createRoot } from "react-dom/client";
import { useState } from "react";
import type { ChatVisual } from "../../../../src/shared/chat-visuals";
import HtmlVisual from "../../../../src/renderer/src/components/chat-visuals/frames/HtmlVisual";
import McpAppVisual from "../../../../src/renderer/src/components/chat-visuals/frames/McpAppVisual";

declare global {
  interface Window {
    show(visuals: ChatVisual[], spacer?: number): void;
    replies: string[];
  }
}
window.replies = [];

function Chat() {
  const [{ visuals, spacer }, set] = useState<{ visuals: ChatVisual[]; spacer: number }>({ visuals: [], spacer: 0 });
  window.show = (next, space = 0) => set({ visuals: next, spacer: space });
  return <main style={{ width: 728, margin: "0 auto", padding: "24px 0" }}>
    <p>Here is the page you asked for.</p>
    <div style={{ height: spacer }} />
    {visuals.map((visual) => visual.kind === "mcp-app"
      ? <McpAppVisual key={visual.id} visual={visual} chatId="chat" onReply={(text) => { window.replies.push(text); }} />
      : <HtmlVisual key={visual.id} visual={visual} chatId="chat" />)}
    <p>Anything you want changed?</p>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Chat />);
