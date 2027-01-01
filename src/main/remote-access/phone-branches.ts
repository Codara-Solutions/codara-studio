const WAIT_MS = 300;

/**
 * The branches of the folders in the phone's list, which it can ask for once a
 * second. A folder on a drive that stopped answering has one read waiting, not
 * one per question, and holds the list up only briefly.
 */
export function createBranchReader(read: (cwd: string) => Promise<string | null>, waitMs = WAIT_MS): (cwd: string) => Promise<string | null> {
  const last = new Map<string, string | null>();
  const reading = new Map<string, Promise<void>>();
  return async (cwd) => {
    let running = reading.get(cwd);
    // One that was late already is not waited for again.
    const late = running !== undefined;
    if (!running) {
      running = read(cwd).catch(() => null).then((branch) => {
        last.set(cwd, branch);
        reading.delete(cwd);
      });
      reading.set(cwd, running);
    }
    if (!late) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([running, new Promise<void>((done) => { timer = setTimeout(done, waitMs); })]);
      clearTimeout(timer);
    }
    return last.get(cwd) ?? null;
  };
}
