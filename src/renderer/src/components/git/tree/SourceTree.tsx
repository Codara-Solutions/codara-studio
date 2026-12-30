import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { GitLogRow } from "@shared/types";
import { isHeldActivation } from "../../../lib/listKeyboard";
import { shortenRelative } from "../git-ui";
import { useRovingRows } from "../row-focus";
import { tipLine, tipTitle, type BranchTip } from "./branch-tips";
import type { BranchTone } from "./branch-state";
import { laneX, linePath, textInset } from "./tree-path";
import type { TreeLayout, TreeLine, TreeRow, TreeTip } from "./tree-layout";
import "./tree.css";

// The Source Control tree (DESIGN.md, "Source Control"): main on the left,
// the open branches growing from it and the merged ones as loops. The rows are
// ordinary HTML; one picture behind them, drawn from the rows' measured
// heights, carries every line, so a row that unfolds only stretches it.

// Grey unless it matters: red for what failed, the accent for an agent at work.
// The row's words say the same, so no state is told by colour alone.
const BRANCH = "color-mix(in oklab, var(--ink) 34%, var(--panel))";
const MAIN = "color-mix(in oklab, var(--ink) 55%, var(--panel))";
const TONES: Record<BranchTone, string> = {
  bad: "var(--danger)",
  ok: "var(--ink)",
  work: "var(--accent)",
  wait: "var(--ink)",
  quiet: BRANCH,
};

export interface TreeChanges {
  title: string;
  /** The agent at work in this checkout, when its branch has no row to say it. */
  line: string | null;
  tone: BranchTone;
  live: boolean;
  open: boolean;
  onToggle: () => void;
  detail: React.ReactNode;
}

/** Right click, or the Menu key. */
type OnMenu = (commit: GitLogRow, x: number, y: number) => void;

interface Props {
  layout: TreeLayout;
  /** By tip key. */
  tips: ReadonlyMap<string, BranchTip>;
  changes: TreeChanges | null;
  openKey: string | null;
  onOpen: (key: string) => void;
  opened: ReadonlySet<string>;
  /** Folds, and "more" for the branches without a line of their own. */
  onFold: (key: string) => void;
  onMore: () => void;
  highlightHash: string | null;
  tipDetail: (tip: TreeTip, commit: GitLogRow | null) => React.ReactNode;
  commitDetail: (commit: GitLogRow) => React.ReactNode;
  onMenu: OnMenu;
  children?: React.ReactNode;
}

export default function SourceTree({
  layout,
  tips,
  changes,
  openKey,
  onOpen,
  opened,
  onFold,
  onMore,
  highlightHash,
  tipDetail,
  commitDetail,
  onMenu,
  children,
}: Props): React.ReactElement {
  const moreOpen = opened.has("more");
  const keys = useMemo(
    () => layout.rows.flatMap((row) => (row.kind === "more" && moreOpen ? [row.key, ...row.tips.map((tip) => tip.key)] : [row.key])),
    [layout, moreOpen],
  );
  const { tabKey, listProps } = useRovingRows(keys, openKey);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const [size, setSize] = useState(0);
  const listRef = listProps.ref;

  const measure = useCallback(() => {
    const list = listRef.current;
    // Behind another tab there is nothing to measure; the observer says when it is back.
    if (!list || list.offsetHeight === 0) return;
    const next = new Map<string, number>();
    for (const row of list.querySelectorAll<HTMLElement>("[data-tree-row]")) {
      next.set(row.dataset.treeRow!, row.offsetTop + (row.classList.contains("is-tip") ? 14 : 13));
    }
    setHeights((prev) => (prev.size === next.size && [...next].every(([key, at]) => prev.get(key) === at) ? prev : next));
    setSize(list.offsetHeight);
  }, [listRef]);
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    // A detail that finished loading moves the rows below it: the lines follow
    // in the same frame.
    const observer = new ResizeObserver(() => flushSync(measure));
    observer.observe(list);
    return () => observer.disconnect();
  }, [listRef, measure]);

  const inset = textInset(layout.lanes);
  const rowProps = { onOpen, onMenu };

  return (
    <div
      {...listProps}
      role="list"
      aria-label="Branches and history"
      className="tree"
      data-testid="source-tree"
      style={{ ["--tree-inset" as string]: `${inset}px` }}
    >
      <Graph layout={layout} tips={tips} changes={changes} heights={heights} width={inset} height={size} />
      {layout.rows.map((row) => {
        if (row.kind === "changes") {
          return changes ? <ChangesRow key={row.key} changes={changes} tabbable={tabKey === row.key} /> : null;
        }
        if (row.kind === "more") {
          const need = row.tips.filter((tip) => {
            const action = tips.get(tip.key)?.state.action;
            return action !== null && action !== undefined;
          }).length;
          return (
            <React.Fragment key={row.key}>
              <SmallRow
                rowKey={row.key}
                tabbable={tabKey === row.key}
                open={moreOpen}
                text={`${row.tips.length} more branch${row.tips.length === 1 ? "" : "es"}${need ? `, ${need} need${need === 1 ? "s" : ""} you` : ""}`}
                onToggle={onFold}
              />
              {moreOpen
                ? row.tips.map((tip) => (
                    <TipRow
                      key={tip.key}
                      rowKey={tip.key}
                      tip={tip}
                      commit={null}
                      info={tips.get(tip.key)}
                      here={false}
                      hollow={false}
                      open={openKey === tip.key}
                      tabbable={tabKey === tip.key}
                      detail={openKey === tip.key ? tipDetail(tip, null) : null}
                      {...rowProps}
                    />
                  ))
                : null}
            </React.Fragment>
          );
        }
        if (row.kind === "fold") {
          return (
            <SmallRow
              key={row.key}
              rowKey={row.key}
              tabbable={tabKey === row.key}
              open={false}
              text={`${row.count} more ${row.hollow ? "new changes" : "changes"}`}
              onToggle={onFold}
            />
          );
        }
        const open = openKey === row.key;
        return row.kind === "tip" ? (
          <TipRow
            key={row.key}
            rowKey={row.key}
            tip={row.tip}
            commit={row.commit}
            info={tips.get(row.key)}
            here={row.here}
            hollow={row.hollow}
            open={open}
            tabbable={tabKey === row.key}
            detail={open ? tipDetail(row.tip, row.commit) : null}
            {...rowProps}
          />
        ) : (
          <CommitRow
            key={row.key}
            row={row}
            open={open}
            tabbable={tabKey === row.key}
            flash={highlightHash === row.key}
            detail={open ? commitDetail(row.commit) : null}
            onOpen={onOpen}
            onMenu={onMenu}
          />
        );
      })}
      {layout.more ? (
        <button type="button" className="tree-link tree-more" data-testid="tree-show-more" onClick={onMore}>
          Show more
        </button>
      ) : null}
      {children}
    </div>
  );
}

const Graph = React.memo(function Graph({
  layout,
  tips,
  changes,
  heights,
  width,
  height,
}: {
  layout: TreeLayout;
  tips: ReadonlyMap<string, BranchTip>;
  changes: Pick<TreeChanges, "tone" | "live"> | null;
  heights: ReadonlyMap<string, number>;
  width: number;
  height: number;
}) {
  const colorOf = (owner: string): string => (owner === "main" ? MAIN : BRANCH);
  const path = (line: TreeLine): string | null => {
    const from = heights.get(line.from);
    const to = line.to === null ? height - 6 : heights.get(line.to);
    return from === undefined || to === undefined || to <= from ? null : linePath(line, from, to);
  };
  return (
    <svg className="tree-graph" width={width} height={height} aria-hidden="true">
      {layout.lines.map((line) => {
        const d = path(line);
        return d ? (
          <path
            key={`${line.from}>${line.to ?? ""}>${line.line}`}
            d={d}
            fill="none"
            stroke={colorOf(line.line)}
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeDasharray={line.dashed ? "1 5" : undefined}
            opacity={line.hollow ? 0.45 : line.to === null ? 0.35 : 1}
          />
        ) : null;
      })}
      {layout.rows.map((row) => {
        const y = row.kind === "more" ? undefined : heights.get(row.key);
        if (y === undefined || row.kind === "more") return null;
        if (row.kind === "fold") return <circle key={row.key} cx={laneX(row.lane)} cy={y} r={2} fill={colorOf(row.line)} />;
        const info = row.kind === "tip" ? tips.get(row.key) : undefined;
        const color = row.kind === "changes" ? (changes?.live || changes?.tone === "bad" ? TONES[changes.tone] : colorOf(row.line)) : info ? TONES[info.state.tone] : colorOf(row.line);
        const hollow = row.kind === "changes" || row.hollow;
        const big = row.kind === "tip" || (row.kind === "commit" && row.here);
        return (
          <circle
            key={row.key}
            cx={laneX(row.lane)}
            cy={y}
            r={big ? 5 : 3.5}
            fill={hollow ? "var(--panel)" : color}
            stroke={hollow ? color : "var(--panel)"}
            strokeWidth={2}
            data-live={(row.kind === "changes" ? changes?.live : info?.state.live) || undefined}
          />
        );
      })}
    </svg>
  );
});

/** Enter held down must not fold and unfold the row over and over. */
function stopHeldKey(event: React.KeyboardEvent): void {
  if (isHeldActivation(event)) event.preventDefault();
}

/** Unfolds on a click; a double-click's second one would fold it again. */
function onSingleClick(act: () => void): (event: React.MouseEvent) => void {
  return (event) => {
    if (event.detail < 2) act();
  };
}

const ChangesRow = ({ changes, tabbable }: { changes: TreeChanges; tabbable: boolean }): React.ReactElement => (
  <div role="listitem">
    <div className={changes.line ? "tree-row is-tip" : "tree-row"} data-tree-row="changes" data-testid="source-changes" data-open={changes.open || undefined}>
      <button
        type="button"
        className="tree-open"
        data-scm-row="changes"
        tabIndex={tabbable ? 0 : -1}
        aria-expanded={changes.open}
        onKeyDown={stopHeldKey}
        onClick={onSingleClick(changes.onToggle)}
      >
        <span className="tree-title" style={{ color: "var(--ink)" }}>{changes.title}</span>
        {changes.line ? <span className="tree-sub">{changes.line}</span> : null}
      </button>
    </div>
    {changes.open ? changes.detail : null}
  </div>
);

const SmallRow = React.memo(function SmallRow({
  rowKey,
  tabbable,
  open,
  text,
  onToggle,
}: {
  rowKey: string;
  tabbable: boolean;
  open: boolean;
  text: string;
  onToggle: (key: string) => void;
}) {
  return (
    <div role="listitem">
      <div className="tree-row" data-tree-row={rowKey} data-testid={rowKey === "more" ? "tree-more-branches" : "tree-fold"}>
        <button
          type="button"
          className="tree-open"
          data-scm-row={rowKey}
          tabIndex={tabbable ? 0 : -1}
          aria-expanded={open}
          onKeyDown={stopHeldKey}
          onClick={onSingleClick(() => onToggle(rowKey))}
        >
          <span className="tree-title" style={{ color: "var(--muted)" }}>{text}</span>
        </button>
      </div>
    </div>
  );
});

interface RowProps {
  rowKey: string;
  tip: TreeTip;
  commit: GitLogRow | null;
  info: BranchTip | undefined;
  here: boolean;
  hollow: boolean;
  open: boolean;
  tabbable: boolean;
  detail: React.ReactNode;
  onOpen: (key: string) => void;
  onMenu: OnMenu;
}

const TipRow = React.memo(function TipRow({
  rowKey,
  tip,
  commit,
  info,
  here,
  hollow,
  open,
  tabbable,
  detail,
  onOpen,
  onMenu,
}: RowProps) {
  const rootRef = useKeepInView(open);
  if (!info) return null;
  const title = tipTitle(tip, info, commit?.subject);
  const { state, lane } = info;
  return (
    <div role="listitem" ref={rootRef}>
      <div
        className="tree-row is-tip"
        data-tree-row={rowKey}
        data-testid="source-lane"
        data-lane-branch={tip.branch ?? "detached HEAD"}
        data-own={here || undefined}
        data-tone={state.tone}
        data-open={open || undefined}
        onContextMenu={menuOf(commit, onMenu)}
      >
        <button
          type="button"
          className="tree-open"
          data-scm-row={rowKey}
          data-testid="source-lane-row"
          tabIndex={tabbable ? 0 : -1}
          aria-expanded={open}
          title={tip.remote ?? tip.branch ?? lane?.path}
          onKeyDown={stopHeldKey}
          onClick={onSingleClick(() => onOpen(rowKey))}
        >
          <span className="tree-title">{title}</span>
          <span className="tree-sub" data-tone={state.tone}>{tipLine(tip, info, commit?.relativeDate, title)}</span>
          {here ? <span className="spark-sr-only">You are here</span> : null}
          {hollow ? <span className="spark-sr-only">Not pulled yet</span> : null}
        </button>
        {here ? <span className="tree-here" aria-hidden="true">You</span> : null}
      </div>
      {detail}
    </div>
  );
});

const CommitRow = React.memo(function CommitRow({
  row,
  open,
  tabbable,
  flash,
  detail,
  onOpen,
  onMenu,
}: {
  row: Extract<TreeRow, { kind: "commit" }>;
  open: boolean;
  tabbable: boolean;
  flash: boolean;
  detail: React.ReactNode;
  onOpen: (key: string) => void;
  onMenu: OnMenu;
}) {
  const { commit } = row;
  const rootRef = useKeepInView(open);
  const tags = (commit.refs ?? []).filter((ref) => commit.refKinds?.[ref] === "tag");
  return (
    <div role="listitem" ref={rootRef}>
      <div
        className="tree-row"
        data-tree-row={row.key}
        data-main={row.line === "main" || undefined}
        data-hollow={row.hollow || undefined}
        data-here={row.here || undefined}
        data-flash={flash || undefined}
        data-open={open || undefined}
        onContextMenu={menuOf(commit, onMenu)}
      >
        <button
          type="button"
          className="tree-open"
          data-scm-row={row.key}
          data-testid="commit-row"
          data-commit-hash={row.key}
          tabIndex={tabbable ? 0 : -1}
          aria-expanded={open}
          title={`${commit.shortHash} · ${commit.author ?? ""} · ${commit.relativeDate ?? ""}\n${commit.subject ?? ""}`}
          onKeyDown={stopHeldKey}
          onClick={onSingleClick(() => onOpen(row.key))}
        >
          <span className="tree-title">{commit.subject || "(no message)"}</span>
          {row.here ? <span className="spark-sr-only">You are here</span> : null}
          {row.hollow ? <span className="spark-sr-only">Not pulled yet</span> : null}
        </button>
        {tags.length ? <span className="tree-tag" title={tags.join(", ")}>{tags[0]}</span> : null}
        {row.here ? <span className="tree-here" aria-hidden="true">You</span> : null}
        <span className="tree-side" title={commit.relativeDate}>{shortenRelative(commit.relativeDate ?? "")}</span>
      </div>
      {detail}
    </div>
  );
});

function menuOf(commit: GitLogRow | null, onMenu: OnMenu): ((event: React.MouseEvent) => void) | undefined {
  if (!commit) return undefined;
  return (event) => {
    event.preventDefault();
    event.stopPropagation();
    onMenu(commit, event.clientX, event.clientY);
  };
}

/** A row unfolded near the bottom of a short panel would keep its buttons below the fold. */
function useKeepInView(open: boolean): React.RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);
  const was = useRef(open);
  useLayoutEffect(() => {
    if (open && !was.current) ref.current?.scrollIntoView({ block: "nearest" });
    was.current = open;
  }, [open]);
  return ref;
}
