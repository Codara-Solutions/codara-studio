// How Codara Studio's own messages to an agent (the CI failure line, Explain
// more) are worded: in a Claude Code session's mailbox (pane-mailbox.ts), or
// typed into the pane, where the chat shows it as if the user wrote it, so it
// opens by saying who did. Pure: unit suites bundle it alone.

/** Opens a line Studio types into a pane. */
export const STUDIO_TYPED_MARKER = "[From Codara Studio, not typed by you] ";

/** Opens the text Studio leaves in a Claude Code session's mailbox. */
export const STUDIO_MAILBOX_LABEL = "Message from Codara Studio, the app this terminal runs in (the user did not type it): ";

function body(text: string): string {
  return text.startsWith(STUDIO_TYPED_MARKER) ? text.slice(STUDIO_TYPED_MARKER.length) : text;
}

/** The line to type into the pane: the marker once, then the message. */
export function studioTypedLine(text: string): string {
  return `${STUDIO_TYPED_MARKER}${body(text)}`;
}

/** The mailbox text: the label once, then the message. */
export function studioMailboxText(text: string): string {
  return `${STUDIO_MAILBOX_LABEL}${body(text)}`;
}

/** The message of one prompt line Studio typed, or null for the user's own. */
export function studioTypedMessage(line: string): string | null {
  const text = line.trim();
  return text.startsWith(STUDIO_TYPED_MARKER) ? text.slice(STUDIO_TYPED_MARKER.length).trim() : null;
}
