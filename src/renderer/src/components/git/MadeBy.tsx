import React from "react";
import { RuntimeMark, type BrandRuntime } from "../BrandMarks";
import "./tree/tree.css";

// Who made something, in words. An agent Studio knows gets its own small mark;
// a person never gets a picture: Studio's window loads none from outside
// (studio-csp.ts), and asking would tell GitHub what the user reads.

const MARKS: Readonly<Record<string, BrandRuntime>> = {
  claude: "claude",
  "claude code": "claude",
  codex: "codex",
  grok: "grok",
  pi: "pi",
  "oh my pi": "omp",
  antigravity: "antigravity",
};
const CO_AUTHOR = /^co-authored-by:\s*(claude|codex|grok|antigravity|gemini|copilot|cursor|cora|pi)\b/im;

/** The agent a commit names as its co-author, when it names one. */
export function commitAgent(body: string): string | null {
  const name = CO_AUTHOR.exec(body)?.[1];
  return name ? name[0].toUpperCase() + name.slice(1).toLowerCase() : null;
}

/** "Claude for Sam", or just the one that is known. */
export default function MadeBy({ agent, person }: { agent: string | null; person?: string | null }): React.ReactElement {
  const runtime = agent ? MARKS[agent.toLowerCase()] : undefined;
  return (
    <span className="scm-made-by">
      {runtime ? <RuntimeMark runtime={runtime} size={11} /> : null}
      <span className="scm-truncate">{[agent, person].filter(Boolean).join(" for ")}</span>
    </span>
  );
}
