import type { MastraClient } from '@mastra/client-js';

/**
 * A stored skill as the Platform returns it: the instructions managed agents load by name, with
 * lifecycle and authorship around them. Dates are ISO strings over HTTP.
 */
export interface PlatformStoredSkill {
  id: string;
  status: 'draft' | 'published' | 'archived';
  name: string;
  /** What the skill does and when an agent should reach for it. */
  description: string;
  /** The skill's markdown body. */
  instructions: string;
  visibility?: 'private' | 'public';
  authorId?: string;
  activeVersionId?: string;
  references?: string[];
  scripts?: string[];
  assets?: string[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** What creating a stored skill takes: a name, when-to-use description, and markdown instructions. */
export interface CreatePlatformSkillInput {
  /** Stable id. Derived from the name when omitted. */
  id?: string;
  name: string;
  description: string;
  instructions: string;
  /** `private` (owner/admin only) or `public` (any reader). */
  visibility?: 'private' | 'public';
  metadata?: Record<string, unknown>;
}

/** Partial update of a stored skill. Omitted fields keep their value. */
export type UpdatePlatformSkillInput = Partial<Omit<CreatePlatformSkillInput, 'id'>>;

/** Filters for {@link PlatformSkills.list}. One page at a time; the result says whether more remain. */
export interface PlatformSkillListParams {
  page?: number;
  perPage?: number;
  status?: 'draft' | 'published' | 'archived';
  /** The list route only filters to public skills; private ones always list for their owner. */
  visibility?: 'public';
}

/** One page of stored skills plus whether more pages remain. */
export interface PlatformSkillPage {
  skills: PlatformStoredSkill[];
  total: number;
  hasMore: boolean;
}

/**
 * A Mastra Platform project's stored skills — reusable instruction sets managed agents attach by
 * reference (an agent's config names the skills it carries).
 *
 * Served by the project's Managed Agents runtime over `@mastra/server`'s stored-skills routes at
 * `/agents/stored/skills`. Reads need `agents:read`; writes need the agents write permission.
 *
 * @example
 * ```ts
 * const skill = await project.skills.create({
 *   name: 'Release notes',
 *   description: 'How this team writes release notes.',
 *   instructions: '# Release notes\n…',
 * });
 * await project.skills.update(skill.id, { instructions: '# Release notes (v2)\n…' });
 * ```
 */
export class PlatformSkills {
  readonly #client: MastraClient;

  constructor(client: MastraClient) {
    this.#client = client;
  }

  #path(skillId?: string): string {
    return skillId === undefined ? '/agents/stored/skills' : `/agents/stored/skills/${encodeURIComponent(skillId)}`;
  }

  /** Lists stored skills, one page at a time. */
  async list(params: PlatformSkillListParams = {}): Promise<PlatformSkillPage> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
    const search = query.toString();
    const page = await this.#client.request<PlatformSkillPage>(search ? `${this.#path()}?${search}` : this.#path());
    // Narrow to the declared page shape; the route also returns `page`/`perPage` echoes.
    return { skills: page.skills, total: page.total, hasMore: page.hasMore };
  }

  /** Creates a stored skill. New skills start as drafts owned by the caller. */
  async create(input: CreatePlatformSkillInput): Promise<PlatformStoredSkill> {
    return this.#client.request<PlatformStoredSkill>(this.#path(), { method: 'POST', body: input });
  }

  /** Partially updates a stored skill. 404 when it does not exist. */
  async update(skillId: string, input: UpdatePlatformSkillInput): Promise<PlatformStoredSkill> {
    return this.#client.request<PlatformStoredSkill>(this.#path(skillId), { method: 'PATCH', body: input });
  }

  /** Permanently deletes a stored skill. 404 when it does not exist. */
  async delete(skillId: string): Promise<void> {
    await this.#client.request(this.#path(skillId), { method: 'DELETE' });
  }
}
