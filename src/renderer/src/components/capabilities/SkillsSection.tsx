import type { ClaudePluginSkillList } from "@shared/skill-origins";
import type { NameGroup, CliRuntime } from "./model";
import { RUNTIME_LABEL, groupItems } from "./model";
import {
  EmptyRow,
  ErrorRow,
  LoadingRows,
  Pager,
  SearchField,
  SectionHead,
  WarnGlyph,
  listStyle,
  noticeStyle,
  rowMetaStyle,
  rowNameStyle,
  rowNoteStyle,
  rowScopeStyle,
  RowActions,
  sectionStyle,
} from "./controls";
import { CliCell, EntryFlags, RemoveControl, TableHeader, runtimeGrid, runtimeRowStyle, scopeLabel, shortPath, type RemoveScope } from "./McpSection";
import PluginSkillsList from "./PluginSkillsList";
import { CheckUpdatesButton, SkillOriginLine } from "./SkillOrigin";
import { originsForGroup } from "./skill-origins";
import type { SkillOriginsView } from "./useSkillOrigins";

export default function SkillsSection({
  loading,
  loadError,
  onRetry,
  columns: knownColumns,
  groups,
  totalGroups,
  filteredTotal,
  truncated,
  search,
  onSearch,
  onMore,
  busy,
  onRemove,
  onInstall,
  onAdd,
  origins,
  pluginSkills = null,
}: {
  loading: boolean;
  loadError: string | null;
  onRetry: () => void;
  // The agents that get a column, or null until the installed ones are known.
  columns: readonly CliRuntime[] | null;
  groups: NameGroup[];
  totalGroups: number;
  filteredTotal: number;
  truncated: boolean;
  search: string;
  onSearch: (next: string) => void;
  onMore: () => void;
  busy: ReadonlySet<string>;
  onRemove: (group: NameGroup, scope: RemoveScope) => void;
  onInstall: (group: NameGroup, target: CliRuntime) => void;
  onAdd: () => void;
  // Where each skill came from and its update actions; plugin skills.
  origins?: SkillOriginsView;
  pluginSkills?: ClaudePluginSkillList | null;
}) {
  const columns = knownColumns ?? [];
  return (
    <section style={sectionStyle}>
      <SectionHead
        lead={<SearchField value={search} onChange={onSearch} placeholder="Filter skills" />}
        actions={
          <>
            {origins ? <CheckUpdatesButton view={origins} /> : null}
            <button
              type="button"
              className="spark-btn"
              onClick={onAdd}
              title="Write a skill, or import one from a folder, a zip file or a git repository"
            >
              Add skill
            </button>
          </>
        }
      />
      {truncated ? (
        <div style={noticeStyle} role="note">
          <WarnGlyph />
          <span>
            One of your skill folders holds more skills than Codara reads, so some are not listed or loaded.
            Move unused skills out of it to see the rest.
          </span>
        </div>
      ) : null}

      <div className="agent-capability-list" style={listStyle}>
        {totalGroups > 0 || loading ? (
          <TableHeader template={runtimeGrid(columns)} variant="runtimes" labels={["Skill", ...columns.map((runtime) => RUNTIME_LABEL[runtime]), ""]} />
        ) : null}
        {loadError ? (
          <ErrorRow text={`Could not read your skill folders: ${loadError}`} onRetry={onRetry} />
        ) : loading || knownColumns === null ? (
          <LoadingRows label="Reading the skill folders" />
        ) : (
          <>
            {groups.map((group) => (
              <SkillRow
                key={group.sessionKey}
                columns={columns}
                group={group}
                busy={busy}
                onRemove={onRemove}
                onInstall={onInstall}
                origins={origins}
              />
            ))}
            {filteredTotal === 0 ? (
              <EmptyRow
                text={
                  totalGroups === 0
                    ? "No skills yet. Write one or import one with Add skill, or put a folder with a SKILL.md in the workspace's .agents/skills."
                    : "No skills match this filter."
                }
                action={
                  totalGroups === 0 ? (
                    <button type="button" className="spark-btn" onClick={onAdd}>
                      Add skill
                    </button>
                  ) : (
                    <button type="button" className="spark-btn" onClick={() => onSearch("")}>
                      Clear filter
                    </button>
                  )
                }
              />
            ) : null}
            <Pager shown={groups.length} total={filteredTotal} onMore={onMore} />
          </>
        )}
      </div>
      <PluginSkillsList list={pluginSkills} search={search} />
    </section>
  );
}

function SkillRow({
  columns,
  group,
  busy,
  onRemove,
  onInstall,
  origins,
}: {
  columns: readonly CliRuntime[];
  group: NameGroup;
  busy: ReadonlySet<string>;
  onRemove: (group: NameGroup, scope: RemoveScope) => void;

  onInstall: (group: NameGroup, target: CliRuntime) => void;
  origins?: SkillOriginsView;
}) {
  const folder = group.any.skillDir ?? group.any.path;
  const systemSkill = groupItems(group).every((item) => item.compatibility === "codex" && !item.syncable);
  return (
    <div className="agent-capability-row agent-capability-row--runtimes" style={runtimeRowStyle(columns)}>
      <div style={{ minWidth: 0 }}>
        <div style={rowNameStyle} title={group.name}>
          {group.name}
        </div>
        {group.any.skillDescription ? (
          <div className="capability-description" title={group.any.skillDescription} style={{ ...rowNoteStyle, marginTop: 3 }}>{group.any.skillDescription}</div>
        ) : null}
        <div style={rowMetaStyle}>
          <span style={rowScopeStyle} title={folder}>
            {scopeLabel(group.any)} · {shortPath(folder)}
          </span>
          <EntryFlags group={group} columns={columns} />
        </div>
        {origins ? <SkillOriginLine name={group.name} statuses={originsForGroup(group, origins.index)} view={origins} /> : null}
        {systemSkill ? (
          <div style={{ ...rowNoteStyle, marginTop: 3 }}>Included with Codex.</div>
        ) : null}
      </div>
      {columns.map((runtime) => (
        <CliCell key={runtime} group={group} runtime={runtime} busy={busy} onInstall={onInstall} />
      ))}
      <RowActions name={group.name}>
        <RemoveControl
          group={group}
          busy={busy.has(group.sessionKey)}
          protectedTitle="Codara cannot delete this skill."
          onRemove={onRemove}
        />
      </RowActions>
    </div>
  );
}
