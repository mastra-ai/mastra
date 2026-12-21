import type { PlatformApi } from '../provisioning/index';

/** An agent in a team: a managed agent, or a deployed agent from one of the project's deploys. */
export interface PlatformAgentTeamMember {
  id: string;
  kind: 'managed' | 'deployed';
  name: string;
}

/** Agents that can reach each other, directly or through others, by their connection allowlists. */
export interface PlatformAgentTeam {
  members: PlatformAgentTeamMember[];
}

/** What a managed agent may do with team context. */
export interface PlatformAgentTeamSettings {
  /** Whether the agent may edit its own relationship notes. */
  editOwnNotes: boolean;
  /** Whether the agent may edit the project guidance. */
  editProjectGuidance: boolean;
  /** How many tokens of team context the agent sees each turn. */
  teamContextTokens: number;
}

/** The project's agent teams, as `MastraProject.agentTeams.get()` returns them. */
export interface PlatformAgentTeams {
  /** Teams, largest first. */
  teams: PlatformAgentTeam[];
  /** Team settings of each managed agent, by agent ID. */
  settings: Record<string, PlatformAgentTeamSettings>;
  /** The agents each managed agent may message, by agent ID; `null` means it may message every agent. */
  connections: Record<string, string[] | null>;
  /** Whether the project has Knowledge, where relationship notes and guidance are kept. */
  knowledge: boolean;
  /** The Knowledge page of the project scope, where notes and guidance are kept; `null` until something is written there. */
  projectScopeId: string | null;
  /** The project guidance every agent sees; empty when none is set. */
  guidance: string;
}

/**
 * The project's agent teams: which agents can reach each other, the notes an agent keeps about
 * each agent it talks to, and the guidance every agent in the project sees. Notes and guidance
 * live in the project's Knowledge, so writing them needs Knowledge set up for the project.
 *
 * Failed requests throw `MastraPlatformError` with the HTTP `status`, such as 400 (invalid input,
 * such as a note longer than 2,000 characters or guidance longer than 16,000), 401 (not signed in),
 * 403 (no `agents:write` permission), 404 (agent not found), 409 (no Knowledge), 413 (request
 * too large) or 429 (rate limited).
 */
export class PlatformAgentTeamsClient {
  readonly #api: PlatformApi;
  readonly #path: string;

  constructor(api: PlatformApi, projectId: string) {
    this.#api = api;
    this.#path = `/v1/server/projects/${encodeURIComponent(projectId)}/agents`;
  }

  /** Lists the project's agent teams, each managed agent's team settings and connections, and the project guidance. */
  get(): Promise<PlatformAgentTeams> {
    return this.#api.request<PlatformAgentTeams>('GET', `${this.#path}/teams`);
  }

  /** Sets the note agent `from` keeps about agent `to`, in markdown. `from` must be a managed agent. */
  async setRelationshipNote(from: string, to: string, note: string): Promise<void> {
    await this.#putNote(from, to, note);
  }

  /** Removes the note agent `from` keeps about agent `to`. Succeeds when there is none. */
  async clearRelationshipNote(from: string, to: string): Promise<void> {
    await this.#putNote(from, to, null);
  }

  /** Replaces the project guidance every agent sees, in markdown. An empty string clears it. */
  async setGuidance(body: string): Promise<void> {
    await this.#api.request('PUT', `${this.#path}/guidance`, { body });
  }

  #putNote(from: string, to: string, note: string | null) {
    return this.#api.request(
      'PUT',
      `${this.#path}/relationships/${encodeURIComponent(from)}/${encodeURIComponent(to)}`,
      { note },
    );
  }
}
