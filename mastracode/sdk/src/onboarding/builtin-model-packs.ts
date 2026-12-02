const anthropicBuild = 'anthropic/claude-fable-5-2';
const anthropicFast = 'anthropic/claude-haiku-5-5';
const openaiBuild = 'openai/gpt-6.1-sol';
const openaiFast = 'openai/gpt-6-luna';

/** Built-in defaults by canonical model provider, independent of credentials or saved settings. */
export const BUILTIN_MODEL_PACKS = {
  anthropic: { build: anthropicBuild, plan: anthropicBuild, fast: anthropicFast, om: anthropicFast },
  openai: { build: openaiBuild, plan: openaiBuild, fast: openaiFast, om: openaiFast },
  'github-copilot': {
    // The adapter supports Chat Completions, not Anthropic-shaped Copilot endpoints.
    build: 'github-copilot/gpt-4.1',
    plan: 'github-copilot/gemini-2.5-pro',
    fast: 'github-copilot/grok-code-fast-1',
  },
  'kimi-code-plan-cn': { build: 'kimi-code-plan-cn/kimi-for-coding' },
  xai: { build: 'xai/grok-4.7' },
  mastra: { build: 'mastra/anthropic/claude-opus-5.5' },
  google: { om: 'google/gemini-3.8-flash' },
  deepseek: { om: 'deepseek/deepseek-flash' },
} as const;

const packs: Readonly<Record<string, Partial<Record<'build' | 'plan' | 'fast' | 'om', string>>>> = BUILTIN_MODEL_PACKS;

/** The model to prefer for a fresh Factory, if its provider catalog offers it. */
export function getBuiltinBuildModel(providerId: string): string | undefined {
  return Object.hasOwn(packs, providerId) ? packs[providerId]?.build : undefined;
}
