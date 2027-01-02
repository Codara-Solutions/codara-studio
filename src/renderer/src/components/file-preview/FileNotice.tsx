import { useState } from "react";
import { openInAppAllowed, openInAppNotice } from "@shared/open-in-app";
import { isRemotePath } from "@shared/remote";
import { revealLabel } from "../viewer-bar/fileMenus";
import { typeAndSize } from "../viewer-bar/mediaMenus";
import { Glyph } from "../viewer-bar/icons";

// The page a file tab shows in place of a file it cannot draw: the name, what
// the file is, why, and one way on. Only a type on the open-in-app allow list
// opens in its app from here; any other is shown in the file manager, where
// the person decides.

/** Work files by name, and the type Studio does show, where saving as it is easy. */
const KINDS = new Map<string, [kind: string, saveAs?: string]>(Object.entries({
  doc: ["Older Word document", ".docx"],
  xls: ["Older Excel workbook", ".xlsx"],
  xlsb: ["Excel binary workbook", ".xlsx"],
  ppt: ["Older PowerPoint deck", ".pptx"],
  odt: ["OpenDocument text", ".docx"],
  ods: ["OpenDocument spreadsheet", ".xlsx"],
  odp: ["OpenDocument slides", ".pptx"],
  rtf: ["Rich text document", ".docx"],
  pages: ["Pages document", ".docx"],
  numbers: ["Numbers spreadsheet", ".xlsx"],
  key: ["Keynote deck", ".pptx"],
  zip: ["ZIP archive"],
  msg: ["Outlook message"],
}));

export function fileNoticeText(path: string, size?: number | null): { name: string; facts: string; hint: string } {
  const name = path.split(/[\\/]/).pop() ?? path;
  const [kind, saveAs] = KINDS.get(/\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? "") ?? [];
  return {
    name,
    facts: [kind, typeAndSize(path, size)].filter(Boolean).join(" · "),
    hint: saveAs ? `Save it as ${saveAs} to see it here.` : "",
  };
}

export default function FileNotice({
  path,
  size,
  title = "Studio can't show this file",
  detail,
}: {
  path: string;
  size?: number | null;
  title?: string;
  detail?: string;
}) {
  const [problem, setProblem] = useState("");
  const { name, facts, hint } = fileNoticeText(path, size);
  const local = !isRemotePath(path);
  const open = () => {
    window.spark.fs.openInDefaultApp(path).then(
      (result) => setProblem(result.ok ? "" : openInAppNotice(result.reason)),
      () => setProblem(openInAppNotice("failed")),
    );
  };
  return (
    <div
      data-testid="file-notice"
      style={{ margin: "auto", maxWidth: 380, padding: 24, textAlign: "center", color: "var(--muted)", fontSize: 12, lineHeight: 1.5 }}
    >
      <div style={{ display: "flex", justifyContent: "center", marginBottom: 12 }}>
        <Glyph size={36} stroke={0.6}>
          <path d="M3 1.5 H8.2 L11 4.3 V12.5 H3 Z M8 1.7 V4.5 H10.8" />
        </Glyph>
      </div>
      <div style={{ color: "var(--ink)", fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{name}</div>
      {facts && <div style={{ marginTop: 2 }}>{facts}</div>}
      <div style={{ margin: "14px 0" }}>
        {title}. {detail ?? hint}
      </div>
      {local &&
        (openInAppAllowed(path) ? (
          <button className="spark-btn" onClick={open}>
            Open in default app
          </button>
        ) : (
          <button className="spark-btn" onClick={() => void window.spark.fs.revealInOS(path).catch(() => {})}>
            {revealLabel(navigator.platform)}
          </button>
        ))}
      {problem && (
        <div role="status" style={{ marginTop: 10, color: "var(--danger)" }}>
          {problem}
        </div>
      )}
    </div>
  );
}
