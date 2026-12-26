// Settings > Terminal > Shell and output: how much terminal output Codara has
// saved on disk, and a DangerRow that deletes all of it on a second click. Saved output can
// hold anything a terminal printed, secrets included.

import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "@shared/worktree-cleanup";
import { DangerRow } from "./SettingsPrimitives";

interface Usage {
  files: number;
  bytes: number;
}

export function describeSavedOutput(usage: Usage | null): string {
  if (!usage) return "Checking…";
  if (usage.files === 0) return "Nothing saved right now.";
  return `${formatBytes(usage.bytes)} saved from ${usage.files} ${usage.files === 1 ? "terminal" : "terminals"}.`;
}

export default function SavedTerminalOutputRow() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await window.spark.terminalScrollback.usage();
      if (alive.current) setUsage(next);
    } catch {
      if (alive.current) setUsage({ files: 0, bytes: 0 });
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  const clear = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await window.spark.terminalScrollback.clear();
    } catch {
      if (alive.current) setFailed(true);
    }
    if (alive.current) setBusy(false);
    await refresh();
  };

  const empty = usage !== null && usage.files === 0;
  return (
    <DangerRow
      title="Clear saved terminal output"
      desc={
        <>
          Codara keeps what your local terminals printed, secrets included, on this computer for up to 30 days and up to
          64 MB, so panes can show it after a restart. Clearing deletes it all now. History saved on an SSH host is not
          counted or cleared here: delete ~/.codara-terminal-history on that host.{" "}
          <span data-testid="saved-terminal-output-usage">
            {failed ? "Could not clear it. Try again." : describeSavedOutput(usage)}
          </span>
        </>
      }
      action="Clear now"
      confirmLabel="Confirm clear"
      disabled={busy || empty}
      onConfirm={() => void clear()}
    />
  );
}
