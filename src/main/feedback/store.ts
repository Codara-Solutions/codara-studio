// feedback.json in Studio's home. Secrets are kept here only ever encrypted by
// the system keyring: a Codara admin's token (admin-token.ts) and a
// maintainer's session (maintainer.ts). An `installId` that earlier versions
// wrote may still be in the file; nothing reads or sends it.

import { promises as fs } from "node:fs";

export const FEEDBACK_FILE = "feedback.json";

export interface FeedbackFileData {
  /** One UTC day of problem reports and a week of what was sent, as hashes (issues.ts). */
  issueReports?: { day: string; recent?: Record<string, string>; sent?: string[]; skipped?: string[]; asked?: number };
  /** safeStorage ciphertext, base64. Never the token itself. */
  adminToken?: string;
  /** safeStorage ciphertext, base64, of a maintainer's session. */
  maintainerSession?: string;
}

export interface FeedbackStoreDeps {
  file: string;
  write(file: string, text: string): Promise<void>;
}

export class FeedbackStore {
  private data: FeedbackFileData | null = null;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: FeedbackStoreDeps) {}

  async read(): Promise<FeedbackFileData> {
    if (this.data) return this.data;
    try {
      const parsed = JSON.parse(await fs.readFile(this.deps.file, "utf8")) as unknown;
      this.data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as FeedbackFileData) : {};
    } catch {
      this.data = {};
    }
    return this.data;
  }

  /** Merges into the file; a field set to undefined is removed. */
  async update(patch: Partial<FeedbackFileData>): Promise<void> {
    await this.save({ ...(await this.read()), ...patch });
  }

  protected save(next: FeedbackFileData): Promise<void> {
    this.data = next;
    const write = this.writing.then(() => this.deps.write(this.deps.file, `${JSON.stringify(this.data, null, 2)}\n`));
    this.writing = write.catch(() => undefined);
    return write;
  }
}
