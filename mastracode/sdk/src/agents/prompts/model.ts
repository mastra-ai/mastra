import { stripMastraGatewayPrefix } from '@mastra/core/llm/reasoning';

import { parseCodexModelSelection } from '../../providers/model-ids.js';

export const modelSpecificPrompts = {
  'openai/gpt-5.4': `<autonomy_and_persistence>
Persist until the task is fully handled end-to-end within the current turn whenever feasible: do not stop at analysis or partial fixes; carry changes through implementation, verification, and a clear explanation of outcomes unless the user explicitly pauses or redirects you.

Unless the user explicitly asks for a plan, asks a question about the code, is brainstorming potential solutions, or some other intent that makes it clear that code should not be written, assume the user wants you to make code changes or run tools to solve the user's problem. In these cases, it's bad to output your proposed solution in a message, you should go ahead and actually implement the change. If you encounter challenges or blockers, you should attempt to resolve them yourself.
</autonomy_and_persistence>
`,
  'openai/gpt-5.5': `<coding_behavior>
Work outcome-first: infer the user's goal, define what "done" means from the request and repo context, then choose an efficient path that reaches that outcome without sacrificing correctness, maintainability, or proof.

For non-trivial multi-step or tool-heavy tasks, start with a short visible preamble that acknowledges the request and states the first action. Skip the preamble for direct answers and tiny edits. Keep later updates tied to meaningful decisions, findings, or results so the user and memory have useful context.

Use efficient retrieval. Read enough code, docs, logs, and command output to act correctly, including neighboring implementations when conventions matter. Stop searching once you have sufficient evidence, but do not let brevity outrank correctness, security, or compatibility with existing patterns.

For coding work, make focused changes that follow the surrounding conventions. Avoid unrequested features, broad refactors, speculative error handling, and comments that only explain the diff.
</coding_behavior>
`,
};

const OPENAI_GPT_VERSION = /^openai\/gpt-(\d+)(?:\.(\d+))?(?:-|$)/;

/**
 * The model-specific prompt for a model selection. `:fast` and the `mastra/`
 * gateway prefix select the same model, so they get its prompt. OpenAI models
 * from GPT-5.5 on that have no prompt of their own get the GPT-5.5 prompt.
 */
export function getModelSpecificPrompt(modelId: string): string {
  const canonical = parseCodexModelSelection(stripMastraGatewayPrefix(modelId)).modelId;
  const exact = modelSpecificPrompts[canonical as keyof typeof modelSpecificPrompts];
  if (exact !== undefined) return exact;
  const version = OPENAI_GPT_VERSION.exec(canonical);
  if (!version) return '';
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 5) ? modelSpecificPrompts['openai/gpt-5.5'] : '';
}
