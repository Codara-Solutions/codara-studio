// tmux sessions of this computer: the rows of the terminal menus, and what a
// pane remembers to attach again after a restart.

export interface TmuxTarget {
  session: string;
  /** Absolute socket path. Absent for the user's default server. */
  socket?: string;
}

export interface TmuxSession {
  name: string;
  windows: number;
  attached: boolean;
  /** What a new pane's shell runs to attach. Closing the pane only detaches. */
  command: string;
}

/** A target read back from a saved layout, or null. */
export function savedTmuxTarget(value: unknown): TmuxTarget | null {
  if (!value || typeof value !== "object") return null;
  const { session, socket } = value as { session?: unknown; socket?: unknown };
  const plain = (text: unknown, max: number): text is string =>
    typeof text === "string" && text.length > 0 && text.length <= max && !/[\u0000-\u001f\u007f]/.test(text);
  if (!plain(session, 256)) return null;
  if (socket === undefined) return { session };
  return plain(socket, 1024) && socket.startsWith("/") ? { session, socket } : null;
}

export function sameTmuxTarget(a: TmuxTarget | null | undefined, b: TmuxTarget | null | undefined): boolean {
  return (a?.session ?? null) === (b?.session ?? null) && (a?.socket ?? null) === (b?.socket ?? null);
}
