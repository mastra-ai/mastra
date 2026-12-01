/**
 * Types for agent-level skills — skills without a Workspace.
 *
 * These types let users attach skills directly to an Agent via `createSkill()`
 * or filesystem paths, without needing a full Workspace with filesystem/sandbox.
 */

import type { TracingContext } from '../observability/types';
import type { RequestContext } from '../request-context';
import type { Skill, SkillMetadata, SkillFormat, WorkspaceSkills } from '../workspace/skills/types';

// =============================================================================
// Inline Skill Definition
// =============================================================================

/**
 * Loads a bundled skill file's content when the agent reads it.
 *
 * The loader runs on every read and its result is not cached; memoize inside
 * the loader if the content is expensive to produce.
 */
export type SkillFileLoader<T> = () => T | Promise<T>;

/**
 * Input for `createSkill()` — a code-defined skill with no filesystem dependency.
 */
export interface InlineSkillInput {
  /** Skill name (1-64 chars, lowercase letters/numbers/hyphens) */
  name: string;
  /** Description of what the skill does and when to use it (1-1024 chars) */
  description: string;
  /** Markdown instructions (the body of SKILL.md) */
  instructions: string;
  /** Optional license */
  license?: string;
  /** Optional compatibility requirements */
  compatibility?: unknown;
  /** Whether this skill should be directly invokable by users. Defaults to true. */
  'user-invocable'?: boolean;
  /** Optional arbitrary metadata */
  metadata?: Record<string, unknown>;
  /**
   * Optional bundled reference files, keyed by relative path.
   * These are served in-memory via skill_read without touching the filesystem.
   * A value can be a {@link SkillFileLoader} that runs only when the agent reads
   * the file. Loader-backed references are not included in skill search.
   *
   * @example
   * ```typescript
   * references: {
   *   'checklist.md': '# Review Checklist\n- Check correctness\n...',
   *   'style-guide.md': '# Style Guide\n...',
   * }
   * ```
   */
  references?: Record<string, string | SkillFileLoader<string>>;
  /**
   * Optional bundled script files, keyed by path relative to `scripts/`.
   * Served in-memory via skill_read as `scripts/<path>`. A value can be a
   * {@link SkillFileLoader} that runs only when the agent reads the file.
   */
  scripts?: Record<string, string | SkillFileLoader<string>>;
  /**
   * Optional bundled asset files, keyed by path relative to `assets/`.
   * Values can be text or binary content; supported images and PDFs are
   * returned to the model as media by skill_read. A value can be a
   * {@link SkillFileLoader} that runs only when the agent reads the file.
   *
   * @example
   * ```typescript
   * assets: {
   *   'logo.png': () => readFile('./logo.png'),
   *   'guide.pdf': async () => (await db.files.get('brand-guide')).bytes,
   * }
   * ```
   */
  assets?: Record<string, string | Uint8Array | SkillFileLoader<string | Uint8Array>>;
}

/**
 * A fully resolved inline skill — the output of `createSkill()`.
 * Implements the `Skill` interface so it can be used anywhere a Skill is expected.
 */
export interface InlineSkill extends Skill {
  /** Marker to distinguish inline skills from filesystem-discovered skills */
  readonly __inline: true;
  /** Bundled reference file contents (keyed by path relative to `references/`) */
  readonly __referenceContents: Record<string, string | SkillFileLoader<string>>;
  /** Bundled script file contents (keyed by path relative to `scripts/`); absent on skills from earlier versions */
  readonly __scriptContents?: Record<string, string | SkillFileLoader<string>>;
  /** Bundled asset file contents (keyed by path relative to `assets/`); absent on skills from earlier versions */
  readonly __assetContents?: Record<string, string | Uint8Array | SkillFileLoader<string | Uint8Array>>;
}

// =============================================================================
// Agent-Level Skills Config
// =============================================================================

/**
 * A single skill input: either a path string (resolved from disk) or an inline skill.
 */
export type SkillInput = string | InlineSkill;

/**
 * Context passed to a dynamic skills resolver.
 *
 * `tracingContext.currentSpan` is only set while skills resolve as part of an
 * agent execution. Metadata reads such as `agent.listSkills()` run outside any
 * span, so resolvers that create child spans must handle it being undefined.
 */
export interface AgentSkillsContext<TRequestContext extends Record<string, any> | unknown = unknown> {
  requestContext: RequestContext<TRequestContext>;
  tracingContext?: TracingContext;
}

/**
 * Resolver for agent-level skills — static array or dynamic function.
 *
 * @example Static skills
 * ```typescript
 * skills: [
 *   './skills/review',
 *   createSkill({ name: 'faq', description: '...', instructions: '...' }),
 * ]
 * ```
 *
 * @example Dynamic skills
 * ```typescript
 * skills: ({ requestContext }) => {
 *   const tier = requestContext.get('tier');
 *   return tier === 'premium'
 *     ? ['./skills/basic', './skills/premium']
 *     : ['./skills/basic'];
 * }
 * ```
 */
export type AgentSkillsInput<TRequestContext extends Record<string, any> | unknown = unknown> =
  | SkillInput[]
  | AgentSkillsResolver<TRequestContext>;

/**
 * The dynamic half of {@link AgentSkillsInput} — a function resolving skills per request.
 */
export type AgentSkillsResolver<TRequestContext extends Record<string, any> | unknown = unknown> = (
  context: AgentSkillsContext<TRequestContext>,
) => SkillInput[] | Promise<SkillInput[]>;

export type { Skill, SkillMetadata, SkillFormat, WorkspaceSkills };
