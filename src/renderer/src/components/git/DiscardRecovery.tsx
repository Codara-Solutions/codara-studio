import React, { useEffect, useState } from "react";
import type { DiscardCheckpoint } from "@shared/git-discard-checkpoints";
import type { GitOpResult } from "@shared/types";
import { ChevronIcon } from "../icons";
import { IconButton, RefreshIcon, Spinner } from "./git-ui";

interface Props {
  cwd: string;
  disabled: boolean;
  runAction: (id: string, fn: () => Promise<GitOpResult>) => Promise<boolean>;
  /** The checkpoint tool is on this computer, so the panel's menu can offer it. */
  onAvailable: (available: boolean) => void;
}

// Keyed by checkout. Opening the list, refreshing it and attempting a restore
// are the only reasons to run the tool. A status poll must never launch it.
export default function DiscardRecovery({ cwd, disabled, runAction, onAvailable }: Props): React.ReactElement | null {
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [rows, setRows] = useState<DiscardCheckpoint[] | null>();
  const [restored, setRestored] = useState<string | null>(null);
  useEffect(() => {
    void window.spark.git.hasDiscardCheckpointTool?.().then(setAvailable, () => setAvailable(false));
  }, []);

  useEffect(() => onAvailable(available), [available, onAvailable]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void window.spark.git.listDiscardCheckpoints(cwd).catch(() => null).then((entries) => {
      if (active) setRows(entries);
    });
    return () => { active = false; };
  }, [open, revision, cwd]);

  const refresh = () => {
    setRows(undefined);
    setRevision((value) => value + 1);
  };
  const restore = async (id: string) => {
    setRestored(null);
    const ran = await runAction("restoreCheckpoint", async () => {
      const result = await window.spark.git.restoreDiscardCheckpoint(cwd, id);
      if (result.ok) setRestored(id);
      return result;
    });
    if (ran) refresh();
  };

  if (!available) return null;
  return (
    <div className="scm-recovery">
      <div className="scm-recovery-line">
        <button
          type="button"
          className="scm-recovery-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setRows(undefined);
            setRestored(null);
          }}
        >
          <ChevronIcon open={open} />
          Restore discarded changes
        </button>
        {open && (
          <IconButton title="Refresh discard checkpoints" onClick={refresh} disabled={disabled || rows === undefined}>
            <RefreshIcon />
          </IconButton>
        )}
      </div>
      {open && (
        <div className="scm-recovery-list">
          Your Git guard saves checkpoints for terminal commands. Studio’s Discard button does not.
          {rows === undefined ? (
            <div role="status"><Spinner size={10} /> Reading checkpoints…</div>
          ) : rows === null ? (
            <div role="alert">Could not read checkpoints. Try refreshing.</div>
          ) : rows.length === 0 ? (
            <div role="status">No recent checkpoints for this checkout.</div>
          ) : rows.map((row) => {
            const date = new Date(row.createdAt);
            const day = date.toLocaleDateString(undefined, {
              month: "short", day: "numeric",
              year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
            });
            const time = date.toLocaleTimeString();
            return (
              <div className="scm-recovery-row" key={row.id}>
                <div className="scm-recovery-line">
                  <div style={{ minWidth: 0 }}>
                    {row.files.map((file) => <div key={file} className="scm-recovery-path">{file}</div>)}
                    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
                      {day} <span style={{ whiteSpace: "nowrap" }}>{time}</span>
                    </time>
                  </div>
                  {row.restorable && (
                    <button
                      type="button"
                      className="tree-do"
                      disabled={disabled}
                      aria-label={`Restore ${row.files.join(", ")} from ${day} ${time}`}
                      onClick={() => void restore(row.id)}
                    >
                      Restore
                    </button>
                  )}
                  {!row.restorable && row.id === restored && (
                    <span role="status" style={{ color: "var(--ok)" }}>Restored</span>
                  )}
                </div>
                {!row.restorable && row.id !== restored && (
                  <span>Unavailable. The file or checkout may have changed.</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
