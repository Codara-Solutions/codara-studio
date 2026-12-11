import type { HTMLAttributes, ReactNode } from "react";

import "./browser-pane.css";

// One quiet line under the browser pane's toolbar: a word for what it is, one
// line of plain text that ends in an ellipsis when the pane is narrow, and
// the line's own actions at the right. The pane's notices share it so they
// look alike.
export function PaneStrip({
  eyebrow,
  children,
  actions,
  ...rest
}: { eyebrow: string; children: ReactNode; actions?: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="bp-strip" {...rest}>
      <span className="spark-eyebrow bp-strip__eyebrow">{eyebrow}</span>
      <span className="bp-strip__text" title={typeof children === "string" ? children : undefined}>
        {children}
      </span>
      {actions}
    </div>
  );
}
