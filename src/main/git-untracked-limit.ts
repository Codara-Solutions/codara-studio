import type { GitUntrackedFolder, GitUntrackedNotListed } from "@shared/types";

// Bounds the untracked files a status read lists. Studio asks git for every
// untracked file (--untracked-files=all), so a repository holding a large
// generated or data folder returns hundreds of thousands of them: sorting,
// sending and rendering that list on each refresh stalls the main process
// and the window. Above the limit the biggest folders are counted instead of
// listed, so the files people are working on stay visible and the rest is
// reported by folder rather than silently dropped.

export const MAX_LISTED_UNTRACKED = 1_000;

// Few folders explain a huge list in practice (one data or build folder);
// past this many the remainder is listed up to the limit, in git's order.
const MAX_FOLDERS_COUNTED = 8;

// How many folders the summary names; the count covers all of them.
const MAX_FOLDERS_NAMED = 8;

interface DirNode {
  path: string;
  parent: DirNode | null;
  children: DirNode[];
  // Untracked files directly in this folder.
  files: number;
  // Untracked files below this folder that are not yet counted out.
  live: number;
  hidden: boolean;
  // Whether this folder or one above it is counted out, once known.
  inHidden?: boolean;
}

export interface LimitedUntracked {
  listed: string[];
  notListed?: GitUntrackedNotListed;
}

// The folder holding an entry, with its trailing slash ("" at the root).
// Git reports a nested repository as one "dir/" entry; its folder is the
// one around it.
function folderOf(path: string): string {
  const slash = path.lastIndexOf("/", path.length - 2);
  return slash < 0 ? "" : path.slice(0, slash + 1);
}

export function limitUntracked(paths: string[], max = MAX_LISTED_UNTRACKED): LimitedUntracked {
  if (paths.length <= max) return { listed: paths };

  const newNode = (path: string, parent: DirNode | null): DirNode => ({
    path,
    parent,
    children: [],
    files: 0,
    live: 0,
    hidden: false,
  });
  const root = newNode("", null);
  const nodes = new Map<string, DirNode>([["", root]]);
  const nodeFor = (path: string): DirNode => {
    let node = nodes.get(path);
    if (node) return node;
    const parent = nodeFor(folderOf(path));
    node = newNode(path, parent);
    parent.children.push(node);
    nodes.set(path, node);
    return node;
  };

  // Git lists files folder by folder, so most files share the previous
  // one's folder and skip the map; the climb to the root runs per folder.
  const folderOfPath: DirNode[] = new Array(paths.length);
  let last = root;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const end = path.lastIndexOf("/", path.length - 2) + 1;
    if (end !== last.path.length || !path.startsWith(last.path)) last = nodeFor(path.slice(0, end));
    last.files++;
    folderOfPath[i] = last;
  }
  for (const node of nodes.values()) {
    if (node.files === 0) continue;
    for (let up: DirNode | null = node; up; up = up.parent) up.live += node.files;
  }

  // Count out the most specific folder that alone brings the list under the
  // limit; when none can, the largest top-level folder if it is too big to
  // list anyway, then look again.
  const counted: GitUntrackedFolder[] = [];
  while (root.live > max && counted.length < MAX_FOLDERS_COUNTED) {
    const need = root.live - max;
    let pick: DirNode | null = null;
    for (let node = root; ; ) {
      const largest = largestChild(node);
      if (!largest) break;
      if (largest.live >= need) {
        pick = largest;
        node = largest;
        continue;
      }
      // A folder that would fit in the list is worth listing, not counting.
      if (!pick && largest.live > max) pick = largest;
      break;
    }
    if (!pick) break;
    const count = pick.live;
    pick.hidden = true;
    for (let up: DirNode | null = pick; up; up = up.parent) up.live -= count;
    counted.push({ path: pick.path, count });
  }

  const listed: string[] = [];
  const rest = new Map<string, number>();
  const isHidden = (node: DirNode): boolean =>
    (node.inHidden ??= node.hidden || (node.parent ? isHidden(node.parent) : false));
  for (let i = 0; i < paths.length; i++) {
    const node = folderOfPath[i];
    if (isHidden(node)) continue;
    if (listed.length < max) listed.push(paths[i]);
    else rest.set(node.path, (rest.get(node.path) ?? 0) + 1);
  }
  for (const [path, count] of rest) counted.push({ path, count });

  counted.sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    listed,
    notListed: {
      count: paths.length - listed.length,
      folders: counted.slice(0, MAX_FOLDERS_NAMED),
    },
  };
}

function largestChild(node: DirNode): DirNode | null {
  let best: DirNode | null = null;
  for (const child of node.children) {
    if (child.hidden || child.live === 0) continue;
    if (!best || child.live > best.live) best = child;
  }
  return best;
}
