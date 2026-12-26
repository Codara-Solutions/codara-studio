import type { Workspace, WorkspaceGroup } from "@shared/types";
import { applyWorkspaceGroupShades, pickWorkspaceColor } from "@shared/workspace-colors";
import { buildRailTree, RAIL_TREE_OPTIONS } from "@shared/rail-tree";
import { resolveWorkspaceIcon, searchWorkspaceIcons, workspaceIconId } from "../workspace-icons";
import { hasWorkspaceFolder } from "../../workers/session-resume";
import { moveWorkspaceWithFamily, placeNewRailEntries, reorderRailEntry } from "./railFamilyMoves";

export interface WorkspaceLayout {
  workspaces: Workspace[];
  workspaceGroups: WorkspaceGroup[];
  workspaceRailOrder: string[];
}

function field(input: Record<string, unknown>, key: string, empty = false): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 120 || (!empty && !value.trim()) ||
      value !== value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Invalid " + key + ".");
  return value;
}

export function workspaceAction(
  layout: WorkspaceLayout,
  request: Record<string, unknown>,
  platform: string,
  commit: (layout: WorkspaceLayout) => void,
) {
  if (request.action === "list" || request.action === "icons") return planChange(layout, request, platform);
  const changes: Record<string, unknown>[] = Array.isArray(request.changes) ? request.changes : [request];
  // Bind consent to visible entries and paths, carrying live worker updates through.
  const snapshot = JSON.stringify([layout.workspaceGroups, layout.workspaceRailOrder,
    layout.workspaces.map(w => [w.id, w.name, w.cwd, w.groupId, w.color, w.icon, w.copyBranch?.repoCwd])]);
  const targets = new Set();
  let next = layout;
  const rows = changes.map(change => {
    if (targets.has(change.id)) throw new Error("Combine edits to the same entry in one change.");
    targets.add(change.id);
    const planned = planChange(next, change, platform);
    if (!planned.layout) throw new Error("Only changes can be batched.");
    next = planned.layout;
    return planned.row;
  });
  if (request.approved === undefined) return { snapshot, rows };
  if (request.approved !== snapshot || typeof request.until !== "number" || Date.now() >= request.until) {
    throw new Error("The workspace layout changed or approval expired. List the workspaces again.");
  }
  commit(next);
  return { ok: true, applied: rows.map(({ id, name }) => ({ id, name })) };
}

function planChange(layout: WorkspaceLayout, request: Record<string, unknown>, platform: string) {
  const { action } = request;
  if (action === "icons") {
    return { ok: true, icons: searchWorkspaceIcons(field(request, "query", true) ?? "")
      .map(({ id, label, category }) => ({ id, label, category })) };
  }
  let { workspaces, workspaceGroups: groups, workspaceRailOrder: order } = layout;
  const tree = buildRailTree(workspaces, order, RAIL_TREE_OPTIONS);
  const projects = workspaces.filter(w => !tree.parentOf.has(w.id) && !w.copyBranch);
  const project = (id: string) => projects.find(w => w.id === id);
  const group = (id: string) => groups.find(g => g.id === id);
  if (action === "list") {
    return {
      ok: true,
      groups: groups.map(({ id, name, color }) => ({ id, name, color })),
      workspaces: projects.map(w =>
        ({ id: w.id, name: w.name, groupId: w.groupId ?? "", icon: resolveWorkspaceIcon(workspaceIconId(w)).id, color: w.color })),
      order: order.filter(id => project(id) || group(id)),
    };
  }
  const folder = action === "createGroup" || action === "updateGroup";
  const creating = action === "create" || action === "createGroup";
  if (!folder && !creating && action !== "update") throw new Error("Unknown workspace action.");
  const name = field(request, "name");
  const color = field(request, "color");
  const icon = field(request, "icon");
  const destination = field(request, "groupId", true);
  const before = field(request, "beforeId", true);
  const id = field(request, "id");
  if (!id) throw new Error("Missing target ID.");
  if (color && !/^#[0-9a-f]{6}$/i.test(color)) throw new Error("Use a #rrggbb color.");
  if (icon && resolveWorkspaceIcon(icon).id !== icon) throw new Error("Unknown icon. Search with icons.");
  if (folder && (icon || destination !== undefined)) throw new Error("Folders cannot be nested or assigned icons.");
  const current = folder ? group(id) : project(id);
  if (!creating && !current) throw new Error("Unknown target. Move worktrees through their parent workspace.");
  if (creating && (current || !name)) throw new Error("A new entry needs a name and a fresh ID.");
  const existing = project(id);
  const currentIcon = existing && workspaceIconId(existing);
  const title = name ?? current!.name;
  if (name && (folder ? groups : projects).some(item => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
    throw new Error("That name is already in use.");
  }
  const groupId = destination ?? project(id)?.groupId ?? "";
  if (groupId && !group(groupId)) throw new Error("Unknown destination folder.");
  if (groupId && color) throw new Error("Grouped workspaces use the folder color.");
  const sibling = before && (project(before) ?? (!groupId && group(before)));
  if (before && (before === id || !sibling || (project(before)?.groupId ?? "") !== groupId)) {
    throw new Error("Choose a different entry at the destination for beforeId.");
  }
  const detail = [
    (creating ? "Add " : "Edit ") + (folder ? "folder" : "workspace") + " “" + (current?.name ?? title) + "”",
    ...(!creating && name ? ["Name: " + name] : []),
    ...(icon ? ["Icon: " + resolveWorkspaceIcon(icon).label] : []),
    ...(color ? ["Color: " + color] : []),
    ...(destination !== undefined || action === "create" ? ["Folder: " + (group(groupId)?.name ?? "Top level")] : []),
    ...(before !== undefined ? [sibling ? "Before: " + sibling.name : "Position: Last"] : []),
  ];
  if (!creating && detail.length === 1) throw new Error("Specify a change.");
  if (folder) {
    if (creating) {
      const tint = color ?? pickWorkspaceColor(groups.map(g => g.color ?? ""), id);
      groups = [...groups, { id, name: title, color: tint, collapsed: false }];
    } else {
      groups = groups.map(g => g.id === id ? { ...g, name: title, color: color ?? g.color } : g);
    }
    if (color) workspaces = applyWorkspaceGroupShades(workspaces, groups, [id]);
  } else {
    if (creating) {
      const cwd = request.path;
      if (typeof cwd !== "string" || !cwd || hasWorkspaceFolder(workspaces, cwd, platform)) {
        throw new Error("Choose an existing directory that is not already a workspace.");
      }
      workspaces = [...workspaces, { id, name: title, cwd, workers: [], color: pickWorkspaceColor(workspaces.map(w => w.color), cwd) }];
    }
    if (destination !== undefined || before !== undefined) {
      const moved = moveWorkspaceWithFamily(workspaces, order, id, groupId || null, (groupId && before) || null,
        (w, others) => w.groupId && !groupId ? pickWorkspaceColor(others.map(o => o.color), w.cwd) : w.color);
      if (moved) workspaces = applyWorkspaceGroupShades(moved.list, groups, moved.affectedGroups);
    }
    workspaces = workspaces.map(w => w.id === id
      ? { ...w, name: title, ...(color && { color }), ...(icon && { icon }) } : w);
  }
  order = normalizedWorkspaceRailOrder(order, workspaces, groups);
  if (!groupId && before !== undefined) order = [...reorderRailEntry(order, workspaces, id, before || null)];
  return {
    layout: { workspaces, workspaceGroups: groups, workspaceRailOrder: order },
    row: { id, name: title, heading: detail[0], detail: detail.slice(1).join(" · "),
      folderPath: typeof request.path === "string" ? request.path : undefined,
      icon: folder ? "folder" : icon ?? currentIcon, color: color ?? current?.color,
      previousIcon: icon && !creating ? resolveWorkspaceIcon(currentIcon).id : undefined },
  };
}

export type WorkspaceReviewRow = NonNullable<ReturnType<typeof planChange>["row"]>;

export function normalizedWorkspaceRailOrder(
  order: readonly string[],
  workspaces: readonly Workspace[],
  groups: readonly WorkspaceGroup[],
): string[] {
  const eligible = new Set([
    ...workspaces.filter((workspace) => !workspace.groupId).map((workspace) => workspace.id),
    ...groups.map((group) => group.id),
  ]);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of order) {
    if (!eligible.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  const added = [...eligible].filter((id) => !seen.has(id));
  return [...placeNewRailEntries(result, added, workspaces)];
}
