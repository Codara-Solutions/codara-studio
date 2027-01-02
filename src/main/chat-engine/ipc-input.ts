import { isAbsolute } from "node:path";
import { AGENT_SESSION_RUNTIMES } from "@shared/agent-sessions";
import { isPastId, type ChatInput, type ChatOpenRequest, type ChatResponse, type ChatSettings } from "@shared/chat-engine";
import { isRemotePath, parseRemotePath } from "@shared/remote";

// Everything the renderer sends, rebuilt from the fields the contract names.
// Anything else in the message is dropped, so nothing unchecked reaches a driver.

export const INPUT_LIMITS = {
  id: 512,
  path: 4_096,
  text: 1_000_000,
  files: 100,
  ids: 200,
  images: 20,
  imageBytes: 12 * 1024 * 1024,
  allImageBytes: 48 * 1024 * 1024,
  answers: 100,
  elicitationBytes: 256 * 1024,
};

/** Its message is shown to the user. */
export class ChatInputError extends Error {}

const fail = (what: string): never => { throw new ChatInputError(what); };

function record(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`Invalid ${what}.`);
  return value as Record<string, unknown>;
}

function string(value: unknown, what: string, max = INPUT_LIMITS.id): string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) fail(`Invalid ${what}.`);
  return value as string;
}

export function parseId(value: unknown, what = "chat"): string {
  return string(value, what) || fail(`Invalid ${what}.`);
}

export function parseIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > INPUT_LIMITS.ids) return fail("Invalid list.");
  return value.map((entry) => parseId(entry, "message"));
}

export function absolutePath(value: unknown, what: string): string {
  const path = string(value, what, INPUT_LIMITS.path);
  // ssh://host/path, whose host launch.ts looks up in the user's own workspaces.
  if (isRemotePath(path) ? !parseRemotePath(path) : !isAbsolute(path)) fail(`Invalid ${what}.`);
  return path;
}

export function parseSettings(value: unknown): ChatSettings {
  const { model, effort, fastMode, permissionMode } = record(value, "settings");
  if (fastMode !== undefined && typeof fastMode !== "boolean") fail("Invalid fast mode.");
  return {
    ...(model !== undefined ? { model: parseId(model, "model") } : {}),
    ...(effort !== undefined ? { effort: parseId(effort, "effort") } : {}),
    ...(fastMode !== undefined ? { fastMode: fastMode as boolean } : {}),
    ...(permissionMode !== undefined ? { permissionMode: parseId(permissionMode, "permission mode") } : {}),
  };
}

export function parseRuntime(value: unknown): ChatOpenRequest["runtime"] {
  if (!(AGENT_SESSION_RUNTIMES as readonly unknown[]).includes(value)) fail("Invalid agent.");
  return value as ChatOpenRequest["runtime"];
}

export function parseOpenRequest(value: unknown): ChatOpenRequest {
  const { runtime, cwd, paneId, workspaceId, nativeSessionId, settings, accountProfileId, continues } = record(value, "chat");
  // Drivers put it on a command line, where a leading dash would be a flag.
  if (typeof nativeSessionId === "string" && !/^[A-Za-z0-9_][\w.:/\\ -]*$/.test(nativeSessionId)) fail("Invalid session.");
  return {
    runtime: parseRuntime(runtime),
    cwd: absolutePath(cwd, "folder"),
    paneId: paneId === null || paneId === undefined ? null : parseId(paneId, "pane"),
    ...(workspaceId !== undefined ? { workspaceId: parseId(workspaceId, "workspace") } : {}),
    ...(nativeSessionId !== undefined && nativeSessionId !== null ? { nativeSessionId: parseId(nativeSessionId, "session") } : {}),
    ...(settings !== undefined ? { settings: parseSettings(settings) } : {}),
    ...(accountProfileId !== undefined && accountProfileId !== null ? { accountProfileId: parseId(accountProfileId, "account") } : {}),
    ...(isPastId(continues) ? { continues } : {}),
  };
}

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

const IMAGE_TYPES: Record<string, (bytes: Uint8Array) => boolean> = {
  "image/png": (bytes) => bytes[0] === 0x89 && ascii(bytes, 1, 4) === "PNG",
  "image/jpeg": (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  "image/gif": (bytes) => ascii(bytes, 0, 4) === "GIF8",
  "image/webp": (bytes) => ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP",
};

function parseImages(value: unknown): NonNullable<ChatInput["images"]> {
  if (!Array.isArray(value)) return fail("Invalid pictures.");
  if (value.length > INPUT_LIMITS.images) fail(`A message can hold up to ${INPUT_LIMITS.images} pictures.`);
  let total = 0;
  return value.map((entry) => {
    const { name, mime, bytes } = record(entry, "picture");
    const isKnown = typeof mime === "string" && Object.hasOwn(IMAGE_TYPES, mime) ? IMAGE_TYPES[mime] : null;
    if (!isKnown) return fail("Chat takes PNG, JPEG, GIF and WebP pictures.");
    if (!(bytes instanceof Uint8Array) || !isKnown(bytes)) return fail("That picture could not be read.");
    if (bytes.byteLength > INPUT_LIMITS.imageBytes) fail("A picture can be up to 12 MB.");
    total += bytes.byteLength;
    if (total > INPUT_LIMITS.allImageBytes) fail("The pictures of one message can be up to 48 MB together.");
    return { name: string(name, "picture name"), mime: mime as string, bytes };
  });
}

/** `appContext` is dropped: only main may speak for an MCP App. `keepsPictures`: words may be absent. */
export function parseInput(value: unknown, keepsPictures = false): ChatInput {
  const { text, images, files, skill } = record(value, "message");
  if (typeof text === "string" && text.length > INPUT_LIMITS.text) fail("The message is too long. Put it in a file and attach that.");
  if (files !== undefined && (!Array.isArray(files) || files.length > INPUT_LIMITS.files)) {
    fail(`A message can name up to ${INPUT_LIMITS.files} files.`);
  }
  const input: ChatInput = {
    text: string(text, "message", INPUT_LIMITS.text),
    ...(images !== undefined ? { images: parseImages(images) } : {}),
    ...(files !== undefined ? { files: (files as unknown[]).map((file) => absolutePath(file, "file")) } : {}),
  };
  if (skill !== undefined) {
    const { name, path } = record(skill, "skill");
    input.skill = { name: parseId(name, "skill"), ...(path !== undefined ? { path: string(path, "skill", INPUT_LIMITS.path) } : {}) };
  }
  if (!keepsPictures && !input.text.trim() && !input.images?.length && !input.files?.length && !input.skill) fail("Write a message first.");
  return input;
}

export function parseSendOptions(value: unknown): { clientId?: string; steer?: boolean } {
  if (value === undefined || value === null) return {};
  const { clientId, steer } = record(value, "message");
  return { ...(clientId !== undefined ? { clientId: parseId(clientId, "message id") } : {}), steer: steer === true };
}

export function parseResponse(value: unknown): ChatResponse {
  const raw = record(value, "answer");
  const message = raw.message === undefined ? {} : { message: string(raw.message, "answer", INPUT_LIMITS.text) };
  switch (raw.type) {
    case "approval":
    case "plan":
      return { type: raw.type, optionId: parseId(raw.optionId, "choice"), ...message };
    case "question": {
      const given = Object.entries(record(raw.answers, "answer"));
      if (given.length > INPUT_LIMITS.answers) fail("Invalid answer.");
      const answers = given.map(([id, values]) => {
        if (!Array.isArray(values) || values.length > INPUT_LIMITS.answers) fail("Invalid answer.");
        return [parseId(id, "question"), (values as unknown[]).map((entry) => string(entry, "answer", INPUT_LIMITS.text))] as const;
      });
      return { type: "question", answers: Object.fromEntries(answers), ...(raw.declined === true ? { declined: true } : {}) };
    }
    case "elicitation": {
      const { action, content } = raw;
      if (action !== "accept" && action !== "decline" && action !== "cancel") return fail("Invalid answer.");
      let json: string | undefined;
      try {
        json = JSON.stringify(content);
      } catch {
        fail("Invalid answer.");
      }
      if (json && json.length > INPUT_LIMITS.elicitationBytes) fail("The answer is too long.");
      return { type: "elicitation", action, ...(json !== undefined ? { content: JSON.parse(json) } : {}) };
    }
    default:
      return fail("Invalid answer.");
  }
}
