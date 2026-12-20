import { useLayoutEffect, useRef, useState } from "react";
import type { FsEntry } from "@shared/types";
import { unwrapIpcError } from "../lib/ipc-error";
import AnchoredMenu from "../components/chat/composer/AnchoredMenu";

export const FILE_CHOICES = {
  ipynb: "Jupyter notebook",
  md: "Markdown",
  csv: "CSV table",
};
export type FileChoice = keyof typeof FILE_CHOICES;

const paths = {
  ipynb: "M5 3h14v18H5z M3 7h4M3 12h4M3 17h4M11 8l4 4-4 4z",
  md: "M2 5h20v14H2z M5 15V9l3 4 3-4v6M17 9v6m-2-2 2 2 2-2",
  csv: "M3 4h18v16H3z M3 9h18M3 14h18M9 9v11",
  board: "M3 4h18v16H3z M8 8v7M12 8v4M16 8v8",
  notebook: "M5 3h14v14l-4 4H5z M15 21v-5h4M9 8h6M9 12h4",
  results: "M4 20V4m0 16h16M9 16v-5m5 5V6m5 10V9",
  catchUp: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
};

export function ShortcutIcon({ name }: { name: keyof typeof paths }) {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={paths[name]} />
  </svg>;
}

export default function NewFileMenu({ anchor, cwd, kind, close, open }: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  cwd: string;
  kind: FileChoice;
  close: () => void;
  open: (entry: FsEntry) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    mounted.current = true;
    input.current?.select();
    return () => { mounted.current = false; };
  }, []);
  const suffix = "." + kind;
  async function create() {
    if (busy) return;
    const value = input.current?.value.trim() || "";
    const stem = value.toLowerCase().endsWith(suffix) ? value.slice(0, -suffix.length).trim() : value;
    if (!stem || /^\.+$/.test(stem) || /[/\\]/.test(stem)) {
      setError("Enter a file name without a folder path.");
      input.current?.focus();
      return;
    }
    const name = stem + suffix;
    setBusy(true);
    try {
      const entry = await window.spark.fs.createFile({ parentPath: cwd, name });
      if (!mounted.current) return;
      close();
      open(entry);
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      const message = unwrapIpcError(e);
      setError(/EEXIST|already exists/i.test(message) ? name + " already exists. Choose another name." : message);
      input.current?.select();
    }
  }
  return <AnchoredMenu anchorRef={anchor} open placement="below" align="end" role="dialog"
    ariaLabel={"New " + FILE_CHOICES[kind]} className="tab-strip-menu new-tab-file" onClose={() => { if (!busy) close(); }}>
    <form onSubmit={event => { event.preventDefault(); void create(); }}>
      <label htmlFor="new-tab-name">{FILE_CHOICES[kind]}</label>
      <span dir="rtl" title={cwd}><bdi>{cwd}</bdi></span>
      <div>
        <input data-menu-autofocus="" id="new-tab-name" className="spark-input" ref={input} readOnly={busy}
          defaultValue="Untitled" aria-label="File name" onChange={() => setError("")} />
        <span>{suffix}</span>
      </div>
      {error && <div role="alert">{error}</div>}
      <footer>
        <button type="button" className="spark-btn" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="spark-btn is-primary" disabled={busy}>Create</button>
      </footer>
    </form>
  </AnchoredMenu>;
}
