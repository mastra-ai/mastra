import type { PlatformApi } from '../provisioning/index';

/** What a managed agent may do with team context. */
export interface PlatformAgentTeamSettings {
  /** Whether the agent may edit its own relationship notes. */
  editOwnNotes: boolean;
  /** Whether the agent may edit the project guidance. */
  editProjectGuidance: boolean;
  /** How many tokens of team context the agent sees each turn. */
  teamContextTokens: number;
}

/** A managed agent in the project team. */
export interface PlatformAgentTeamManagedAgent {
  id: string;
  kind: 'managed';
  name: string;
  /** The agents it may message, by ID; `null` means it may message every agent. */
  connections: string[] | null;
  settings: PlatformAgentTeamSettings;
}

/**
 * A deployed agent, from one of the project's deploys, that a managed agent's allowlist names.
 * Its ID is its address, `deploy:<environmentId>:<key>`. The Platform keeps no connections or
 * settings for it.
 */
export interface PlatformAgentTeamDeployedAgent {
  id: string;
  kind: 'deployed';
  name: string;
}

export type PlatformAgentTeamAgent = PlatformAgentTeamManagedAgent | PlatformAgentTeamDeployedAgent;

/** The project's one agent team, as `MastraProject.agentTeam.get()` returns it. */
export interface PlatformAgentTeam {
  /** The project guidance, which applies to the whole team; empty when none is set. */
  guidance: string;
  /** Whether the project has Knowledge, where relationship notes and guidance are kept. */
  knowledge: boolean;
  /** Every agent in the team, grouped by component, largest component first. */
  agents: PlatformAgentTeamAgent[];
  /**
   * Groups of agents that can reach each other, directly or through others, by their connection
   * allowlists: agent IDs per group, largest group first.
   */
  components: string[][];
}

/**
 * The note agent `from` keeps about agent `to`. `note` is `null` when there is none, it was
 * cleared, or `from` is a deployed agent. `version`, `updatedAt` and `author` come from the
 * note's Knowledge page; older notes kept in agent metadata have none of them.
 */
export interface PlatformAgentRelationshipNote {
  from: string;
  to: string;
  note: string | null;
  /** The note page's version. */
  version?: number;
  /** When the note was last written, as an ISO 8601 date-time. */
  updatedAt?: string;
  /** Who last wrote it: `user:<id>`, `agent:<id>` or `platform`. */
  author?: string;
}

/** Every relationship note with text that involves one agent. */
export interface PlatformAgentRelationships {
  agentId: string;
  /** The notes the agent keeps about other agents; empty for a deployed agent. */
  own: PlatformAgentRelationshipNote[];
  /** The notes managed agents keep about it. */
  about: PlatformAgentRelationshipNote[];
}

/** The Platform's `GET /agents/teams` response, which lists each connected component as a team. */
interface TeamsResponse {
  teams: { members: { id: string; kind: 'managed' | 'deployed'; name: string }[] }[];
  settings: Record<string, PlatformAgentTeamSettings>;
  connections: Record<string, string[] | null>;
  knowledge: boolean;
  guidance: string;
}

/**
 * The project's agent team. A project has one team, with one guidance that applies to the whole
 * team; within it, agents form groups by who their connection allowlists let them message. Each
 * managed agent can also keep a note about each agent it talks to. Notes and guidance live in the
 * project's Knowledge, so writing them needs Knowledge set up for the project.
 *
 * Failed requests throw `MastraPlatformError` with the HTTP `status`, such as 400 (invalid input,
 * such as a note longer than 2,000 characters, guidance longer than 16,000, or a note about the
 * agent itself), 401 (not signed in), 403 (no `agents:write` permission), 404 (agent not found),
 * 409 (no Knowledge), 413 (request too large), 429 (rate limited) or 503 (a Knowledge read failed;
 * retry).
 */
export class PlatformAgentTeamClient {
  readonly #api: PlatformApi;
  readonly #path: string;

  constructor(api: PlatformApi, projectId: string) {
    this.#api = api;
    this.#path = `/v1/server/projects/${encodeURIComponent(projectId)}/agents`;
  }

  /** Reads the project team: its guidance, its agents (managed ones with their connections and settings), and its groups. */
  async get(): Promise<PlatformAgentTeam> {
    const view = await this.#api.request<TeamsResponse>('GET', `${this.#path}/teams`);
    return {
      guidance: view.guidance,
      knowledge: view.knowledge,
      agents: view.teams.flatMap(({ members }) =>
        members.map(
          ({ id, kind, name }): PlatformAgentTeamAgent =>
            kind === 'deployed'
              ? { id, kind, name }
              : { id, kind, name, connections: view.connections[id] ?? null, settings: view.settings[id]! },
        ),
      ),
      components: view.teams.map(({ members }) => members.map(member => member.id)),
    };
  }

  /** Reads the note agent `from` keeps about agent `to`. */
  async getRelationshipNote(from: string, to: string): Promise<PlatformAgentRelationshipNote> {
    return this.#api.request<PlatformAgentRelationshipNote>('GET', this.#notePath(from, to));
  }

  /** Lists the notes agent `agentId` keeps about others and the notes others keep about it. */
  async listRelationshipNotes(agentId: string): Promise<PlatformAgentRelationships> {
    return this.#api.request<PlatformAgentRelationships>(
      'GET',
      `${this.#path}/${encodeURIComponent(agentId)}/relationships`,
    );
  }

  /** Sets the note agent `from` keeps about agent `to`, in markdown. `from` must be a managed agent. */
  async setRelationshipNote(from: string, to: string, note: string): Promise<void> {
    await this.#putNote(from, to, note);
  }

  /** Removes the note agent `from` keeps about agent `to`. Succeeds when there is none. */
  async clearRelationshipNote(from: string, to: string): Promise<void> {
    await this.#putNote(from, to, null);
  }

  /** Replaces the project guidance, which applies to the whole team, in markdown. An empty string clears it. */
  async setGuidance(body: string): Promise<void> {
    await this.#api.request('PUT', `${this.#path}/guidance`, { body });
  }

  #putNote(from: string, to: string, note: string | null) {
    return this.#api.request('PUT', this.#notePath(from, to), { note });
  }

  #notePath(from: string, to: string) {
    return `${this.#path}/relationships/${encodeURIComponent(from)}/${encodeURIComponent(to)}`;
  }
}
