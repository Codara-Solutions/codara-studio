import type { ChatFileChange, ChatRequest } from "@shared/chat-engine";

// The one rule of an approval, for every agent: it shows all of what it
// allows, or it cannot be allowed.

export type Approval = Extract<ChatRequest, { type: "approval" }>;

const MAX_SHOWN_CHARS = 500_000;
// A rule is read in a menu.
const MAX_RULE_CHARS = 2_000;

// What takes no room or reorders the text around it, except where it only
// joins or colours an emoji. A line end stays one, also as \r\n.
const UNSEEN = new RegExp(
  "(?!(?<=\\p{Extended_Pictographic})\\uFE0F|(?<=\\p{Extended_Pictographic}[\\p{Emoji_Modifier}\\uFE0F]?)\\u200D(?=\\p{Extended_Pictographic}))"
  + "(?:[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\u2028\\u2029\\u2800]|(?![\\n\\t]|\\r\\n)\\p{Cc})", "gu");

/** The text with characters nobody could see written out, such as [U+202E]. */
export const visible = (text: string): string =>
  text.replace(UNSEEN, (character) => `[U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`);

/** For what stands on a line of its own, so that it cannot pass for the next one. */
const oneLine = (text: string): string => visible(text).replaceAll("\n", "[U+000A]");

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === "object" && Object.keys(value).length === 0);

export const argumentText = (value: unknown): string => isEmpty(value) ? "No arguments" : JSON.stringify(value, null, 2);

export function mcpCallText(server: string, tool: string, input: unknown): string {
  return `Server: ${oneLine(server)}\nTool: ${oneLine(tool)}\n${isEmpty(input) ? "" : "Arguments: "}${argumentText(input)}`;
}

/** The arguments that a command or a diff does not already show. */
export function otherArguments(input: Record<string, unknown>, shown: string[]): string {
  const rest = Object.fromEntries(Object.entries(input).filter(([key, value]) => !shown.includes(key) && value !== undefined));
  return isEmpty(rest) ? "" : `Other arguments: ${JSON.stringify(rest)}`;
}

export const lines = (...parts: (string | false | null | undefined)[]): string => parts.filter(Boolean).join("\n");

export const REPLACES_FILE = "This replaces all that the file holds now.";

/** What a file change does that its diff does not say. */
function fileNote({ path: raw, movedTo, kind, added, removed }: ChatFileChange): string {
  const path = oneLine(raw);
  if (movedTo) return `Move ${path} to ${oneLine(movedTo)}`;
  if (kind === "delete") return `Delete ${path}`;
  if (added !== 0 || removed !== 0) return "";
  return kind === "add" ? `Create ${path}, empty` : `No line of ${path} changes, except perhaps how the last one ends`;
}

/**
 * The approval as the user gets it. `missing` names what the driver could not
 * find out; that, or a part too long to show, leaves only the ways to say no.
 */
export function completeApproval<T extends Omit<Approval, "id" | "turnId" | "at">>(request: T, missing: string[] = []): T {
  const gaps = [...missing];
  let room = MAX_SHOWN_CHARS;
  const fit = (text: string, what: string): string => {
    const whole = visible(text);
    const shown = whole.slice(0, room);
    room -= shown.length;
    if (shown.length < whole.length) gaps.push(`${what} is too long to show in full.`);
    return shown;
  };
  const title = fit(request.title, "The title");
  const detail = fit(lines(request.detail, ...(request.changes ?? []).map(fileNote)), "The text above");
  const changes = request.changes?.map(({ diff, ...change }): ChatFileChange => {
    const path = fit(oneLine(change.path), "The list of files");
    const file = { ...change, path, ...(change.movedTo ? { movedTo: oneLine(change.movedTo) } : {}) };
    if (diff === undefined) {
      if (change.kind !== "delete" && change.added === undefined) gaps.push(`What changes in ${path} is not known.`);
      return file;
    }
    if (change.added === 0 && change.removed === 0) return file;
    const patch = visible(diff);
    if (patch.length > room) {
      gaps.push(`The changes to ${path} are too long to show.`);
      return file;
    }
    room -= patch.length;
    return { ...file, diff: patch };
  });
  const said = request.reason ? fit(request.reason, "The text below") : "";
  const reason = lines(gaps.length > 0 && `Chat cannot show all of what this does, so you can only decline it here.\n${[...new Set(gaps)].map(visible).join("\n")}`, said);
  const { detail: _detail, reason: _reason, ...rest } = request;
  return {
    ...rest, title, ...(request.cwd ? { cwd: oneLine(request.cwd) } : {}), ...(detail ? { detail } : {}), ...(reason ? { reason } : {}), ...(changes ? { changes } : {}),
    options: request.options.map((option) => ({ ...option, label: visible(option.label) }))
      .filter(({ role, label }) => gaps.length ? role === "deny" || role === "stop" : role !== "allow-always" || label.length <= MAX_RULE_CHARS),
  } as unknown as T;
}

/** The words of the other requests an agent waits for. Drivers complete their approvals themselves. */
export function visibleRequest(request: ChatRequest): ChatRequest {
  switch (request.type) {
    case "approval": return request;
    case "plan": return { ...request, text: visible(request.text) };
    case "elicitation": return { ...request, server: visible(request.server), message: visible(request.message) };
    case "question": return {
      ...request, questions: request.questions.map((question) => ({
        ...question, text: visible(question.text), ...(question.header ? { header: visible(question.header) } : {}),
        options: question.options.map((option) => ({
          ...option, label: visible(option.label), ...(option.description ? { description: visible(option.description) } : {}),
        })),
      })),
    };
  }
}
