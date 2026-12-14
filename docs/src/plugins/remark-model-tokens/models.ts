/**
 * Shared model constants for Mastra docs.
 *
 * Update the *values* here when a new model generation ships.
 * Every `__TOKEN__` reference in docs code blocks and inline code
 * is replaced at build time by the remark-model-tokens plugin.
 *
 * Model IDs live in one slot registry so every ID the same model needs stays
 * in sync. Each slot derives the tokens for the context the code runs in:
 *
 * - ROUTER_ tokens use the `provider/model` format for Mastra's model router
 *   (`model: 'provider/model'` in Mastra code with the provider's own key).
 *   Values must match the IDs the router lists for that provider in
 *   packages/core/src/llm/model/capabilities/.
 * - GATEWAY_API_ tokens use the IDs Mastra Gateway accepts when you call its
 *   HTTP API directly or point an SDK's base URL at it. Gateway IDs can differ
 *   from router IDs, for example Gateway uses dots in Anthropic version numbers.
 * - MASTRA_GATEWAY_ tokens add the `mastra/` prefix for a Mastra agent calling
 *   through Gateway. The prefix is derived from the Gateway API ID, never
 *   concatenated by hand, because the two namespaces can differ.
 * - AI_SDK_ tokens use the bare model name for direct AI SDK usage.
 */

export type ModelProvider =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'alibaba'
  | 'deepseek'
  | 'xai'
  | 'zai'
  | 'moonshot'
  | 'minimax'
  | 'mastra'

export type ModelKind = 'chat' | 'embedding'

type ProviderIcon = { type: 'remote'; src: string } | { type: 'local'; src: string }

type ModelSlot = {
  /** ID accepted by the Mastra model router with the provider's own key. */
  router?: string
  /** ID accepted by the Gateway HTTP API. Defaults to `router` when omitted. */
  gatewayApi?: string
  /** Bare model name for direct AI SDK usage. */
  bare?: string
  label?: string
  provider?: ModelProvider
  kind?: ModelKind
  /** Include this slot in the client-side code block model picker. */
  curated?: boolean
}

type ModelProviderInfo = { label: string; icon: ProviderIcon; darkInvert?: boolean }

export const MODEL_PROVIDERS: Record<ModelProvider, ModelProviderInfo> = {
  openai: {
    label: 'OpenAI',
    icon: { type: 'remote', src: 'https://svgl.app/library/openai.svg' },
    darkInvert: true,
  },
  anthropic: {
    label: 'Anthropic',
    icon: { type: 'remote', src: 'https://cdn.simpleicons.org/anthropic?viewbox=auto&size=28' },
    darkInvert: true,
  },
  google: {
    label: 'Google',
    icon: { type: 'remote', src: 'https://cdn.simpleicons.org/googlegemini?viewbox=auto&size=28' },
  },
  alibaba: {
    label: 'Alibaba',
    icon: { type: 'remote', src: 'https://cdn.simpleicons.org/alibabacloud?viewbox=auto&size=28' },
  },
  deepseek: {
    label: 'DeepSeek',
    icon: { type: 'remote', src: 'https://cdn.simpleicons.org/deepseek?viewbox=auto&size=28' },
  },
  xai: {
    label: 'xAI',
    icon: { type: 'remote', src: 'https://svgl.app/library/xai_light.svg' },
    darkInvert: true,
  },
  zai: {
    label: 'Z.ai',
    icon: { type: 'remote', src: 'https://unpkg.com/@lobehub/icons-static-svg/icons/zai.svg' },
    darkInvert: true,
  },
  moonshot: {
    label: 'Moonshot',
    icon: { type: 'remote', src: 'https://cdn.simpleicons.org/moonshotai?viewbox=auto&size=28' },
    darkInvert: true,
  },
  minimax: {
    label: 'MiniMax',
    icon: { type: 'remote', src: 'https://cdn.simpleicons.org/minimax?viewbox=auto&size=28' },
  },
  mastra: { label: 'Mastra Gateway', icon: { type: 'local', src: '/img/integrations/mastra.svg' }, darkInvert: true },
}

const SLOTS: Record<string, ModelSlot> = {
  OPENAI_MODEL: {
    router: 'openai/gpt-6.2-sol',
    gatewayApi: 'openai/gpt-6.2-sol',
    bare: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    provider: 'openai',
    kind: 'chat',
    curated: true,
  },
  OPENAI_MODEL_LUNA: {
    router: 'openai/gpt-6-luna',
    gatewayApi: 'openai/gpt-6-luna',
    bare: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    provider: 'openai',
    kind: 'chat',
    curated: true,
  },
  OPENAI_EMBEDDING_MODEL: {
    router: 'openai/text-embedding-3-small',
    gatewayApi: 'openai/text-embedding-3-small',
    bare: 'text-embedding-3-small',
    label: 'Text Embedding 3 Small',
    provider: 'openai',
    kind: 'embedding',
    curated: true,
  },
  OPENAI_MODEL_REALTIME: { bare: 'gpt-realtime-2.1' },
  GOOGLE_MODEL_LIVE: { bare: 'gemini-3.1-flash-live-preview' },
  GOOGLE_EMBEDDING_MODEL: { bare: 'gemini-embedding-001' },

  ANTHROPIC_MODEL_SONNET: {
    router: 'anthropic/claude-sonnet-5-5',
    gatewayApi: 'anthropic/claude-sonnet-5.5',
    bare: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    kind: 'chat',
    curated: true,
  },
  ANTHROPIC_MODEL_OPUS: {
    router: 'anthropic/claude-opus-5-5',
    gatewayApi: 'anthropic/claude-opus-5.5',
    bare: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    provider: 'anthropic',
    kind: 'chat',
    curated: true,
  },
  ANTHROPIC_MODEL_HAIKU: {
    router: 'anthropic/claude-haiku-5-5',
    gatewayApi: 'anthropic/claude-haiku-5.5',
    bare: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    provider: 'anthropic',
    kind: 'chat',
    curated: true,
  },

  GOOGLE_MODEL_FLASH: {
    router: 'google/gemini-3.8-flash',
    gatewayApi: 'google/gemini-3.8-flash',
    bare: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    provider: 'google',
    kind: 'chat',
    curated: true,
  },
  GOOGLE_VIDEO_MODEL: { gatewayApi: 'google/veo-3.1' },

  COHERE_RERANK_MODEL: { gatewayApi: 'cohere/rerank-v5-fast' },

  TYPESAFE_DECISION_MODEL: { bare: 'jev-latest' },

  BEDROCK_MODEL_OPUS: { router: 'amazon-bedrock/us.anthropic.claude-opus-4-6-v1' },
  BEDROCK_MODEL_SONNET: { router: 'amazon-bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
}

type CuratedChatModel = {
  slot: string
  provider: ModelProvider
  label: string
  router: string
  /** Defaults to the router ID. Gateway can use different punctuation or a provider alias. */
  gatewayApi?: string
}

/**
 * Additional models offered by the client-side picker. Tokens are derived for
 * every entry, so docs can reference any of these with `__ROUTER_*__` or
 * `__MASTRA_GATEWAY_*__` without another registry edit.
 */
const CURATED_CHAT_MODELS: CuratedChatModel[] = [
  // OpenAI — current 6.x generation only
  { slot: 'OPENAI_MODEL_SOL_FAST', provider: 'openai', label: 'GPT-6.2 Sol Fast', router: 'openai/gpt-6.2-sol-fast' },
  { slot: 'OPENAI_MODEL_SOL_PRO', provider: 'openai', label: 'GPT-6.2 Sol Pro', router: 'openai/gpt-6.2-sol-pro' },
  { slot: 'OPENAI_MODEL_ASTRA', provider: 'openai', label: 'GPT-6.2 Astra', router: 'openai/gpt-6.2-astra' },
  {
    slot: 'OPENAI_MODEL_ASTRA_FAST',
    provider: 'openai',
    label: 'GPT-6.2 Astra Fast',
    router: 'openai/gpt-6.2-astra-fast',
  },
  {
    slot: 'OPENAI_MODEL_ASTRA_PRO',
    provider: 'openai',
    label: 'GPT-6.2 Astra Pro',
    router: 'openai/gpt-6.2-astra-pro',
  },

  // Anthropic
  {
    slot: 'ANTHROPIC_MODEL_FABLE_52',
    provider: 'anthropic',
    label: 'Claude Fable 5.2',
    router: 'anthropic/claude-fable-5-2',
    gatewayApi: 'anthropic/claude-fable-5.2',
  },

  // Google
  { slot: 'GOOGLE_MODEL_4_NEON', provider: 'google', label: 'Gemini 4 Neon', router: 'google/gemini-4-neon' },
  {
    slot: 'GOOGLE_MODEL_4_NEON_FAST',
    provider: 'google',
    label: 'Gemini 4 Neon Fast',
    router: 'google/gemini-4-neon-fast',
  },
  { slot: 'GOOGLE_MODEL_4_CARBON', provider: 'google', label: 'Gemini 4 Carbon', router: 'google/gemini-4-carbon' },
  {
    slot: 'GOOGLE_MODEL_4_HYDROGEN',
    provider: 'google',
    label: 'Gemini 4 Hydrogen',
    router: 'google/gemini-4-hydrogen',
  },
  { slot: 'GOOGLE_MODEL_4_ARGON', provider: 'google', label: 'Gemini 4 Argon', router: 'google/gemini-4-argon' },
  {
    slot: 'GOOGLE_MODEL_GEMMA_4_31B',
    provider: 'google',
    label: 'Gemma 4 31B',
    router: 'google/gemma-4-31b-it',
  },
  {
    slot: 'GOOGLE_MODEL_GEMMA_4_26B',
    provider: 'google',
    label: 'Gemma 4 26B',
    router: 'google/gemma-4-26b-a4b-it',
  },

  // xAI
  {
    slot: 'XAI_MODEL_GROK_47',
    provider: 'xai',
    label: 'Grok 4.7',
    router: 'xai/grok-4.7',
    gatewayApi: 'x-ai/grok-4.7',
  },
  {
    slot: 'XAI_MODEL_GROK_46',
    provider: 'xai',
    label: 'Grok 4.6',
    router: 'xai/grok-4.6',
    gatewayApi: 'x-ai/grok-4.6',
  },
  {
    slot: 'XAI_MODEL_GROK_45',
    provider: 'xai',
    label: 'Grok 4.5',
    router: 'xai/grok-4.5',
    gatewayApi: 'x-ai/grok-4.5',
  },
  {
    slot: 'XAI_MODEL_GROK_43',
    provider: 'xai',
    label: 'Grok 4.3',
    router: 'xai/grok-4.3',
    gatewayApi: 'x-ai/grok-4.3',
  },

  // DeepSeek
  {
    slot: 'DEEPSEEK_MODEL_V41_FLASH',
    provider: 'deepseek',
    label: 'DeepSeek V4.1 Flash',
    router: 'deepseek/deepseek-v4.1-flash',
  },
  {
    slot: 'DEEPSEEK_MODEL_V4_PRO',
    provider: 'deepseek',
    label: 'DeepSeek V4 Pro',
    router: 'deepseek/deepseek-v4-pro',
  },
  {
    slot: 'DEEPSEEK_MODEL_V4_FLASH',
    provider: 'deepseek',
    label: 'DeepSeek V4 Flash',
    router: 'deepseek/deepseek-v4-flash',
  },

  // Alibaba / Qwen
  {
    slot: 'ALIBABA_MODEL_QWEN_4_MAX',
    provider: 'alibaba',
    label: 'Qwen4 Max',
    router: 'alibaba/qwen4-max',
  },
  {
    slot: 'ALIBABA_MODEL_QWEN_38_FLASH',
    provider: 'alibaba',
    label: 'Qwen3.8 Flash',
    router: 'alibaba/qwen3.8-flash',
    gatewayApi: 'qwen/qwen3.8-flash',
  },

  // Z.ai / GLM
  {
    slot: 'ZAI_MODEL_GLM_54',
    provider: 'zai',
    label: 'GLM-5.4',
    router: 'z-ai/glm-5.4',
    gatewayApi: 'zai/glm-5.4',
  },
  {
    slot: 'ZAI_MODEL_GLM_53',
    provider: 'zai',
    label: 'GLM-5.3',
    router: 'z-ai/glm-5.3',
  },
  {
    slot: 'ZAI_MODEL_GLM_53_PRIME',
    provider: 'zai',
    label: 'GLM-5.3 Prime',
    router: 'z-ai/glm-5.3-prime',
  },
  {
    slot: 'ZAI_MODEL_GLM_53_FLASH',
    provider: 'zai',
    label: 'GLM-5.3 Flash',
    router: 'z-ai/glm-5.3-flash',
  },

  // Moonshot / Kimi
  {
    slot: 'MOONSHOT_MODEL_KIMI_K3',
    provider: 'moonshot',
    label: 'Kimi K3',
    router: 'moonshotai/kimi-k3',
  },
  {
    slot: 'MOONSHOT_MODEL_KIMI_K3_FAST',
    provider: 'moonshot',
    label: 'Kimi K3 Fast',
    router: 'moonshotai/kimi-k3-fast',
  },
  {
    slot: 'MOONSHOT_MODEL_KIMI_K31_PRO',
    provider: 'moonshot',
    label: 'Kimi K3.1 Pro',
    router: 'moonshotai/kimi-k3.1-pro',
  },
  {
    slot: 'MOONSHOT_MODEL_KIMI_K31_PRO_HIGHSPEED',
    provider: 'moonshot',
    label: 'Kimi K3.1 Pro Highspeed',
    router: 'moonshotai/kimi-k3.1-pro-highspeed',
  },

  // MiniMax
  {
    slot: 'MINIMAX_MODEL_M4',
    provider: 'minimax',
    label: 'MiniMax M4',
    router: 'minimax/minimax-m4',
  },
  {
    slot: 'MINIMAX_MODEL_M3',
    provider: 'minimax',
    label: 'MiniMax M3',
    router: 'minimax/minimax-m3',
  },
  {
    slot: 'MINIMAX_MODEL_M31_FLASH',
    provider: 'minimax',
    label: 'MiniMax M3.1 Flash',
    router: 'minimax/minimax-m3.1-flash',
  },
]
for (const model of CURATED_CHAT_MODELS) {
  SLOTS[model.slot] = {
    router: model.router,
    gatewayApi: model.gatewayApi ?? model.router,
    bare: model.router.slice(model.router.indexOf('/') + 1),
    label: model.label,
    provider: model.provider,
    kind: 'chat',
    curated: true,
  }
}

export type TokenFamily = 'router' | 'gatewayApi' | 'mastraGateway' | 'aiSdk' | 'other'

type ModelTokenInfo = {
  slot: string
  family: TokenFamily
}

function buildModelTokens(slots: Record<string, ModelSlot>) {
  const tokens: Record<string, string> = {}
  const info: Record<string, ModelTokenInfo> = {}

  const add = (token: string, value: string, tokenInfo: ModelTokenInfo) => {
    tokens[token] = value
    info[token] = tokenInfo
  }

  for (const [slot, model] of Object.entries(slots)) {
    if (model.router !== undefined) {
      add(`__ROUTER_${slot}__`, model.router, { slot, family: 'router' })
    }
    if (model.gatewayApi !== undefined) {
      add(`__GATEWAY_API_${slot}__`, model.gatewayApi, { slot, family: 'gatewayApi' })
      add(`__MASTRA_GATEWAY_${slot}__`, `mastra/${model.gatewayApi}`, { slot, family: 'mastraGateway' })
    }
    if (model.bare !== undefined) {
      add(`__AI_SDK_${slot}__`, model.bare, { slot, family: 'aiSdk' })
    }
  }

  // Bare IDs used against a provider SDK directly, with no router equivalent.
  add('__BEDROCK_MODEL_OPUS_BARE__', 'us.anthropic.claude-opus-4-6-v1', {
    slot: 'BEDROCK_MODEL_OPUS_BARE',
    family: 'other',
  })
  add('__BEDROCK_MODEL_SONNET_BARE__', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', {
    slot: 'BEDROCK_MODEL_SONNET_BARE',
    family: 'other',
  })
  add('__BEDROCK_MODEL_LLAMA_SCOUT_BARE__', 'us.meta.llama4-scout-17b-instruct-v1:0', {
    slot: 'BEDROCK_MODEL_LLAMA_SCOUT_BARE',
    family: 'other',
  })
  add('__BEDROCK_MODEL_HAIKU_BARE__', 'us.anthropic.claude-haiku-4-5-20251001-v1:0', {
    slot: 'BEDROCK_MODEL_HAIKU_BARE',
    family: 'other',
  })

  // The model a managed agent gets when none is given. Must match DEFAULT_MODEL in the
  // Platform's managed-agents server; don't bump it with the model generation.
  add('__MANAGED_AGENT_DEFAULT_MODEL__', 'openai/gpt-5-mini', {
    slot: 'MANAGED_AGENT_DEFAULT_MODEL',
    family: 'other',
  })

  return { tokens, info }
}

const built = buildModelTokens(SLOTS)

export const MODEL_TOKENS: Record<string, string> = built.tokens

const TOKEN_PATTERN = new RegExp(
  Object.keys(MODEL_TOKENS)
    .map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'g',
)

/**
 * Replaces model tokens in a raw string. MDX files imported from outside a
 * content plugin directory bypass the remark plugin, so the code block
 * component uses this as a safety net.
 */
export function replaceModelTokens(value: string): string {
  return value.replace(TOKEN_PATTERN, match => MODEL_TOKENS[match] ?? match)
}

/** Token → slot and family, used to annotate code fences for the client picker. */
export const MODEL_TOKEN_INFO: Record<string, ModelTokenInfo> = built.info

export type ModelChoice = {
  slot: string
  label: string
  provider: ModelProvider
  kind: ModelKind
}

/** Curated slots shown in the client-side code block model picker. */
export const MODEL_CHOICES: ModelChoice[] = Object.entries(SLOTS).flatMap(([slot, model]) =>
  model.curated && model.label && model.provider && model.kind
    ? [{ slot, label: model.label, provider: model.provider, kind: model.kind }]
    : [],
)

function getGatewayApiId(slot: string): string | undefined {
  const model = (SLOTS as Record<string, ModelSlot>)[slot]
  return model?.gatewayApi
}

export function getRouterId(slot: string): string | undefined {
  const model = (SLOTS as Record<string, ModelSlot>)[slot]
  return model?.router
}

export function getMastraGatewayId(slot: string): string | undefined {
  const gatewayApi = getGatewayApiId(slot)
  return gatewayApi ? `mastra/${gatewayApi}` : undefined
}

export function getModelKind(slot: string): ModelKind | undefined {
  return (SLOTS as Record<string, ModelSlot>)[slot]?.kind
}

export function getModelProvider(slot: string): ModelProvider | undefined {
  return (SLOTS as Record<string, ModelSlot>)[slot]?.provider
}

export function getModelLabel(slot: string): string | undefined {
  return (SLOTS as Record<string, ModelSlot>)[slot]?.label
}
