// How Codara Studio's own messages to an agent (the CI failure line, Explain
// more) are worded on each route. A Claude Code session Studio launched reads
// them from its mailbox (src/main/pane-mailbox.ts): Claude hands the text to the
// model as a hook notice, never as the user's prompt. Every other agent gets
// the line typed into its pane, which its chat shows as if the user wrote it,
// so that line opens by saying who did. Pure: unit suites bundle it alone.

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

/**
 * What follows the mailbox label in a prompt event, or null when there is
 * none. Claude reports a hook's wake as a prompt that holds the hook's text
 * inside its own notice, followed by the notice's closing lines.
 */
export function studioMailboxTextIn(prompt: string): string | null {
  const at = prompt.indexOf(STUDIO_MAILBOX_LABEL);
  return at < 0 ? null : prompt.slice(at + STUDIO_MAILBOX_LABEL.length);
}
