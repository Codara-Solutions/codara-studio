// What worktree setup tells worktree sharing. Setup is bundled by suites with
// no Electron behind it, so it must not import the service itself.

export interface ShareHooks {
  setupSucceeded(worktree: string): void;
  release(worktree: string): Promise<void>;
}

let hooks: ShareHooks | null = null;

export function setShareHooks(next: ShareHooks): void {
  hooks = next;
}

export function shareHooks(): ShareHooks | null {
  return hooks;
}
