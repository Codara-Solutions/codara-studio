// "[Image 1]" in the user's own chat message (shared/image-marks.ts): the
// chat that holds the pictures says what to draw. Elsewhere it stays text.

import { createContext, useContext, type ReactNode } from "react";
import { eachImageMark } from "@shared/image-marks";

export const ImageMarkContext = createContext<((number: number) => ReactNode) | null>(null);

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hName: string };
}

function markText(value: string): MdNode[] {
  const parts: MdNode[] = [];
  let last = 0;
  for (const match of eachImageMark(value)) {
    if (match.index! > last) parts.push({ type: "text", value: value.slice(last, match.index) });
    parts.push({ type: "imageMark", data: { hName: "mark" }, children: [{ type: "text", value: match[0] }] });
    last = match.index! + match[0].length;
  }
  if (last < value.length) parts.push({ type: "text", value: value.slice(last) });
  return parts;
}

function findMarks(node: MdNode): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child) => {
    if (child.type === "text" && child.value?.includes("[Image ")) return markText(child.value);
    findMarks(child);
    return [child];
  });
}

export function remarkImageMarks() {
  return (tree: MdNode) => findMarks(tree);
}

/** Before ":" or "(" Markdown would read a mark as a link and hide it. */
export function escapeImageMarks(text: string): string {
  return text.replace(/(\[Image \d+\])(?=[:(])/g, "$1\\");
}

export function ImageMark({ children }: { children?: ReactNode }) {
  const draw = useContext(ImageMarkContext);
  const number = Number(/\d+/.exec(String(children))?.[0]);
  return <>{draw?.(number) ?? children}</>;
}
