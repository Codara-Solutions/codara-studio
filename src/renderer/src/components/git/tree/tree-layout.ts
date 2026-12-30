import type { GitLogRow } from "@shared/types";

// The Source Control tree as plain data (DESIGN.md, "Source Control"): which
// rows show, the lane each sits in and the lines between them. Pure, so
// scripts/test-source-tree-layout.cjs runs it without the app. The component
// measures the rows and turns each line into a curve.

export interface TreeCheckout {
  id: string;
  /** null: its HEAD is detached. */
  branch: string | null;
  own: boolean;
  /** Nothing to show for it: no agent and no change. On main it then draws no row. */
  idle?: boolean;
}

export interface TreeInput {
  rows: readonly GitLogRow[];
  /** The repository's main branch when GitHub or git named it. */
  defaultBranch?: string | null;
  headBranch?: string | null;
  /** The branch Pull reads from, such as "origin/main". */
  upstream?: string | null;
  checkouts: readonly TreeCheckout[];
  /** Branches that landed another way than a merge commit (a squash). */
  landed?: ReadonlySet<string>;
  /** How much a branch needs the user, lowest first; branches left out are quiet. */
  needs?: ReadonlyMap<string, number>;
  /** Main's commits shown before "Show more". */
  limit: number;
  /** Folds the user opened, by row key. */
  opened: ReadonlySet<string>;
  /** Draw the row for work that is not committed yet; "trunk": only when HEAD's branch has no row of its own. */
  changes: boolean | "trunk";
}

export interface TreeTip {
  key: string;
  branch: string | null;
  /** The full name when only the remote has it, or has it elsewhere. */
  remote: string | null;
  checkoutId: string | null;
  hash: string | null;
}

/** What a line belongs to: "main", an open branch's key, or "loop:<n>" for a merged one. */
export type TreeLineOwner = string;

export type TreeRow =
  | { kind: "changes"; key: "changes"; lane: number; line: TreeLineOwner }
  | { kind: "tip"; key: string; lane: number; line: TreeLineOwner; tip: TreeTip; commit: GitLogRow | null; hollow: boolean; here: boolean }
  | { kind: "commit"; key: string; lane: number; line: TreeLineOwner; commit: GitLogRow; hollow: boolean; here: boolean }
  | { kind: "fold"; key: string; lane: number; line: TreeLineOwner; count: number; hollow: boolean }
  | { kind: "more"; key: "more"; tips: TreeTip[] };

export interface TreeLine {
  /** Row keys; null runs on to the bottom, where older commits are not drawn. */
  from: string;
  to: string | null;
  fromLane: number;
  toLane: number;
  shape: "straight" | "branch" | "merge";
  line: TreeLineOwner;
  hollow: boolean;
  /** Not committed yet. */
  dashed: boolean;
}

export interface TreeLayout {
  rows: TreeRow[];
  lines: TreeLine[];
  /** The highest lane used; 0 is main alone. */
  lanes: number;
  /** Main has older commits than the ones shown. */
  more: boolean;
  /** The main branch's name. */
  trunk: string | null;
  /** The commits HEAD has. */
  mine: ReadonlySet<string>;
}

/** Open branches drawn at once; the rest wait under one row. */
export const MAX_TIPS = 3;
const MAX_LANE = 4;
/** A branch shows this many commits under its tip before it folds them. */
const BRANCH_COMMITS = 2;
/** The same for the new commits Pull brings. */
const NEW_COMMITS = 5;
const NEW_COMMITS_FOLDED = 3;
const QUIET = 100;

const COMMON_TRUNKS = ["main", "master", "trunk", "develop"];

/** "origin/feat/x" is feat/x on the remote "origin". */
export function remoteShortName(ref: string): string {
  return ref.slice(ref.indexOf("/") + 1);
}

interface Block {
  tip: TreeTip;
  chain: string[];
  /** Other branches that end on a commit of this one. */
  mid: Map<string, TreeTip>;
  base: string | null;
  rows: TreeRow[];
}

export function layoutTree(input: TreeInput): TreeLayout {
  const commits = new Map<string, GitLogRow>();
  const order = new Map<string, number>();
  const local = new Map<string, string>();
  const remote = new Map<string, string>();
  let head: string | null = null;
  let remoteHead: string | null = null;
  for (const row of input.rows) {
    if (!row.hash) continue;
    order.set(row.hash, commits.size);
    commits.set(row.hash, row);
    if (row.isHead) head = row.hash;
    for (const ref of row.refs ?? []) {
      const kind = row.refKinds?.[ref];
      if (kind === "tag") continue;
      if (kind !== "remote") local.set(ref, row.hash);
      else if (!ref.endsWith("/HEAD")) remote.set(ref, row.hash);
      else remoteHead = (row.refs ?? []).find((other) => other !== ref && row.refKinds?.[other] === "remote") ?? remoteHead;
    }
  }

  const parents = (hash: string): string[] => commits.get(hash)?.parentHashes ?? [];
  const reach = new Map<string, Set<string>>();
  const ancestors = (hash: string): Set<string> => {
    const known = reach.get(hash);
    if (known) return known;
    const seen = new Set<string>();
    const stack = [hash];
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next) || !commits.has(next)) continue;
      seen.add(next);
      stack.push(...parents(next));
    }
    reach.set(hash, seen);
    return seen;
  };

  const remotesOf = (name: string): string[] =>
    [...remote.keys()].filter((ref) => remoteShortName(ref) === name).sort((a, b) => Number(b.startsWith("origin/")) - Number(a.startsWith("origin/")));
  const known = (name: string | null | undefined): name is string => Boolean(name) && (local.has(name!) || remotesOf(name!).length > 0);
  const trunk =
    [input.defaultBranch, remoteHead ? remoteShortName(remoteHead) : null, ...COMMON_TRUNKS, input.headBranch].find(known) ?? null;
  let trunkTip = head ?? commits.keys().next().value ?? null;
  if (trunk) {
    const mine = local.get(trunk);
    const theirs = remote.get(remotesOf(trunk)[0] ?? "");
    // Apart from each other, the shared one is main and the local one a branch of it.
    trunkTip = mine && (!theirs || ancestors(mine).has(theirs)) ? mine : (theirs ?? mine ?? trunkTip);
  }
  const landed = trunkTip ? ancestors(trunkTip) : new Set<string>();
  const upstreamHash = input.upstream ? remote.get(input.upstream) : undefined;
  const mine = head ? ancestors(head) : new Set<string>();
  const incoming = upstreamHash ? ancestors(upstreamHash) : new Set<string>();
  const isHollow = (hash: string): boolean => incoming.has(hash) && !mine.has(hash);

  const chainFrom = (start: string, stop: (hash: string) => boolean): { chain: string[]; base: string | null } => {
    const chain: string[] = [];
    let at: string | undefined = start;
    while (at && commits.has(at) && !stop(at)) {
      chain.push(at);
      at = parents(at)[0];
    }
    return { chain, base: at && commits.has(at) ? at : null };
  };
  const trunkChain = trunkTip ? chainFrom(trunkTip, () => false).chain : [];
  const trunkAt = new Map(trunkChain.map((hash, index) => [hash, index]));

  const { drawn, waiting } = pickTips();
  const claimed = new Map<string, Block>();
  const blocks: Block[] = [];
  for (const tip of drawn) {
    const holder = tip.hash ? claimed.get(tip.hash) : undefined;
    if (holder && tip.hash && holder.chain[0] !== tip.hash && !holder.mid.has(tip.hash)) {
      holder.mid.set(tip.hash, tip);
      continue;
    }
    const { chain, base } = tip.hash ? chainFrom(tip.hash, (hash) => landed.has(hash) || claimed.has(hash)) : { chain: [], base: null };
    const block: Block = { tip, chain, mid: new Map(), base, rows: [] };
    // Built on another open branch: it has to sit above the commit it left.
    const under = base ? claimed.get(base) : undefined;
    if (under) blocks.splice(blocks.indexOf(under), 0, block);
    else blocks.push(block);
    for (const hash of chain) claimed.set(hash, block);
  }

  const hereTip = drawn.find((tip) => tip.checkoutId !== null && input.checkouts.some((item) => item.own && item.id === tip.checkoutId));
  // On a branch of your own its tip carries the mark, even with no commit yet.
  const isHere = (hash: string): boolean => hash === head && !hereTip;
  const rowKeyOf = new Map<string, string>();
  const rows: TreeRow[] = [];
  const lines: TreeLine[] = [];
  const pending: { from: string; line: TreeLineOwner; base: string | null; block?: Block; loop?: { lane: number } }[] = [];

  for (const block of blocks) {
    const line = block.tip.key;
    const own = block.chain[0] ?? null;
    block.rows.push({
      kind: "tip", key: line, lane: 0, line, tip: block.tip,
      commit: own ? commits.get(own)! : null,
      hollow: own !== null && isHollow(own),
      here: hereTip ? block.tip === hereTip : own !== null && own === head,
    });
    if (own) rowKeyOf.set(own, line);
    foldable(block.chain.slice(1), BRANCH_COMMITS, 0, line, (hash) => hash === head || block.mid.has(hash)).forEach((row) => {
      const mid = row.kind === "commit" ? block.mid.get(row.key) : undefined;
      if (mid && row.kind === "commit") {
        rowKeyOf.set(row.key, mid.key);
        block.rows.push({ kind: "tip", key: mid.key, lane: 0, line, tip: mid, commit: row.commit, hollow: row.hollow, here: mid === hereTip });
      } else block.rows.push(row);
    });
    rows.push(...block.rows);
    pending.push({ from: block.rows[block.rows.length - 1].key, line, base: block.base ?? null, block });
  }
  if (waiting.length) rows.push({ kind: "more", key: "more", tips: waiting });

  const loopLanes = Math.min(2, MAX_LANE - blocks.length);
  const loops: { lane: number; start: number; end: number }[] = [];
  const looped = new Set<string>();
  const trunkRows = trunkSection();
  let previous: (typeof trunkRows)[number] | null = null;
  let loopCount = 0;
  for (const row of trunkRows) {
    // Down to the last commit Pull brings, the line above it is not here yet either.
    if (previous) lines.push(straight(previous.key, row.key, 0, "main", previous.hollow));
    previous = row;
    rows.push(row);
    if (row.kind !== "commit") continue;
    const start = trunkAt.get(row.key)!;
    for (const parent of parents(row.key).slice(1)) {
      const { chain, base } = chainFrom(parent, (hash) => trunkAt.has(hash) || looped.has(hash) || claimed.has(hash));
      if (!chain.length) continue;
      const end = base ? (trunkAt.get(base) ?? trunkChain.length) : trunkChain.length;
      let lane = 1;
      while (loops.some((loop) => loop.lane === lane && loop.start < end && start < loop.end)) lane++;
      if (lane > loopLanes) continue;
      loops.push({ lane, start, end });
      const line = `loop:${loopCount++}`;
      for (const hash of chain) looped.add(hash);
      const section = foldable(chain, BRANCH_COMMITS, lane, line, (hash) => hash === head);
      rows.push(...section);
      lines.push({ from: row.key, to: section[0].key, fromLane: 0, toLane: lane, shape: "merge", line, hollow: isHollow(chain[0]), dashed: false });
      section.slice(1).forEach((item, index) => lines.push(straight(section[index].key, item.key, lane, line, section[index].hollow)));
      pending.push({ from: section[section.length - 1].key, line, base, loop: { lane } });
    }
  }
  const last = trunkChain[trunkChain.length - 1];
  const shownLast = previous && trunkRows.length > 0 ? trunkRows[trunkRows.length - 1] : null;
  const more = shownLast !== null && rowKeyOf.get(last) !== shownLast.key;
  if (shownLast && (more || parents(last).length > 0)) lines.push({ ...straight(shownLast.key, "", 0, "main", false), to: null });

  // A line ends on the first row at or below the commit it left.
  const indexOf = new Map(rows.map((row, index) => [row.key as string, index]));
  const landing = (base: string | null, after: number): string | null => {
    let at: string | undefined = base ?? undefined;
    while (at && commits.has(at)) {
      const key = rowKeyOf.get(at);
      if (key && indexOf.get(key)! > after) return key;
      at = parents(at)[0];
    }
    return null;
  };
  const spans: { lane: number; from: number; to: number }[] = [];
  const ends = pending.map((item) => ({ ...item, to: landing(item.base, indexOf.get(item.from)!) }));
  for (const item of ends) {
    if (!item.loop) continue;
    const merge = lines.find((line) => line.shape === "merge" && line.line === item.line)!;
    spans.push({ lane: item.loop.lane, from: indexOf.get(merge.from)!, to: item.to ? indexOf.get(item.to)! : rows.length });
  }
  // Innermost first: the branch that left main last. Each next one sits
  // outside every line it passes, so no two lines cross.
  const byBase = ends
    .filter((item) => item.block)
    .sort((a, b) => (a.to ? indexOf.get(a.to)! : rows.length) - (b.to ? indexOf.get(b.to)! : rows.length));
  for (const item of byBase) {
    const from = indexOf.get(item.block!.rows[0].key)!;
    const to = item.to ? indexOf.get(item.to)! : rows.length;
    const lane = 1 + Math.max(0, ...spans.filter((span) => span.from < to && from < span.to).map((span) => span.lane));
    spans.push({ lane, from, to });
    item.block!.rows.forEach((row, index, all) => {
      if (row.kind === "more" || row.kind === "changes") return;
      row.lane = lane;
      if (index > 0) lines.push(straight(all[index - 1].key, row.key, lane, item.line, "hollow" in all[index - 1] && (all[index - 1] as typeof row).hollow));
    });
  }
  const laneOf = (key: string | null): number => {
    const row = key === null ? undefined : rows[indexOf.get(key)!];
    return row && "lane" in row ? row.lane : 0;
  };
  for (const item of ends) {
    const lane = laneOf(item.from);
    lines.push({
      from: item.from, to: item.to, fromLane: lane, toLane: item.to ? laneOf(item.to) : lane,
      shape: item.to ? "branch" : "straight", line: item.line, hollow: false, dashed: false,
    });
  }

  if (input.changes === true || (input.changes === "trunk" && !hereTip)) {
    const here = rows.find((row) => (row.kind === "tip" || row.kind === "commit") && row.here);
    const lane = laneOf(here?.key ?? null);
    // Joined to HEAD only when nothing else of its lane sits between them.
    const joined = here && (here.kind === "tip" ? rows[0] === here : trunkRows[0] === here);
    const line = here && "line" in here ? here.line : "main";
    rows.unshift({ kind: "changes", key: "changes", lane, line });
    if (joined) lines.push({ ...straight("changes", here.key, lane, line, false), dashed: true });
  }

  return { rows, lines, lanes: Math.max(0, ...rows.map((row) => ("lane" in row ? row.lane : 0))), more, trunk, mine };

  function straight(from: string, to: string, lane: number, line: TreeLineOwner, hollow: boolean): TreeLine {
    return { from, to, fromLane: lane, toLane: lane, shape: "straight", line, hollow, dashed: false };
  }

  function commitRow(hash: string, lane: number, line: TreeLineOwner): Extract<TreeRow, { kind: "commit" }> {
    rowKeyOf.set(hash, hash);
    return { kind: "commit", key: hash, lane, line, commit: commits.get(hash)!, hollow: isHollow(hash), here: isHere(hash) };
  }

  /** `hashes` as rows; more than `most` become one row, but never one to `keep`. */
  function foldable(
    hashes: string[],
    most: number,
    lane: number,
    line: TreeLineOwner,
    keep: (hash: string) => boolean,
  ): Extract<TreeRow, { kind: "commit" | "fold" }>[] {
    const out: Extract<TreeRow, { kind: "commit" | "fold" }>[] = [];
    let run: string[] = [];
    const flush = () => {
      const key = `fold:${run[0]}`;
      if (run.length < 2 || input.opened.has(key)) out.push(...run.map((hash) => commitRow(hash, lane, line)));
      else {
        for (const hash of run) rowKeyOf.set(hash, key);
        out.push({ kind: "fold", key, lane, line, count: run.length, hollow: run.every(isHollow) });
      }
      run = [];
    };
    hashes.forEach((hash, index) => {
      if (hashes.length > most && !keep(hash) && !(line.startsWith("loop:") && index === 0)) run.push(hash);
      else {
        flush();
        out.push(commitRow(hash, lane, line));
      }
    });
    flush();
    return out;
  }

  function trunkSection(): Extract<TreeRow, { kind: "commit" | "fold" }>[] {
    const fresh = trunkChain.findIndex((hash) => !isHollow(hash));
    const count = fresh < 0 ? trunkChain.length : fresh;
    const top = trunkChain.slice(0, count);
    const out =
      count > NEW_COMMITS
        ? [
            ...top.slice(0, NEW_COMMITS_FOLDED).map((hash) => commitRow(hash, 0, "main")),
            ...foldable(top.slice(NEW_COMMITS_FOLDED), 0, 0, "main", () => false),
          ]
        : top.map((hash) => commitRow(hash, 0, "main"));
    const shown = trunkChain.slice(count, count + input.limit);
    out.push(...shown.map((hash) => commitRow(hash, 0, "main")));
    // HEAD further down than the list goes is still marked.
    const at = head && !hereTip ? (trunkAt.get(head) ?? -1) : -1;
    if (at >= count + input.limit) {
      out.push(...foldable(trunkChain.slice(count + input.limit, at), 0, 0, "main", () => false), commitRow(trunkChain[at], 0, "main"));
    }
    return out;
  }

  function pickTips(): { drawn: TreeTip[]; waiting: TreeTip[] } {
    const tips: TreeTip[] = [];
    const checkoutOf = new Map(input.checkouts.flatMap((item) => (item.branch ? [[item.branch, item] as const] : [])));
    const names = new Set([...local.keys(), ...[...remote.keys()].map(remoteShortName), ...checkoutOf.keys()]);
    for (const name of names) {
      const checkout = checkoutOf.get(name);
      const mineAt = local.get(name) ?? null;
      const refs = remotesOf(name);
      const theirs = refs[0] ?? null;
      const theirsAt = theirs ? remote.get(theirs)! : null;
      const apart = Boolean(mineAt && theirsAt && !ancestors(mineAt).has(theirsAt) && !ancestors(theirsAt).has(mineAt));
      const hash = mineAt && theirsAt && !apart ? (ancestors(mineAt).has(theirsAt) ? mineAt : theirsAt) : (mineAt ?? theirsAt);
      const open = hash !== null && !landed.has(hash);
      if (name === trunk && !apart && (checkout?.own || checkout?.idle)) continue;
      if (open ? !(input.landed?.has(name) && !checkout) : checkout) {
        tips.push({ key: `branch:${name}`, branch: name, remote: mineAt ? null : theirs, checkoutId: checkout?.id ?? null, hash });
      }
      if (apart && theirsAt && !landed.has(theirsAt)) {
        tips.push({ key: `branch:${theirs}`, branch: name, remote: theirs, checkoutId: null, hash: theirsAt });
      }
    }
    for (const item of input.checkouts) {
      if (item.branch) continue;
      if (!item.own) tips.push({ key: `checkout:${item.id}`, branch: null, remote: null, checkoutId: item.id, hash: null });
      else if (head && !trunkAt.has(head)) tips.push({ key: `checkout:${item.id}`, branch: null, remote: null, checkoutId: item.id, hash: head });
    }
    const isOwn = (tip: TreeTip): boolean => input.checkouts.some((item) => item.own && item.id === tip.checkoutId);
    const need = (tip: TreeTip): number => (tip.branch && !(tip.remote && local.has(tip.branch)) ? input.needs?.get(tip.branch) : undefined) ?? QUIET;
    const place = (tip: TreeTip): number => (tip.hash ? order.get(tip.hash)! : commits.size);
    // Uncommitted work hangs off HEAD's branch, so that one comes first then.
    const front = (tip: TreeTip): number => (input.changes === true && isOwn(tip) ? 0 : 1);
    tips.sort((a, b) => front(a) - front(b) || need(a) - need(b) || Number(isOwn(b)) - Number(isOwn(a)) || place(a) - place(b));
    // An old branch nobody works on would cost a lane for nothing.
    const oldest = trunkChain[Math.min(trunkChain.length, input.limit) - 1];
    const recent = oldest ? order.get(oldest)! : commits.size;
    const eligible = (tip: TreeTip): boolean => isOwn(tip) || need(tip) < QUIET || tip.checkoutId !== null || place(tip) <= recent;
    const chosen = new Set(tips.filter(isOwn));
    for (const tip of tips) if (chosen.size < MAX_TIPS && eligible(tip)) chosen.add(tip);
    return { drawn: tips.filter((tip) => chosen.has(tip)), waiting: tips.filter((tip) => !chosen.has(tip)) };
  }
}
