const WAIT_MS = 300;

/**
 * The branches of the folders in the phone's list, which it can ask for once a
 * second. A folder on a drive that stopped answering has one read waiting, not
 * one per question, and holds the list up only briefly.
 */
export function createBranchReader(read: (cwd: string) => Promise<string | null>, waitMs = WAIT_MS): (cwd: string) => Promise<string | null> {
  const last = new Map<string, string | null>();
  /** Per folder being read: done once it answered, or took too long. */
  const reading = new Map<string, Promise<void>>();
  return async (cwd) => {
    let waiting = reading.get(cwd);
    if (!waiting) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answered = read(cwd).catch(() => null).then((branch) => {
        last.set(cwd, branch);
        reading.delete(cwd);
        clearTimeout(timer);
      });
      waiting = Promise.race([answered, new Promise<void>((done) => { timer = setTimeout(done, waitMs); })]);
      reading.set(cwd, waiting);
    }
    await waiting;
    return last.get(cwd) ?? null;
  };
}
