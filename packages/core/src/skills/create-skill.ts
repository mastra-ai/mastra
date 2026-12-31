/**
 * createSkill() — factory for creating inline skills in code.
 *
 * Creates a Skill object that can be passed to an Agent's `skills` config
 * without requiring a Workspace or filesystem.
 *
 * @example
 * ```typescript
 * import { createSkill } from '@mastra/core/skills';
 *
 * const reviewSkill = createSkill({
 *   name: 'code-review',
 *   description: 'Use when reviewing code changes.',
 *   instructions: `
 *     When reviewing code:
 *     1. Check for correctness
 *     2. Check for style consistency
 *     3. Look for potential bugs
 *   `,
 *   references: {
 *     'checklist.md': '# Review Checklist\n...',
 *   },
 *   scripts: {
 *     'lint.sh': '#!/bin/sh\npnpm lint',
 *   },
 * });
 * ```
 */

import { validateSkillMetadata } from '../workspace/skills/schemas';
import type { InlineSkill, InlineSkillInput } from './types';

/**
 * Create an inline skill from code — no filesystem needed.
 *
 * The returned object implements the `Skill` interface and can be passed
 * directly to an Agent's `skills` config or used anywhere a `Skill` is expected.
 *
 * @throws Error if the skill metadata fails validation
 */
export function createSkill(input: InlineSkillInput): InlineSkill {
  const { name, description, instructions, license, compatibility, metadata } = input;
  const references = input.references ?? {};
  const scripts = input.scripts ?? {};
  const assets = input.assets ?? {};

  // Validate metadata (same checks as filesystem-discovered skills)
  const validation = validateSkillMetadata({
    metadata: { name, description, license, compatibility, 'user-invocable': input['user-invocable'], metadata },
    instructions,
  });

  const errors = [
    ...validation.errors,
    ...invalidFilePaths('references', references),
    ...invalidFilePaths('scripts', scripts),
    ...invalidFilePaths('assets', assets),
  ];
  if (errors.length > 0) {
    throw new Error(`Invalid skill "${name}": ${errors.join('; ')}`);
  }

  return {
    __inline: true as const,
    __referenceContents: references,
    __scriptContents: scripts,
    __assetContents: assets,
    name,
    description,
    instructions,
    license,
    compatibility,
    'user-invocable': input['user-invocable'],
    metadata,
    // Inline skills use a synthetic path: `inline/<name>`
    path: `inline/${name}`,
    source: { type: 'local', projectPath: `inline/${name}` },
    references: Object.keys(references),
    scripts: Object.keys(scripts),
    assets: Object.keys(assets),
  };
}

/**
 * File keys are paths inside the skill's `references/`, `scripts/`, or `assets/`
 * directory, so they must be relative, use `/` separators, stay inside it, and
 * never name both a file and a directory.
 */
function invalidFilePaths(dir: string, files: Record<string, unknown>): string[] {
  const keys = Object.keys(files);
  const errors: string[] = [];
  for (const key of keys) {
    if (key.includes('\\')) {
      errors.push(`${dir}: "${key}" must use / to separate directories`);
    } else if (
      key.startsWith('/') ||
      /^[a-zA-Z]:/.test(key) ||
      key.split('/').some(segment => ['', '.', '..'].includes(segment))
    ) {
      errors.push(`${dir}: "${key}" must be a relative file path inside ${dir}/`);
    } else if (keys.some(other => other.startsWith(`${key}/`))) {
      errors.push(`${dir}: "${key}" is both a file and a directory`);
    }
  }
  return errors;
}

/**
 * Type guard: is this skill an inline skill (from createSkill)?
 */
export function isInlineSkill(skill: unknown): skill is InlineSkill {
  return typeof skill === 'object' && skill !== null && '__inline' in skill && (skill as InlineSkill).__inline === true;
}
