/**
 * InstructionBuilder: Resolves an array of AgentInstructionBlock items
 * into a final instruction string.
 *
 * For each block:
 *  - `{ type: 'text', content }` → render template with context
 *  - `{ type: 'prompt_block_ref', id, rules? }` → evaluate ref rules, fetch from storage, evaluate stored block rules, render template
 *  - `{ type: 'prompt_block', content, rules? }` → inline block, evaluate rules, render template
 *
 * Blocks that fail rule evaluation are excluded.
 * Resolved text segments are joined with double newlines.
 */

import type { AgentInstructionBlock, StorageResolvedPromptBlockType, PromptBlocksStorage } from '@mastra/core/storage';

import { renderTemplate } from './template-engine';
import { evaluateRuleGroup } from './rule-evaluator';

export interface InstructionBuilderDeps {
  /** Reads the referenced blocks. Needed unless {@link resolvePromptBlock} answers for them. */
  promptBlocksStorage?: PromptBlocksStorage;
  /**
   * Resolves a referenced block. Defaults to `promptBlocksStorage.getByIdResolved`. Set it when the
   * caller has already read the blocks it needs — a list of agents then costs one read of them
   * rather than one read per reference.
   */
  resolvePromptBlock?: (id: string) => Promise<StorageResolvedPromptBlockType | null | undefined>;
  /** When true, include draft (unpublished) prompt block refs. Used for preview mode. */
  includeDrafts?: boolean;
  /** Include the name and ID of each rendered prompt block reference in agent instructions. */
  includePromptBlockLabels?: boolean;
}

/**
 * Resolves an array of instruction blocks into a final instruction string.
 *
 * @param blocks - Array of instruction block references (text, prompt_block_ref, or inline prompt_block)
 * @param context - Runtime context for template interpolation and rule evaluation
 * @param deps - Dependencies (storage)
 * @returns The resolved instruction string
 */
export async function resolveInstructionBlocks(
  blocks: AgentInstructionBlock[],
  context: Record<string, unknown>,
  deps: InstructionBuilderDeps,
): Promise<string> {
  const segments: string[] = [];

  // Batch-fetch the referenced blocks to avoid N+1 queries. Skip references gated off by their own rules.
  const blockIds = Array.from(
    new Set(
      blocks
        .filter((b): b is Extract<AgentInstructionBlock, { type: 'prompt_block_ref' }> => b.type === 'prompt_block_ref')
        .filter(b => !b.rules || evaluateRuleGroup(b.rules, context))
        .map(b => b.id),
    ),
  );

  const resolvedBlocksMap = new Map<string, StorageResolvedPromptBlockType>();
  if (blockIds.length > 0) {
    // When includeDrafts is set, resolve the latest version (draft) instead of the published one
    const resolveOptions = deps.includeDrafts ? { status: 'draft' as const } : undefined;
    // A caller that already read the blocks it needs answers for them; otherwise read the store.
    const fetchBlock =
      deps.resolvePromptBlock ??
      (async (id: string) => (await deps.promptBlocksStorage?.getByIdResolved(id, resolveOptions)) ?? null);
    // Fetch all blocks in parallel
    const fetchResults = await Promise.all(blockIds.map(id => fetchBlock(id)));
    for (let i = 0; i < blockIds.length; i++) {
      const result = fetchResults[i];
      if (result) {
        resolvedBlocksMap.set(blockIds[i]!, result);
      }
    }
  }

  for (const block of blocks) {
    if (block.type === 'text') {
      // Static text blocks: render template, always included
      const rendered = renderTemplate(block.content, context);
      if (rendered.trim()) {
        segments.push(rendered);
      }
      continue;
    }

    if (block.type === 'prompt_block') {
      // Inline prompt block: evaluate rules and render template directly
      if (block.rules) {
        const passes = evaluateRuleGroup(block.rules, context);
        if (!passes) {
          continue;
        }
      }

      const rendered = renderTemplate(block.content, context);
      if (rendered.trim()) {
        segments.push(rendered);
      }
      continue;
    }

    // Prompt block reference (prompt_block_ref)
    // Per-usage rules on the ref gate this placement of the shared block (e.g. as a fallback)
    if (block.rules && !evaluateRuleGroup(block.rules, context)) {
      continue;
    }

    const resolved = resolvedBlocksMap.get(block.id);
    if (!resolved) {
      // Block not found in storage — skip silently
      continue;
    }

    // Only include published blocks (unless in preview/draft mode)
    if (!deps.includeDrafts && resolved.status !== 'published') {
      continue;
    }

    // The stored block's own rules must also pass
    if (resolved.rules) {
      const passes = evaluateRuleGroup(resolved.rules, context);
      if (!passes) {
        continue;
      }
    }

    // Render template content
    const rendered = renderTemplate(resolved.content, context);
    if (rendered.trim()) {
      segments.push(
        deps.includePromptBlockLabels
          ? `Prompt block: ${JSON.stringify(resolved.name)} (ID: ${JSON.stringify(resolved.id)})\n${rendered}`
          : rendered,
      );
    }
  }

  return segments.join('\n\n');
}
