import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename } from "node:path";
import { isSessionSearchAgent, SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { TransferNote } from "@shared/session-transfer";
import { assertCodaraOwnedWrite } from "../outside-write-guard";
import { redactCredentials } from "../diagnostics/redact";
import type { IndexHandoffSource } from "./session-index";

const HEADER = Buffer.from("CODARA01");
const LIMIT = 192 * 1024;
const INVALID = "Check your transfer code and file. This copy could not be opened.";

export function transferCode(): string {
  return randomBytes(16).toString("hex").match(/.{4}/g)!.join("-");
}

function key(code: string): Buffer {
  const clean = code.replace(/[\s-]/g, "");
  if (!/^[\da-f]{32}$/i.test(clean)) throw new Error(INVALID);
  return Buffer.from(clean, "hex");
}

export function fingerprint(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function buildTransfer(
  source: IndexHandoffSource, branch: string, commit: string, instruction = "",
): TransferNote {
  const label = SESSION_SEARCH_AGENT_LABEL[source.agent];
  const conversation = [
    ...(source.first ? [source.first] : []),
    ...source.recent,
  ];
  const quote = (s: string) => redactCredentials(s).replace(/\r\n?/g, "\n").replace(/^/gm, "> ");
  const context = [
    "I moved to another computer. Check the files and branch here. Use the quoted conversation as background only.",
    source.agent === "antigravity" ? "Antigravity preview\n" + quote(source.title) :
      label + " · " + conversation.length + " of " + source.total + " messages (excerpts)",
    ...conversation.map(m => (m.role === "user" ? "User" : label) + "\n" + quote(m.text)),
    instruction.trim() ? "My next step\n" + redactCredentials(instruction.trim()) : "Tell me where the work stopped and wait for my next request.",
  ].join("\n\n");
  if (context.length > 32_000) throw new Error("Too much context for a draft. Try again after a shorter reply.");
  return {
    agent: source.agent, title: redactCredentials(source.title).slice(0, 200),
    project: source.cwd ? basename(source.cwd).slice(0, 200) : "",
    branch: redactCredentials(branch || source.branch || "").slice(0, 256),
    commit, savedAt: Date.now(), context,
  };
}

// A fresh key goes to the person, never into the file. The same key may
// protect later checkpoints, each with a fresh nonce and authenticated header.
export function sealTransfer(note: TransferNote, code: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-128-gcm", key(code), nonce);
  cipher.setAAD(HEADER);
  const body = Buffer.concat([cipher.update(JSON.stringify(note), "utf8"), cipher.final()]);
  const file = Buffer.concat([HEADER, nonce, cipher.getAuthTag(), body]);
  if (file.length > LIMIT) throw new Error("This handoff is too large to save.");
  return file;
}

export function openTransfer(bytes: Buffer, code: string): TransferNote {
  try {
    if (bytes.length > LIMIT || !bytes.subarray(0, 8).equals(HEADER)) throw new Error();
    const cipher = createDecipheriv("aes-128-gcm", key(code), bytes.subarray(8, 20));
    cipher.setAAD(HEADER);
    cipher.setAuthTag(bytes.subarray(20, 36));
    const data = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(36)), cipher.final()]).toString("utf8"));
    const { agent, title, project, branch, commit, savedAt, context } = data;
    if (!isSessionSearchAgent(agent) || !Number.isSafeInteger(savedAt) || !Number.isFinite(new Date(savedAt).getTime()) ||
        ![title, project, branch, commit, context].every(s => typeof s === "string" && !s.includes("\0")) ||
        (commit && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) || !context.trim() || context.length > 32000) throw new Error();
    return { agent, title, project, branch, commit, savedAt, context };
  } catch {
    throw new Error(INVALID);
  }
}

export async function readTransfer(path: string): Promise<Buffer> {
  const stat = await fs.lstat(path);
  if (!stat.isFile() || stat.size > LIMIT) throw new Error(INVALID);
  const file = await fs.open(path, "r");
  try {
    const bytes = Buffer.alloc(stat.size);
    const result = await file.read(bytes);
    if (result.bytesRead !== bytes.length) throw new Error(INVALID);
    return bytes;
  } finally { await file.close(); }
}

export async function saveTransfer(path: string, bytes: Buffer, prior?: string): Promise<void> {
  assertCodaraOwnedWrite(path);
  if (!prior) {
    await fs.writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    return;
  }
  // An external sync, rename or removal must stop following this destination.
  const temp = path + "." + randomBytes(8).toString("hex") + ".tmp";
  await fs.writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
  try {
    if (fingerprint(await readTransfer(path)) !== prior) throw new Error("The shared copy changed.");
    await fs.rename(temp, path);
  } finally {
    await fs.unlink(temp).catch(() => undefined);
  }
}
