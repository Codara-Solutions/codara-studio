import { useMemo, type ReactNode } from "react";
import type { RootContent } from "hast";
import type { PaneChatFile } from "@shared/pane-chat-files";
import { getLowlight } from "../../lib/rehype-highlight-shared";
import { editBlocks, quoteLine, type EditLine } from "./recordedDiffModel";

function codeTokens(line: EditLine, lang: string): ReactNode {
  let offset = 0;
  function paint(value: string) {
    const start = offset;
    offset += value.length;
    if (!line.highlight) return value;
    const [a, b] = line.highlight;
    if (b <= start || a >= offset) return value;
    const from = Math.max(0, a - start);
    return <>{value.slice(0, from)}<mark>{value.slice(from, b - start)}</mark>{value.slice(b - start)}</>;
  }
  function token(node: RootContent, i: number): ReactNode {
    if (node.type === "text") return <span key={i}>{paint(node.value)}</span>;
    if (node.type === "element") {
      const cls = node.properties.className;
      return <span key={i} className={Array.isArray(cls) ? cls.join(" ") : ""}>{node.children.map(token)}</span>;
    }
  }
  if (line.text && line.text.length < 1024 && line.kind !== "note" && lang) {
    try {
      return getLowlight().highlight(lang, line.text).children.map(token);
    } catch {
      offset = 0;
    }
  }
  return paint(line.text);
}

interface Props {
  file: PaneChatFile;
  split: boolean;
  onDraft?: (text: string) => void;
}

export default function RecordedPatch({ file, split, onDraft }: Props) {
  const blocks = useMemo(() => editBlocks(file.patch ?? "", split), [file.patch, split]);
  const tokens = useMemo(() => {
    const extension = file.path.split(".").pop()?.toLowerCase() ?? "";
    const lang = getLowlight().registered(extension) ? extension : "";
    const result = new Map<EditLine, ReactNode>();
    for (const { rows } of blocks) {
      for (const row of rows) {
        for (const line of row) if (line && !result.has(line)) result.set(line, codeTokens(line, lang));
      }
    }
    return result;
  }, [blocks, file.path]);
  function cell(line?: EditLine, right = false) {
    if (!line) return <div className="rd-gap" />;
    const sign = line.kind === "add" ? "+" : line.kind === "remove" ? "−" : "";
    const number = right ? line.after : line.before;
    return <div className="rd-line" data-line={line.kind}>
      <div className="rd-gutter" aria-hidden="true">
        <span>{number}</span>{!split && <span>{line.after}</span>}<b>{sign}</b>
      </div>
      {onDraft && line.kind !== "note" && <button type="button" className="rd-quote"
        title="Quote line in Chat" aria-label={"Quote in Chat: " + line.text.slice(0, 80)}
        onClick={() => onDraft(quoteLine(file.path, line))}>+</button>}
      <div className="rd-code">{tokens.get(line)}</div>
    </div>;
  }
  return <div className="rd-source" data-split={split}>
    {!blocks.length && <p>No preview was recorded for this file.</p>}
    {blocks.map((block, i) => <div key={i} className="rd-hunk">
      {(blocks.length > 1 || block.heading) && <div className="rd-hunk-label">Change {i + 1} {block.heading}</div>}
      {block.rows.map(([left, right], row) =>
        <div className="rd-row" key={row}>{cell(left)}{split && cell(right, true)}</div>)}
    </div>)}
    {file.truncated && <p>Only part of this diff was recorded.</p>}
  </div>;
}
