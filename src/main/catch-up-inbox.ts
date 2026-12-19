import type { CatchUpPane, CatchUpQuestion } from "@shared/catch-up";
import type { InboxPane } from "./session-inbox";

export type CatchUpInboxSender = Pick<InboxPane, "workspaceId" | "paneId" | "runtime" | "conversationId" | "sessionSince">;
type Receipt = CatchUpInboxSender & { recipient: InboxPane["runtime"]; sentAt: number; consumedAt: number };

// A peer may collect while the sender is still writing its end-of-turn report.
const REPORT_GRACE_MS = 2 * 60_000;
const MAX_RECEIPTS = 200;
const agent = "(?:the )?(claude(?: code)?|codex|grok|pi|omp|oh my pi|antigravity)(?: agent)?";
const check = "(?:check|read|pick up) (?:its|their|the) (?:studio |codara )?inbox";
const nudge = new RegExp("^(?:please )?(?:ask|tell|nudge|remind|prompt|ping) " + agent + " to " + check + "[.!?]?$", "i");
const typeInTab = new RegExp("^(?:when you want |to get )" + agent + " to " + check +
  ", (?:type anything|send a message) in (?:its|their) tab(?:, for example[:,]? [\"']check your inbox[.!]?[\"'])?[.!]?" +
  "(?: your message makes it read the (?:hello|note|message|prompt)(?: now)?(?: and the (?:note|message|prompt) later)?\\.)?$", "i");

function inboxNudge(question: CatchUpQuestion): string | undefined {
  // Match the whole ask, including any extra steps omitted from its headline.
  const text = (question.body ?? question.text).replace(/\*\*|__|\x60/g, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
  const named = (nudge.exec(text) ?? typeInTab.exec(text))?.[1].toLowerCase();
  return named === "claude code" ? "claude" : named === "oh my pi" ? "omp" : named;
}

export class CatchUpInboxReceipts {
  private receipts: Receipt[] = [];

  clear(paneId?: string, recipient?: InboxPane["runtime"]): void {
    this.receipts = paneId ? this.receipts.filter(r => r.paneId !== paneId || (recipient !== undefined && r.recipient !== recipient)) : [];
  }

  collected(sender: CatchUpInboxSender, recipient: InboxPane["runtime"], sentAt: number, consumedAt: number, now: number): void {
    const { workspaceId, paneId, runtime, conversationId, sessionSince } = sender;
    if (!conversationId || conversationId === "continue" || !Number.isFinite(sessionSince) ||
        !Number.isFinite(sentAt) || !Number.isFinite(consumedAt) ||
        sentAt < sessionSince || consumedAt < sentAt || consumedAt > now || now - consumedAt > REPORT_GRACE_MS) return;
    this.clear(paneId, recipient);
    this.receipts = this.receipts.filter(r => now - r.consumedAt <= REPORT_GRACE_MS).slice(1 - MAX_RECEIPTS);
    this.receipts.push({ workspaceId, paneId, runtime, conversationId, sessionSince, recipient, sentAt, consumedAt });
  }

  apply(pane: CatchUpPane, now: number): CatchUpPane {
    const receipts = this.receipts.filter(r => r.paneId === pane.paneId && r.workspaceId === pane.workspaceId &&
      r.runtime === pane.runtime && r.conversationId === pane.sessionId && now - r.consumedAt <= REPORT_GRACE_MS);
    if (!receipts.length || !pane.questions.length) return pane;
    const questions = pane.questions.filter(q => {
      const peer = inboxNudge(q);
      return !receipts.some(r => r.recipient === peer && q.lastAt >= r.sentAt && q.lastAt <= r.consumedAt + REPORT_GRACE_MS);
    });
    return questions.length === pane.questions.length ? pane : { ...pane, questions };
  }
}
