import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ChatResult } from "@shared/chat-engine";
import { writeFileAtomic } from "../fs-atomic";
import { ensureRemoteDir } from "../remote-access/identity";

const DONE: ChatResult = { ok: true, value: undefined };

/** Whether other computers may connect, kept for the next start. No file means no. */
export class HostSwitch {
  private work: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly dir: string, private readonly listen: (enabled: boolean) => Promise<void>) {
    this.file = join(dir, "host.json");
  }

  get enabled(): boolean {
    try {
      return (JSON.parse(readFileSync(this.file, "utf8")) as { enabled?: unknown }).enabled === true;
    } catch {
      return false;
    }
  }

  /** One after the other: a quick on and off must not end with the file and the listener apart. */
  set(enabled: boolean): Promise<ChatResult> {
    const next = this.work.then(() => (enabled ? this.on() : this.off()));
    this.work = next.catch(() => undefined);
    return next;
  }

  private async on(): Promise<ChatResult> {
    try {
      ensureRemoteDir(this.dir);
      await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, enabled: true })}\n`, { mode: 0o600 });
    } catch {
      return { ok: false, error: "This could not be saved, so it stays off. Check that the disk is not full, and try again." };
    }
    await this.listen(true);
    return DONE;
  }

  /** Closed first, whatever the disk says. Removing the file also works on a full one. */
  private async off(): Promise<ChatResult> {
    await this.listen(false);
    try {
      rmSync(this.file, { force: true });
      return DONE;
    } catch {
      return { ok: false, error: "It is off now, but this could not be saved. It is on again after the next start of Studio, so turn it off again then." };
    }
  }
}
