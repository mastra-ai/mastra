import type { SourcePickerGroup } from './intake-source-picker';

export interface LinearProjectTeam {
  id: string;
  /** Short team key, e.g. `ENG`. */
  key: string;
  name: string;
}

export interface LinearProject {
  id: string;
  name: string;
  /** Project state, e.g. `planned` / `started` / `paused` / `completed`. */
  state: string;
  /** Teams the project belongs to (the picker groups by these). */
  teams: LinearProjectTeam[];
}

/** A Linear team, selectable as an intake source in its own right. */
export interface LinearTeam {
  id: string;
  /** Short team key, e.g. `ENG`. */
  key: string;
  name: string;
  /** Opaque backend-generated intake source id. */
  sourceId?: string;
  /** Present when a backend spans more than one Linear workspace. */
  workspaceId?: string;
}

export const LINEAR_TEAM_SOURCE_PREFIX = 'linear-team:';

/**
 * Resolve the opaque intake source id for a whole Linear team. New backends
 * provide it explicitly; the raw-id form preserves older self-managed DTOs.
 */
export function linearTeamSourceId(team: Pick<LinearTeam, 'id' | 'sourceId'>): string {
  return team.sourceId ?? `${LINEAR_TEAM_SOURCE_PREFIX}${team.id}`;
}

export function isLinearTeamSourceId(sourceId: string): boolean {
  return sourceId.startsWith(LINEAR_TEAM_SOURCE_PREFIX);
}

/**
 * Workspace a platform-managed Linear source belongs to. Those source IDs are
 * `linear-project:` / `linear-team:` followed by base64url JSON carrying
 * `workspaceId`; any other shape yields `null`.
 */
export function linearSourceWorkspaceId(sourceId: string): string | null {
  const encoded = /^linear-(?:project|team):(.+)$/.exec(sourceId)?.[1];
  if (!encoded) return null;
  try {
    const value: unknown = JSON.parse(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')));
    if (value && typeof value === 'object' && 'workspaceId' in value && typeof value.workspaceId === 'string') {
      return value.workspaceId || null;
    }
    return null;
  } catch {
    return null;
  }
}

export function groupLinearSourcesByTeam(
  projects: LinearProject[],
  teams: LinearTeam[],
  selectedIds: string[] | null,
): SourcePickerGroup[] {
  const selected = new Set(selectedIds ?? []);
  const teamById = new Map(teams.map(team => [team.id, team]));
  const byTeam = new Map<string, SourcePickerGroup>();
  const orphans: LinearProject[] = [];

  const ensureGroup = (teamId: string, teamName: string): SourcePickerGroup => {
    const existing = byTeam.get(teamId);
    if (existing) return existing;
    // Project metadata lacks the backend's opaque team source ID.
    const team = teamById.get(teamId);
    const group: SourcePickerGroup = {
      id: teamId,
      label: teamName,
      items: team ? [{ id: linearTeamSourceId(team), label: `All issues in ${teamName}` }] : [],
    };
    byTeam.set(teamId, group);
    return group;
  };

  for (const team of teams) ensureGroup(team.id, team.name);

  for (const project of projects) {
    if (project.teams.length === 0) {
      orphans.push(project);
      continue;
    }
    for (const team of project.teams) {
      const group = ensureGroup(team.id, teamById.get(team.id)?.name ?? team.name);
      const knownTeam = teamById.get(team.id);
      const teamSelected = knownTeam ? selected.has(linearTeamSourceId(knownTeam)) : false;
      const projectSelected = selected.has(project.id);
      group.items.push({
        id: project.id,
        label: project.name,
        ...(teamSelected ? { hint: projectSelected ? 'project takes precedence' : 'included via team' } : {}),
      });
    }
  }

  const groups = [...byTeam.values()].sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''));
  if (orphans.length) {
    groups.push({
      id: 'no-team',
      label: 'No team',
      items: orphans.map(project => ({ id: project.id, label: project.name })),
    });
  }
  return groups;
}

export interface DisconnectedLinearWorkspace {
  workspaceId: string;
  sourceIds: string[];
}

/**
 * Split saved Linear sources into ones the picker can show and ones from a
 * workspace that is no longer connected. Connected workspaces are read off the
 * live project and team IDs; a saved ID from any other workspace has no name
 * to show, so it is collapsed into one row per workspace instead.
 */
export function partitionLinearSources(
  selectedIds: string[] | null,
  groups: SourcePickerGroup[],
): { selectedIds: string[]; disconnected: DisconnectedLinearWorkspace[] } {
  const listedIds = new Set(groups.flatMap(group => group.items.map(item => item.id)));
  const connectedWorkspaces = new Set(
    [...listedIds].map(linearSourceWorkspaceId).filter((id): id is string => id !== null),
  );
  const visible: string[] = [];
  const byWorkspace = new Map<string, string[]>();
  for (const id of selectedIds ?? []) {
    const workspaceId = listedIds.has(id) ? null : linearSourceWorkspaceId(id);
    if (workspaceId === null || connectedWorkspaces.has(workspaceId)) {
      visible.push(id);
      continue;
    }
    byWorkspace.set(workspaceId, [...(byWorkspace.get(workspaceId) ?? []), id]);
  }
  return {
    selectedIds: visible,
    disconnected: [...byWorkspace].map(([workspaceId, sourceIds]) => ({ workspaceId, sourceIds })),
  };
}
