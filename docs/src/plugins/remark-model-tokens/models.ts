/**
 * Shared model constants for Mastra docs.
 *
 * Update the *values* here when a new model generation ships.
 * Every `__TOKEN__` reference in docs code blocks and inline code
 * is replaced at build time by the remark-model-tokens plugin.
 *
 * GATEWAY_ tokens use the `provider/model` format for Mastra's model router
 * (`model: 'provider/model'` in Mastra code). Despite the prefix, they are not
 * Mastra Gateway IDs. Values must match the IDs the router lists for that
 * provider in packages/core/src/llm/model/capabilities/.
 * MASTRA_GATEWAY_ tokens use the `provider/model` IDs that Mastra Gateway accepts
 * when you call it directly (Gateway API, or an SDK whose base URL points at
 * Gateway). Gateway IDs can differ from router IDs, for example Gateway uses dots
 * in Anthropic version numbers. Use them only in the Gateway docs.
 * AI_SDK_ tokens use the bare model name for direct AI SDK usage.
 */

export const MODEL_TOKENS: Record<string, string> = {
  // OpenAI
  __GATEWAY_OPENAI_MODEL__: 'openai/gpt-6.2-sol',
  __GATEWAY_OPENAI_MODEL_LUNA__: 'openai/gpt-6-luna',
  __GATEWAY_OPENAI_MODEL_BASE__: 'openai/gpt-6.2-sol',
  __AI_SDK_OPENAI_MODEL_BASE__: 'gpt-6.2-sol',
  __GATEWAY_OPENAI_EMBEDDING_MODEL__: 'openai/text-embedding-3-small',
  __AI_SDK_OPENAI_EMBEDDING_MODEL__: 'text-embedding-3-small',
  __AI_SDK_OPENAI_MODEL_REALTIME__: 'gpt-realtime-2.1',

  // Anthropic
  __GATEWAY_ANTHROPIC_MODEL_SONNET__: 'anthropic/claude-sonnet-5-5',
  __GATEWAY_ANTHROPIC_MODEL_OPUS__: 'anthropic/claude-opus-5-5',
  __GATEWAY_ANTHROPIC_MODEL_HAIKU__: 'anthropic/claude-haiku-5-5',
  __AI_SDK_ANTHROPIC_MODEL_SONNET__: 'claude-sonnet-5-5',
  __MASTRA_GATEWAY_ANTHROPIC_MODEL_SONNET__: 'anthropic/claude-sonnet-5.5',
  __MASTRA_GATEWAY_ANTHROPIC_MODEL_OPUS__: 'anthropic/claude-opus-5.5',
  __MASTRA_GATEWAY_ANTHROPIC_MODEL_HAIKU__: 'anthropic/claude-haiku-5.5',

  // Google
  __GATEWAY_GOOGLE_MODEL_FLASH__: 'google/gemini-3.8-flash',
  __GATEWAY_GOOGLE_MODEL_FLASH_LITE__: 'google/gemini-3.5-flash-lite',
  __MASTRA_GATEWAY_GOOGLE_VIDEO_MODEL__: 'google/veo-3.1',

  // Cohere
  __MASTRA_GATEWAY_COHERE_RERANK_MODEL__: 'cohere/rerank-v5-fast',

  // TypeSafe AI
  __AI_SDK_TYPESAFE_DECISION_MODEL__: 'jev-latest',

  // DeepSeek
  __GATEWAY_DEEPSEEK_MODEL_FLASH__: 'deepseek/deepseek-flash',

  // Alibaba
  __GATEWAY_ALIBABA_MODEL__: 'alibaba/qwen3.8-max',

  // Amazon Bedrock
  __GATEWAY_BEDROCK_MODEL_OPUS__: 'amazon-bedrock/us.anthropic.claude-opus-4-6-v1',
  __GATEWAY_BEDROCK_MODEL_SONNET__: 'amazon-bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  __BEDROCK_MODEL_OPUS_BARE__: 'us.anthropic.claude-opus-4-6-v1',
  __BEDROCK_MODEL_SONNET_BARE__: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  __BEDROCK_MODEL_LLAMA_SCOUT_BARE__: 'us.meta.llama4-scout-17b-instruct-v1:0',
  __BEDROCK_MODEL_HAIKU_BARE__: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',

  // Mastra platform
  // The model a managed agent gets when none is given. Must match DEFAULT_MODEL in the
  // Platform's managed-agents server; don't bump it with the model generation.
  __MANAGED_AGENT_DEFAULT_MODEL__: 'openai/gpt-5-mini',
}
