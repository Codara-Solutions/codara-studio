import { dialog } from "electron";
import { basename, isAbsolute } from "node:path";
import { assertAllowedReadPathResolved } from "../fs-sandbox";
import { runGit } from "../git-exec";
import { isRemotePath } from "@shared/remote";
import type { TransferAction, TransferReply, TransferStatus } from "@shared/session-transfer";
import type { IndexHandoffSource } from "./session-index";
import { buildTransfer, fingerprint, openTransfer, readTransfer, saveTransfer, sealTransfer, transferCode } from "./transfer-file";

type Source = (key: string, refresh: boolean) => Promise<IndexHandoffSource | null>;
const filters = [{ name: "Studio handoff", extensions: ["codara-session"] }];
const empty = { branch: "", commit: "" };

async function checkout(cwd: string | null) {
  if (!cwd || !isAbsolute(cwd) || isRemotePath(cwd)) return empty;
  try {
    await assertAllowedReadPathResolved(cwd);
    const { stdout } = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], { timeout: 3000 });
    const commit = (await runGit(cwd, ["rev-parse", "--verify", "HEAD"], { timeout: 3000 })).stdout.trim();
    return { branch: stdout.trim(), commit };
  } catch { return empty; }
}

let following: {
  status: TransferStatus; file: string; code: string; prior: string; version: string; instruction: string;
} | undefined;
let updating: Promise<void> | undefined;
let saving = false;
let generation = 0;

async function snapshot(read: Source, key: string, refresh: boolean, instruction = "") {
  const source = await read(key, refresh);
  if (!source) throw new Error("Refresh sessions and choose a conversation that still exists.");
  const { branch, commit } = await checkout(source.cwd);
  const note = buildTransfer(source, branch, commit, instruction);
  return { source, note, version: fingerprint(JSON.stringify({ ...note, savedAt: 0 })) };
}

// Piggyback on completed index passes instead of waking a sleeping computer
// for another poll. The code only lives until Stop, disable or app exit.
export function updateTransfer(read: Source): Promise<void> | undefined {
  const entry = following;
  if (!entry || entry.status.error || updating) return;
  updating = (async () => {
    const { version, note } = await snapshot(read, entry.status.key, false, entry.instruction);
    if (entry !== following || version === entry.version) return;
    const bytes = sealTransfer(note, entry.code);
    await saveTransfer(entry.file, bytes, entry.prior);
    entry.status = { key: entry.status.key, title: note.title, updated: note.savedAt };
    entry.version = version;
    entry.prior = fingerprint(bytes);
  })().catch(() => {
    entry.status.error = "Updates stopped. Check the original session and shared folder, then save a new copy.";
  }).finally(() => { updating = undefined; });
  return updating;
}

export function forgetTransfer(key?: string) {
  if (key && following?.status.key !== key) return;
  generation++;
  following = undefined;
}

async function save(action: Extract<TransferAction, { kind: "save" }>, read: Source): Promise<TransferReply> {
  if (typeof action.instruction !== "string" || action.instruction.length > 1500 || typeof action.follow !== "boolean") {
    return { error: "Check your next step." };
  }
  if (action.follow && following) return { error: "Stop the current automatic handoff first." };
  const started = generation;
  const initial = await snapshot(read, action.key, false);
  if (action.version !== initial.version) return { error: "The conversation or checkout changed. Go back and review it again." };
  const note = buildTransfer(initial.source, initial.note.branch, initial.note.commit, action.instruction);
  const picked = await dialog.showSaveDialog({
    title: "Save a new encrypted handoff", defaultPath: "Studio handoff.codara-session", filters,
  });
  if (picked.canceled || !picked.filePath || generation !== started) return {};
  const code = transferCode();
  const bytes = sealTransfer(note, code);
  const file = picked.filePath;
  try { await saveTransfer(file, bytes); }
  catch { return { error: "Choose a new file name in a writable folder. Existing files are kept." }; }
  if (action.follow && generation === started) {
    following = {
      status: { key: action.key, title: note.title, updated: note.savedAt },
      file, code, prior: fingerprint(bytes), version: fingerprint(JSON.stringify({ ...note, savedAt: 0 })),
      instruction: action.instruction,
    };
  }
  return { code, file: basename(file), active: following?.status };
}

export async function transfer(action: TransferAction, read: Source): Promise<TransferReply> {
  try {
    if (action.kind === "status") return { active: following?.status };
    if (action.kind === "stop" && action.key === following?.status.key) {
      forgetTransfer();
      await updating;
      return {};
    }
    if (action.kind === "open" && typeof action.code === "string" && action.code.length < 100 && typeof action.cwd === "string") {
      const picked = await dialog.showOpenDialog({ title: "Open a Studio handoff", properties: ["openFile"], filters });
      if (picked.canceled || !picked.filePaths[0]) return {};
      const note = openTransfer(await readTransfer(picked.filePaths[0]), action.code);
      return { note, destination: await checkout(action.cwd) };
    }
    if (action.kind === "preview") {
      const { note, version } = await snapshot(read, action.key, true);
      return { note, version, active: following?.status };
    }
    if (action.kind === "save" && !saving) {
      saving = true;
      try { return await save(action, read); } finally { saving = false; }
    }
    return { error: "This action is unavailable." };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "The handoff could not be completed." };
  }
}
