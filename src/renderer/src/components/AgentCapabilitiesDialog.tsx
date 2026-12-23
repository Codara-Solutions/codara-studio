import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentAssetInventory,
  AgentMcpProbeResult,
  AgentMcpServerDraft,
  AgentMcpTarget,
  SparkBuiltinMcpId,
  SparkBuiltinMcpStatus,
  SparkBuiltinRuntime,
} from "@shared/types";
import {
  CAPABILITY_TABS,
  CLI_LABEL,
  PAGE_SIZE,
  RESERVED_MCP_NAMES,
  RUNTIME_COLUMNS,
  RUNTIME_LABEL,
  blankEditor,
  describeUnlistedTarget,
  editorDestinations,
  editorDraft,
  editorFromDetail,
  errorText,
  failure,
  filterGroups,
  groupByName,
  groupItems,
  isCapabilityTab,
  ok,
  ompOnlyDraft,
  validateEditor,
  type CapabilityTab,
  type CliRuntime,
  type EditorCopy,
  type EditorState,
  type NameGroup,
  type StatusMessage,
} from "./capabilities/model";
import { CloseButton } from "./capabilities/controls";
import McpSection, { type ImportState, type ProbeState, type RemoveScope, type SyncState } from "./capabilities/McpSection";
import McpServerForm from "./capabilities/McpServerForm";
import SkillsSection from "./capabilities/SkillsSection";
import SkillForm, { blankSkillEditor, validateSkillEditor, type SkillEditorState } from "./capabilities/SkillForm";
import { useSkillOrigins } from "./capabilities/useSkillOrigins";

interface Props {
  workspaceCwd: string | null;
  initialTab?: string;
  onClose: () => void;
}

// What leaving would throw away, so the dialog can ask first.
type LeaveAction = { kind: "close" } | { kind: "back" } | { kind: "tab"; tab: CapabilityTab };

// React StrictMode intentionally mounts effects twice in development. Asset
// discovery walks the local Claude/Codex skill trees, so issuing the same IPC
// twice makes the Capability Center feel frozen even though the renderer is
// technically responsive. Coalesce only identical in-flight reads; completed
// reads are not cached, so reopening still observes external config changes.
let assetsInFlight: { key: string; promise: Promise<AgentAssetInventory> } | null = null;
let builtinsInFlight: Promise<SparkBuiltinMcpStatus[]> | null = null;
let targetsInFlight: { key: string; promise: Promise<AgentMcpTarget[]> } | null = null;

function requestAssets(cwd: string | null): Promise<AgentAssetInventory> {
  const key = cwd ?? "";
  if (assetsInFlight?.key === key) return assetsInFlight.promise;
  const promise = window.spark.agents.assets({ cwd });
  assetsInFlight = { key, promise };
  const clear = () => {
    if (assetsInFlight?.promise === promise) assetsInFlight = null;
  };
  void promise.then(clear, clear);
  return promise;
}

function requestBuiltins(): Promise<SparkBuiltinMcpStatus[]> {
  if (builtinsInFlight) return builtinsInFlight;
  const promise = window.spark.agents.builtins();
  builtinsInFlight = promise;
  const clear = () => {
    if (builtinsInFlight === promise) builtinsInFlight = null;
  };
  void promise.then(clear, clear);
  return promise;
}

function requestTargets(cwd: string | null): Promise<AgentMcpTarget[]> {
  const key = cwd ?? "";
  if (targetsInFlight?.key === key) return targetsInFlight.promise;
  const promise = window.spark.agents.mcpTargets({ cwd });
  targetsInFlight = { key, promise };
  const clear = () => {
    if (targetsInFlight?.promise === promise) targetsInFlight = null;
  };
  void promise.then(clear, clear);
  return promise;
}

// The one line under each page's title, as Settings pages have. It is the
// page's only description: sections open straight on their toolbar or first
// row, and finer detail lives in row descriptions.
const TAB_DESCRIPTION: Record<CapabilityTab, string> = {
  mcp: "Connect Studio tools to a CLI. Chat and Terminal share the same tools in each session.",
  skills: "Instructions an agent loads when a task needs them, like a release checklist.",
};

// What the footer says while no action has reported: there is no Save step,
// and when each kind of change takes effect. One line at the smallest window.
const STANDING_NOTE: Record<CapabilityTab, string> = {
  mcp: "Start a new session to use changed tools. Switching views keeps the current session.",
  skills: "Each CLI loads skills from its own folders.",
};

export default function AgentCapabilitiesDialog({
  workspaceCwd,
  initialTab = "mcp",
  onClose,
}: Props) {
  const [activeTab, setActiveTab] = useState<CapabilityTab>(isCapabilityTab(initialTab) ? initialTab : "mcp");
  const tabs = CAPABILITY_TABS;
  // Selecting a section should acknowledge the click before the inventory it
  // holds builds its DOM. The nav follows activeTab immediately while React
  // renders the section body at deferred priority. Mirrors SettingsDialog.
  const renderedTab = useDeferredValue(activeTab);
  // As in Settings, the title bar grows a hairline only once the page
  // scrolls under it, and every page opens at its top.
  const contentRef = useRef<HTMLElement | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [assets, setAssets] = useState<AgentAssetInventory | null>(null);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [builtins, setBuiltins] = useState<SparkBuiltinMcpStatus[] | null>(null);
  const [builtinsError, setBuiltinsError] = useState<string | null>(null);
  const [targets, setTargets] = useState<AgentMcpTarget[]>([]);
  // One key per in-flight file action: `${sessionKey}` while a row is being
  // removed, `${sessionKey}:${runtime}` while it is copied to a runtime, and
  // `${builtinId}:${runtime}` for the built-in install controls. A set, so two
  // actions on different rows each keep their own busy state.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [mcpSearch, setMcpSearch] = useState("");
  const [skillSearch, setSkillSearch] = useState("");
  const [mcpLimit, setMcpLimit] = useState(PAGE_SIZE);
  const [skillLimit, setSkillLimit] = useState(PAGE_SIZE);
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [sync, setSync] = useState<SyncState>({ phase: "idle" });
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorProbe, setEditorProbe] = useState<ProbeState | null>(null);
  const editorBaseline = useRef("");
  const [importState, setImportState] = useState<ImportState>({ phase: "idle" });
  const [skillEditor, setSkillEditor] = useState<SkillEditorState | null>(null);
  const [skillError, setSkillError] = useState<string | null>(null);
  const [skillBusy, setSkillBusy] = useState(false);
  const skillBaseline = useRef("");
  const [confirmLeave, setConfirmLeave] = useState<LeaveAction | null>(null);
  const deferredMcpSearch = useDeferredValue(mcpSearch);
  const deferredSkillSearch = useDeferredValue(skillSearch);
  const navRef = useRef<HTMLElement | null>(null);

  const markBusy = useCallback((key: string, on: boolean) => {
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const refreshAssets = useCallback(() => {
    setAssetsError(null);
    void requestAssets(workspaceCwd)
      .then(setAssets)
      .catch((err) => setAssetsError(errorText(err)));
  }, [workspaceCwd]);

  // Where each skill came from, the background update check, and the skills
  // Claude Code plugins bring.
  const skillOrigins = useSkillOrigins({ cwd: workspaceCwd, inventory: assets, onStatus: setStatus, onChanged: refreshAssets });

  const refreshBuiltins = useCallback(() => {
    setBuiltinsError(null);
    void requestBuiltins()
      .then(setBuiltins)
      .catch((err) => setBuiltinsError(errorText(err)));
  }, []);

  useEffect(() => {
    refreshAssets();
  }, [refreshAssets]);

  useEffect(() => {
    refreshBuiltins();
  }, [refreshBuiltins]);

  useEffect(() => {
    void requestTargets(workspaceCwd)
      .then(setTargets)
      .catch(() => setTargets([]));
  }, [workspaceCwd]);

  useEffect(() => {
    if (isCapabilityTab(initialTab)) setActiveTab(initialTab);
  }, [initialTab]);

  // ── Leaving with unsaved drafts ────────────────────────────────────────────
  const serverDirty = editor !== null && JSON.stringify(editor) !== editorBaseline.current;
  const skillDirty =
    skillEditor !== null && JSON.stringify({ ...skillEditor, candidates: null }) !== skillBaseline.current;
  // Either form view: the server form or the skill form.
  const editorDirty = serverDirty || skillDirty;
  const formBusy = editorBusy || skillBusy;

  const openSkillEditor = (state: SkillEditorState) => {
    skillBaseline.current = JSON.stringify({ ...state, candidates: null });
    setSkillError(null);
    setStatus(null);
    setSkillEditor(state);
  };

  const openEditor = (state: EditorState) => {
    editorBaseline.current = JSON.stringify(state);
    setEditorError(null);
    setEditorProbe(null);
    setEditor(state);
  };

  const performLeave = (action: LeaveAction) => {
    setConfirmLeave(null);
    if (action.kind === "close") {
      onClose();
      return;
    }
    setEditor(null);
    setEditorProbe(null);
    setSkillEditor(null);
    if (action.kind === "tab") {
      // A per-row result ("Removed X from Claude") is about the section it
      // came from, so it does not follow the user out.
      setStatus(null);
      setActiveTab(action.tab);
    }
  };

  const requestLeave = (action: LeaveAction) => {
    if (formBusy && action.kind !== "close") return;
    if (editorDirty) setConfirmLeave(action);
    else performLeave(action);
  };

  const selectTab = (tab: CapabilityTab) => {
    // A save in flight keeps the form up: dropping it would unmount the only
    // place its result can be reported.
    if (editorBusy) return;
    if (skillBusy) return;
    if (editor || skillEditor) {
      requestLeave({ kind: "tab", tab });
      return;
    }
    setStatus(null);
    setEditor(null);
    setActiveTab(tab);
  };

  const formOpen = editor !== null || skillEditor !== null;
  const latestLeave = useRef({ requestLeave, confirmLeave, editor: formOpen });
  latestLeave.current = { requestLeave, confirmLeave, editor: formOpen };
  // On window, after the document-level listeners of menus opened from
  // here: a menu that took the Escape marks it handled and the dialog stays.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      const current = latestLeave.current;
      if (current.confirmLeave) {
        setConfirmLeave(null);
        return;
      }
      current.requestLeave(current.editor ? { kind: "back" } : { kind: "close" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ── Inventory ──────────────────────────────────────────────────────────────
  const mcp = useMemo(
    () => (assets?.mcp ?? []).filter((item) => !RESERVED_MCP_NAMES.has(item.name.toLowerCase())),
    [assets?.mcp],
  );
  const skills = assets?.skills ?? [];
  const mcpGroups = useMemo(() => groupByName(mcp, "mcp"), [mcp]);
  const skillGroups = useMemo(() => groupByName(skills, "skill"), [skills]);
  const filteredMcp = useMemo(() => filterGroups(mcpGroups, deferredMcpSearch), [mcpGroups, deferredMcpSearch]);
  const filteredSkills = useMemo(
    () => filterGroups(skillGroups, deferredSkillSearch),
    [skillGroups, deferredSkillSearch],
  );

  useEffect(() => {
    setMcpLimit(PAGE_SIZE);
  }, [deferredMcpSearch, mcpGroups]);
  useEffect(() => {
    setSkillLimit(PAGE_SIZE);
  }, [deferredSkillSearch, skillGroups]);

  // `scope` is one runtime column or every column at once. A server registered
  // in several runtimes can be dropped from one and kept in the others.
  const removeGroup = (group: NameGroup, scope: RemoveScope) => {
    const columns = scope === "all" ? RUNTIME_COLUMNS : [scope];
    const items = columns.flatMap((rt) => group.installs[rt]).filter((item) => item.canDelete);
    if (items.length === 0) return;
    markBusy(group.sessionKey, true);
    setStatus(null);
    void (async () => {
      const removed = new Set<string>();
      const failures: string[] = [];
      for (const item of items) {
        try {
          const result = await window.spark.agents.deleteAsset(item.id);
          if (result.ok) removed.add(RUNTIME_LABEL[item.runtime]);
          else failures.push(`${RUNTIME_LABEL[item.runtime]}: ${result.error ?? "unknown error"}`);
        } catch (err) {
          failures.push(`${RUNTIME_LABEL[item.runtime]}: ${errorText(err)}`);
        }
      }
      const done = removed.size > 0 ? `Removed ${group.name} from ${[...removed].join(" and ")}.` : "";
      setStatus(
        failures.length > 0
          ? failure(`${done}${done ? " " : ""}Could not remove ${group.name} from ${failures.join("; ")}`)
          : ok(done),
      );
      refreshAssets();
      markBusy(group.sessionKey, false);
    })();
  };

  const installToRuntime = (group: NameGroup, target: CliRuntime) => {
    const source =
      (group.any.runtime !== target ? group.any : undefined) ??
      groupItems(group).find((item) => item.runtime !== target) ??
      group.any;
    const key = `${group.sessionKey}:${target}`;
    markBusy(key, true);
    void window.spark.agents
      .installAsset(source.id, target)
      .then((result) => {
        setStatus(
          result.ok
            ? ok(`Added ${group.name} to the ${CLI_LABEL[target]} config.`)
            : failure(result.error ?? `Could not add ${group.name} to the ${CLI_LABEL[target]} config.`),
        );
        refreshAssets();
      })
      .catch((err) => setStatus(failure(errorText(err))))
      .finally(() => markBusy(key, false));
  };

  // The reread runs inside the busy window so the switch lands on the new
  // state instead of flicking back to the old one first.
  const setBuiltin = (id: SparkBuiltinMcpId, runtime: SparkBuiltinRuntime, installed: boolean) => {
    const key = `${id}:${runtime}`;
    markBusy(key, true);
    const action = installed
      ? window.spark.agents.installBuiltin(id, runtime)
      : window.spark.agents.uninstallBuiltin(id, runtime);
    void action
      .then((result) => {
        if (runtime === "antigravity") {
          setStatus(result.ok
            ? ok(`Studio tools are ${installed ? "on" : "off"} for all Antigravity sessions, including outside Studio.`)
            : failure(result.error ?? "Could not update Antigravity's MCP settings."));
        } else if (installed) {
          setStatus(
            result.ok
              ? ok(`Codara Studio tools are on for the ${CLI_LABEL[runtime]} sessions Codara starts.`)
              : failure(result.error ?? `Could not add Codara Studio tools to the ${CLI_LABEL[runtime]}.`),
          );
        } else {
          setStatus(
            result.ok
              ? ok(`Codara Studio tools are off for the ${CLI_LABEL[runtime]} sessions Codara starts. They stay off until you turn them back on.`)
              : failure(result.error ?? `Could not remove Codara Studio tools from the ${CLI_LABEL[runtime]}.`),
          );
        }
        return requestBuiltins().then(setBuiltins);
      })
      .catch((err) => setStatus(failure(errorText(err))))
      .finally(() => markBusy(key, false));
  };

  const testGroup = (group: NameGroup) => {
    const key = group.sessionKey;
    setProbes((current) => ({ ...current, [key]: { busy: true, result: null } }));
    void window.spark.agents
      .probeMcp({ cwd: workspaceCwd, id: group.any.id })
      .catch((err): AgentMcpProbeResult => ({ ok: false, tools: [], durationMs: 0, error: errorText(err) }))
      .then((result) => setProbes((current) => ({ ...current, [key]: { busy: false, result } })));
  };

  const dismissProbe = (key: string) => {
    setProbes((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  // ── Import into Codara's own list ──────────────────────────────────────────
  const openImport = () => {
    setImportState({ phase: "loading" });
    setStatus(null);
    void window.spark.agents
      .mcpImportCandidates({ cwd: workspaceCwd })
      .then((candidates) => setImportState({ phase: "ready", candidates, selected: new Set(), running: false }))
      .catch((err) => {
        setImportState({ phase: "idle" });
        setStatus(failure(`Could not read your CLI configs: ${errorText(err)}`));
      });
  };

  const toggleImport = (id: string) => {
    setImportState((current) => {
      if (current.phase !== "ready" || current.running) return current;
      const selected = new Set(current.selected);
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      return { ...current, selected };
    });
  };

  const runImport = () => {
    if (importState.phase !== "ready" || importState.selected.size === 0) return;
    const ids = [...importState.selected];
    setImportState({ ...importState, running: true });
    void (async () => {
      try {
        const result = await window.spark.agents.importMcp({ cwd: workspaceCwd, ids });
        const parts = [
          result.imported.length > 0
            ? `Imported ${result.imported.join(", ")} into Codara's own list.`
            : "",
          result.skipped.length > 0 ? `Skipped: ${result.skipped.join(" ")}` : "",
          result.error ? `Problem: ${result.error}` : "",
        ].filter(Boolean);
        setStatus(result.ok && !result.error ? ok(parts.join(" ")) : failure(parts.join(" ") || "Nothing was imported."));
        setImportState({ phase: "idle" });
        refreshAssets();
      } catch (err) {
        setImportState({ phase: "idle" });
        setStatus(failure(`Import failed: ${errorText(err)}`));
      }
    })();
  };

  // ── Skills ─────────────────────────────────────────────────────────────────
  const openAddSkill = () => {
    setActiveTab("skills");
    openSkillEditor(blankSkillEditor());
  };

  const runSkillWrite = (current: SkillEditorState, subdir?: string) => {
    setSkillBusy(true);
    setSkillError(null);
    const request =
      current.mode === "create"
        ? window.spark.agents.createSkill({
          name: current.name.trim(),
          description: current.description,
          instructions: current.instructions,
        })
        : window.spark.agents.importSkill(
          current.source === "git"
            ? { kind: "git", url: current.url.trim(), ...(subdir ? { subdir } : {}) }
            : { kind: current.source, path: current.path.trim(), ...(subdir ? { subdir } : {}) },
        );
    void request
      .then((result) => {
        if (!result.ok) {
          if (result.candidates && result.candidates.length > 0) {
            setSkillEditor((editorNow) => (editorNow ? { ...editorNow, candidates: result.candidates ?? null } : editorNow));
          } else {
            setSkillError(result.error ?? "Could not add this skill.");
          }
          return;
        }
        setSkillEditor(null);
        setStatus(
          ok(
            `${current.mode === "create" ? "Added" : "Imported"} ${result.name}. Add it to a CLI to use it there.`,
          ),
        );
        refreshAssets();
      })
      .catch((err) => setSkillError(errorText(err)))
      .finally(() => setSkillBusy(false));
  };

  const submitSkill = () => {
    if (!skillEditor) return;
    const problem = validateSkillEditor(skillEditor);
    if (problem) {
      setSkillError(problem);
      return;
    }
    runSkillWrite(skillEditor);
  };

  const pickSkillFolder = () => {
    void window.spark.dialog
      .openDirectory()
      .then((path) => {
        if (path) setSkillEditor((current) => (current ? { ...current, path, candidates: null } : current));
      })
      .catch((err) => setSkillError(errorText(err)));
  };

  const pickSkillArchive = () => {
    void window.spark.agents
      .pickSkillArchive()
      .then((path) => {
        if (path) setSkillEditor((current) => (current ? { ...current, path, candidates: null } : current));
      })
      .catch((err) => setSkillError(errorText(err)));
  };

  const previewSync = () => {
    setSync({ phase: "previewing" });
    void window.spark.agents
      .sync({ cwd: workspaceCwd, dryRun: true })
      .then((result) => setSync({ phase: "preview", result }))
      .catch((err) => {
        setSync({ phase: "idle" });
        setStatus(failure(`Could not check what to sync: ${errorText(err)}`));
      });
  };

  const runSync = () => {
    if (sync.phase !== "preview") return;
    setSync({ phase: "running", result: sync.result });
    void window.spark.agents
      .sync({ cwd: workspaceCwd })
      .then((result) => {
        setSync({ phase: "done", result });
        refreshAssets();
        refreshBuiltins();
      })
      .catch((err) => {
        setSync({ phase: "idle" });
        setStatus(failure(`Sync failed: ${errorText(err)}`));
      });
  };

  // ── Add and edit ───────────────────────────────────────────────────────────
  const openAdd = () => {
    setActiveTab("mcp");
    openEditor(blankEditor(targets));
  };

  const openEdit = (group: NameGroup) => {
    const primary = group.any;
    const others = groupItems(group).filter((item) => item.id !== primary.id && item.canDelete);
    setEditorBusy(true);
    setStatus(null);
    void Promise.all([
      window.spark.agents.mcpDetail(primary.id),
      ...others.map((item) => window.spark.agents.mcpDetail(item.id).catch(() => null)),
    ])
      .then(([detail, ...otherDetails]) => {
        if (!detail) {
          setStatus(failure(`Could not read the definition of ${group.name}.`));
          return;
        }
        const comparable = (value: typeof detail) =>
          value ? JSON.stringify({ ...value, id: "", targetId: "", keptFields: undefined }) : "";
        const copies: EditorCopy[] = [];
        otherDetails.forEach((other, index) => {
          if (!other) return;
          const matched = comparable(other) === comparable(detail);
          copies.push({
            id: others[index].id,
            targetId: other.targetId,
            runtime: others[index].runtime,
            path: others[index].path,
            selected: matched,
            matched,
          });
        });
        openEditor(editorFromDetail(detail, copies));
      })
      .catch((err) => setStatus(failure(errorText(err))))
      .finally(() => setEditorBusy(false));
  };

  const editorRef = useRef<EditorState | null>(null);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  // A save reports next to the fields while the form is up, and in the footer
  // once it isn't: the form's own error slot is unmounted by then, so routing
  // there would drop the message on the floor.
  const reportEditorProblem = (message: string) => {
    if (editorRef.current) setEditorError(message);
    else setStatus(failure(message));
  };

  const saveTo = async (
    targetId: string,
    replaceId: string | null,
    server: AgentMcpServerDraft,
  ): Promise<string | null> => {
    try {
      const result = await window.spark.agents.saveMcpServer({ cwd: workspaceCwd, targetId, replaceId, server });
      return result.ok ? null : result.error ?? "Could not save this server.";
    } catch (err) {
      return errorText(err);
    }
  };

  const submitEditor = () => {
    if (!editor) return;
    const problem = validateEditor(editor);
    if (problem) {
      setEditorError(problem);
      return;
    }
    const server = editorDraft(editor);
    const current = editor;
    if (current.mode === "add") {
      const destinations = editorDestinations(current, targets);
      if (destinations.problem) {
        setEditorError(destinations.problem);
        return;
      }
      setEditorBusy(true);
      setEditorError(null);
      void (async () => {
        const saved: string[] = [];
        const failed: string[] = [];
        for (const target of destinations.targets) {
          const error = await saveTo(target.id, null, server);
          if (error) failed.push(`${target.label}: ${error}`);
          else saved.push(target.label);
        }
        if (saved.length === 0) {
          reportEditorProblem(failed.join(" "));
          setEditorBusy(false);
          return;
        }
        const text =
          `Added ${server.name} to ${saved.join(" and ")}.` +
          (failed.length > 0 ? ` Could not save to ${failed.join("; ")}` : "");
        setStatus(failed.length > 0 ? failure(text) : ok(text));
        setEditor(null);
        setEditorBusy(false);
        refreshAssets();
      })();
      return;
    }

    setEditorBusy(true);
    setEditorError(null);
    void (async () => {
      const primaryError = await saveTo(current.targetId, current.replaceId, server);
      if (primaryError) {
        reportEditorProblem(primaryError);
        setEditorBusy(false);
        return;
      }
      const updated: string[] = [];
      const failed: string[] = [];
      for (const copy of current.copies.filter((item) => item.selected)) {
        if (copy.runtime === "grok" && server.headers) {
          failed.push(`Grok: Grok Build's config cannot carry request headers, so that copy was left as it was`);
          continue;
        }
        const ompOnly = ompOnlyDraft(current, copy);
        if (ompOnly) {
          failed.push(`${RUNTIME_LABEL[copy.runtime]}: ${ompOnly}`);
          continue;
        }
        const error = await saveTo(copy.targetId, copy.id, server);
        if (error) failed.push(`${RUNTIME_LABEL[copy.runtime]}: ${error}`);
        else updated.push(RUNTIME_LABEL[copy.runtime]);
      }
      const text =
        `Saved ${server.name}.` +
        (updated.length > 0 ? ` Also updated the copy in ${updated.join(" and ")}.` : "") +
        (failed.length > 0 ? ` Not updated: ${failed.join("; ")}.` : "");
      setStatus(failed.length > 0 ? failure(text) : ok(text));
      setEditor(null);
      setEditorBusy(false);
      refreshAssets();
    })();
  };

  const testEditor = () => {
    if (!editor) return;
    const server = editorDraft(editor);
    const problem = server.transport === "stdio"
      ? server.command ? null : "Fill in the command first."
      : server.url ? null : "Fill in the URL first.";
    if (problem) {
      setEditorError(problem);
      return;
    }
    setEditorError(null);
    setEditorProbe({ busy: true, result: null });
    void window.spark.agents
      .probeMcp({ cwd: workspaceCwd, draft: { ...server, name: server.name || "draft" }, id: editor.replaceId ?? undefined })
      .catch((err): AgentMcpProbeResult => ({ ok: false, tools: [], durationMs: 0, error: errorText(err) }))
      .then((result) => setEditorProbe({ busy: false, result }));
  };

  const parseSnippet = async (text: string) => {
    const result = await window.spark.agents.parseMcpSnippet(text);
    return result.ok ? { servers: result.servers, notes: result.notes } : { error: result.error };
  };

  const editorTargets = useMemo(() => {
    if (!editor?.targetId) return targets;
    if (targets.some((target) => target.id === editor.targetId)) return targets;
    return [...targets, describeUnlistedTarget(editor.targetId)];
  }, [editor?.targetId, targets]);

  // ── Nav ────────────────────────────────────────────────────────────────────
  const visibleMcp = filteredMcp.slice(0, mcpLimit);
  const visibleSkills = filteredSkills.slice(0, skillLimit);
  // Right-aligned nav counts, omitted until the inventory read lands so the nav
  // never reports an empty workspace while it is still being walked. The MCP
  // count includes the pinned built-ins, since they are rows in the same list,
  // but a page that holds only what ships with the app shows no count: a "1"
  // there says nothing the user set up, and it costs the long label its room.
  const tabCount = (tab: CapabilityTab): string | null => {
    if (assets === null) return null;
    if (tab === "mcp") return mcpGroups.length > 0 ? String(mcpGroups.length + (builtins?.length ?? 0)) : null;
    return skillGroups.length > 0 ? String(skillGroups.length) : null;
  };

  // Arrow keys move through the sections like any vertical tab list.
  const onNavKeyDown = (event: React.KeyboardEvent) => {
    const index = tabs.findIndex((tab) => tab.id === activeTab);
    let next = -1;
    if (event.key === "ArrowDown") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowUp") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next === -1) return;
    event.preventDefault();
    const tab = tabs[next].id;
    selectTab(tab);
    navRef.current?.querySelector<HTMLButtonElement>(`#capability-tab-${tab}`)?.focus();
  };

  const editorMode = editor?.mode ?? (skillEditor ? "skill" : null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
    setScrolled(false);
  }, [renderedTab, editorMode]);

  const statusText = status?.text ?? null;
  return (
    // The scrim deliberately does nothing: only Escape, the close button and
    // Done leave, so a click that lands outside never drops the open page.
    <div style={overlayStyle}>
      {/* The same face and dimming scrim as Settings, whose reading pane
          stays opaque under glass: this dialog is dense tables and long
          descriptions, which glass made fight the workbench behind it. */}
      <div className="spark-scrim agent-capabilities-scrim" style={{ zIndex: 0 }} />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Capability Center"
        className={`agent-capabilities-surface${scrolled ? " is-scrolled" : ""}`}
        data-agent-capabilities-surface
        style={dialogStyle}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {/* The Settings layout: the dialog's name over the nav, the page's
            title and one line in the bar over the content. */}
        <div className="st-nav agent-capabilities-nav">
          <div className="st-nav__brand">Capability Center</div>
          <nav
            ref={navRef}
            style={tabListStyle}
            role="tablist"
            aria-orientation="vertical"
            aria-label="Capability Center sections"
            onKeyDown={onNavKeyDown}
          >
            {tabs.map((tab) => (
              <TabButton
                key={tab.id}
                tab={tab.id}
                label={tab.label}
                count={tabCount(tab.id)}
                active={activeTab === tab.id}
                onClick={() => selectTab(tab.id)}
              />
            ))}
          </nav>
        </div>

        <header className="st-topbar agent-capabilities-header">
          <div className="st-topbar__titles">
            <h2
              className="st-topbar__title"
              data-capability-tab={renderedTab}
              aria-busy={renderedTab !== activeTab}
            >
              {editor
                ? editor.mode === "add"
                  ? "Add a tool server"
                  : `Edit ${editor.originalName}`
                : skillEditor
                  ? "Add a skill"
                  : CAPABILITY_TABS.find((tab) => tab.id === renderedTab)?.label}
            </h2>
            <p className="st-topbar__desc">
              {editor
                ? editor.mode === "add"
                  ? "Fill in the form, or paste the snippet from the server's README."
                  : "Changes are written to the config file when you save."
                : skillEditor
                  ? "Write a skill, or import one from a folder, a zip file or a git repository."
                  : TAB_DESCRIPTION[renderedTab]}
            </p>
          </div>
          <CloseButton onClick={() => requestLeave({ kind: "close" })} />
        </header>

        <main
          ref={contentRef}
          className="agent-capabilities-scroll st-content"
          onScroll={(event) => {
            const next = event.currentTarget.scrollTop > 2;
            if (next !== scrolled) setScrolled(next);
          }}
          role="tabpanel"
          id="capability-panel"
          aria-labelledby={`capability-tab-${activeTab}`}
        >
          {editor ? (
            <McpServerForm
              editor={editor}
              targets={editorTargets}
              busy={editorBusy}
              error={editorError}
              probe={editorProbe}
              onChange={setEditor}
              onTest={testEditor}
              onParse={parseSnippet}
            />
          ) : skillEditor ? (
            <SkillForm
              editor={skillEditor}
              busy={skillBusy}
              error={skillError}
              onChange={setSkillEditor}
              onPickFolder={pickSkillFolder}
              onPickZip={pickSkillArchive}
              onChooseCandidate={(subdir) => runSkillWrite(skillEditor, subdir)}
            />
          ) : (
            <>
              {renderedTab === "mcp" ? (
                <McpSection
                  loading={assets === null && assetsError === null}
                  loadError={assets === null ? assetsError : null}
                  onRetry={refreshAssets}
                  groups={visibleMcp}
                  totalGroups={mcpGroups.length}
                  filteredTotal={filteredMcp.length}
                  search={mcpSearch}
                  onSearch={setMcpSearch}
                  onMore={() => setMcpLimit((current) => current + PAGE_SIZE)}
                  builtins={builtins}
                  builtinsError={builtinsError}
                  onRetryBuiltins={refreshBuiltins}
                  busy={busy}
                  probes={probes}
                  targets={targets}
                  sync={sync}
                  importState={importState}
                  onImportOpen={openImport}
                  onImportToggle={toggleImport}
                  onImportRun={runImport}
                  onImportDismiss={() => setImportState({ phase: "idle" })}
                  onAdd={openAdd}
                  onEdit={openEdit}
                  onRemove={removeGroup}
                  onInstall={installToRuntime}
                  onTest={testGroup}
                  onDismissProbe={dismissProbe}
                  onInstallBuiltin={(id, runtime) => setBuiltin(id, runtime, true)}
                  onUninstallBuiltin={(id, runtime) => setBuiltin(id, runtime, false)}
                  onSyncPreview={previewSync}
                  onSyncRun={runSync}
                  onSyncDismiss={() => setSync({ phase: "idle" })}
                />
              ) : null}

              {renderedTab === "skills" ? (
                <SkillsSection
                  loading={assets === null && assetsError === null}
                  loadError={assets === null ? assetsError : null}
                  onRetry={refreshAssets}
                  groups={visibleSkills}
                  totalGroups={skillGroups.length}
                  filteredTotal={filteredSkills.length}
                  truncated={Boolean(assets?.skillsTruncated)}
                  search={skillSearch}
                  onSearch={setSkillSearch}
                  onMore={() => setSkillLimit((current) => current + PAGE_SIZE)}
                  busy={busy}
                  onRemove={removeGroup}
                  onInstall={installToRuntime}
                  onAdd={openAddSkill}
                  origins={skillOrigins.view}
                  pluginSkills={skillOrigins.plugins}
                />
              ) : null}
            </>
          )}
        </main>

        <footer className="st-footer agent-capabilities-footer">
          {confirmLeave ? (
            <>
              <div role="alert" style={{ ...statusStyle, color: "var(--ink)" }}>
                {skillDirty ? "This skill is not saved yet. Discard it?" : "This server has unsaved changes. Discard them?"}
              </div>
              <button type="button" className="spark-btn" onClick={() => setConfirmLeave(null)} autoFocus>
                Keep editing
              </button>
              <button type="button" className="spark-btn is-danger" onClick={() => performLeave(confirmLeave)}>
                Discard
              </button>
            </>
          ) : (
            <>
              {/* Errors from the form render next to the fields; the footer keeps
                  the result of the last action, or the standing note. */}
              <div
                role={status?.tone === "error" ? "alert" : "status"}
                aria-live="polite"
                style={{
                  ...statusStyle,
                  color: status?.tone === "error" ? "var(--danger)" : status?.tone === "ok" ? "var(--ink-dim)" : "var(--st-faint)",
                }}
              >
                {editor
                  ? editor.mode === "add"
                    ? "Adding a server saves it in Codara's own list. No CLI config is changed."
                    : "Saving writes the change into the config file straight away."
                  : skillEditor
                    ? "The skill is saved in Codara's own skill folder. No CLI's skill folder is changed."
                    : statusText ?? STANDING_NOTE[activeTab]}
              </div>
              {editor ? (
                <>
                  <button type="button" className="spark-btn" onClick={() => requestLeave({ kind: "back" })} disabled={editorBusy}>
                    Back
                  </button>
                  <button type="button" className="spark-btn is-primary" onClick={submitEditor} disabled={editorBusy}>
                    {editorBusy ? "Saving" : editor.mode === "add" ? "Add server" : "Save changes"}
                  </button>
                </>
              ) : skillEditor ? (
                <>
                  <button type="button" className="spark-btn" onClick={() => requestLeave({ kind: "back" })} disabled={skillBusy}>
                    Back
                  </button>
                  <button type="button" className="spark-btn is-primary" onClick={submitSkill} disabled={skillBusy}>
                    {skillBusy
                      ? skillEditor.mode === "create" ? "Saving" : "Importing"
                      : skillEditor.mode === "create" ? "Add skill" : "Import skill"}
                  </button>
                </>
              ) : (
                <button type="button" className="spark-btn" onClick={() => requestLeave({ kind: "close" })}>
                  Done
                </button>
              )}
            </>
          )}
        </footer>
      </section>
    </div>
  );
}

function TabButton({
  tab,
  label,
  count,
  active,
  onClick,
}: {
  tab: CapabilityTab;
  label: string;
  count: string | null;
  active: boolean;
  onClick: () => void;
}) {
  // The Settings sidebar row (.st-nav__item), so both dialogs share one nav.
  return (
    <button
      type="button"
      role="tab"
      id={`capability-tab-${tab}`}
      aria-selected={active}
      aria-controls="capability-panel"
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      className={`st-nav__item${active ? " is-active" : ""}`}
    >
      <span aria-hidden className="st-nav__icon">
        <NavIcon tab={tab} />
      </span>
      <span style={navLabelStyle}>{label}</span>
      {count ? <span style={navCountStyle}>{count}</span> : null}
    </button>
  );
}

function NavIcon({ tab }: { tab: CapabilityTab }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (tab) {
    case "mcp": // plug
      return (
        <svg {...common}>
          <path d="M9 3v5M15 3v5" />
          <path d="M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6z" />
          <path d="M12 17v4" />
        </svg>
      );
    case "skills": // layered squares
      return (
        <svg {...common}>
          <rect x="3" y="3" width="12" height="12" rx="2.5" />
          <path d="M9 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2" />
        </svg>
      );
  }
}

const overlayStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  zIndex: 110,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontFamily: "var(--font-sans)",
};

// The footprint and grid are Settings' own (.agent-capabilities-surface in
// styles.css), so the two dialogs open at the same size.
const dialogStyle: React.CSSProperties = {
  zIndex: 1,
  animation: "spark-fade-in var(--motion) var(--ease-out)",
};

const tabListStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 1,
  paddingTop: 2,
};

const navLabelStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const navCountStyle: React.CSSProperties = {
  color: "var(--st-faint)",
  fontSize: 11.5,
  fontWeight: 400,
  fontVariantNumeric: "tabular-nums",
};

const statusStyle: React.CSSProperties = {
  flex: 1,
  fontSize: 12,
  fontWeight: 400,
  lineHeight: 1.45,
  overflowWrap: "anywhere",
};
