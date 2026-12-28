export const RESPONSE_ITEM_ID_PROVIDERS = ['openai', 'azure'] as const;

export type ResponseItemIdProvider = (typeof RESPONSE_ITEM_ID_PROVIDERS)[number];

/**
 * Key under a provider namespace holding the item id of a tool RESULT when it
 * differs from the call's item id. Some hosted tools on the OpenAI Responses
 * API (e.g. `tool_search`) give the call and its output distinct item ids
 * (`tsc_…` / `tso_…`). A merged tool part only has one `itemId` slot, so the
 * result id is kept alongside it; prompt conversion splits them back so each
 * side replays as its own `item_reference` (referencing one id twice fails
 * with "Duplicate item found").
 */
export const RESPONSE_RESULT_ITEM_ID_KEY = 'resultItemId';

/**
 * Key under a provider namespace holding the thought signature of a Google
 * server tool's RESULT when it differs from the call's. Gemini signs the
 * `toolCall` and `toolResponse` parts separately and rejects a replay that
 * loses or swaps a signature. `null` means the result had no signature, so the
 * call's must not be copied onto it.
 */
const RESULT_THOUGHT_SIGNATURE_KEY = 'resultThoughtSignature';

/**
 * Same, for providers that sign each half under `signature` (e.g. the Gemini
 * Interactions API's `tool_search_call` / `tool_search_result`).
 */
const RESULT_SIGNATURE_KEY = 'resultSignature';

type Namespace = Record<string, unknown>;

function isNamespace(value: unknown): value is Namespace {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasResultSignature(namespace: Namespace): boolean {
  return RESULT_THOUGHT_SIGNATURE_KEY in namespace || RESULT_SIGNATURE_KEY in namespace;
}

function toSignatureNamespace(namespace: Namespace, half: 'tool-call' | 'tool-result'): Namespace {
  const {
    [RESULT_THOUGHT_SIGNATURE_KEY]: resultThoughtSignature,
    [RESULT_SIGNATURE_KEY]: resultSignature,
    ...result
  } = namespace;
  if (half === 'tool-call') return result;
  if (resultThoughtSignature === null) delete result.thoughtSignature;
  else if (resultThoughtSignature !== undefined) result.thoughtSignature = resultThoughtSignature;
  if (resultSignature !== undefined) result.signature = resultSignature;
  return result;
}

/**
 * Merges a tool result's provider metadata into its call's, per namespace. The
 * result wins on conflict, except for values that identify each half on replay
 * (Responses item ids, signatures): both are kept.
 */
export function mergeToolResultProviderMetadata(
  callMetadata: Record<string, unknown> | undefined,
  resultMetadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!callMetadata || !resultMetadata) return resultMetadata ?? callMetadata;

  const merged: Record<string, unknown> = { ...callMetadata };
  for (const [provider, incoming] of Object.entries(resultMetadata)) {
    const existing = callMetadata[provider];
    if (!isNamespace(existing) || !isNamespace(incoming)) {
      merged[provider] = incoming;
      continue;
    }
    const namespace: Namespace = { ...existing, ...incoming };
    if (
      existing.serverToolCallId != null &&
      incoming.serverToolCallId != null &&
      existing.thoughtSignature !== incoming.thoughtSignature
    ) {
      if (existing.thoughtSignature === undefined) delete namespace.thoughtSignature;
      else namespace.thoughtSignature = existing.thoughtSignature;
      namespace[RESULT_THOUGHT_SIGNATURE_KEY] = incoming.thoughtSignature ?? null;
    }
    if (typeof incoming.signature === 'string' && existing.signature !== incoming.signature) {
      if (existing.signature === undefined) delete namespace.signature;
      else namespace.signature = existing.signature;
      namespace[RESULT_SIGNATURE_KEY] = incoming.signature;
    }
    merged[provider] = namespace;
  }
  return preserveResponseItemIdsOnMerge(callMetadata, resultMetadata, merged);
}

/** Gives one half of a replayed tool pair its own signature. Returns the input when nothing is stored. */
export function splitResultSignature<T extends Record<string, unknown>>(
  providerMetadata: T,
  half: 'tool-call' | 'tool-result',
): T {
  let result = providerMetadata;
  for (const [provider, namespace] of Object.entries(providerMetadata)) {
    if (!isNamespace(namespace) || !hasResultSignature(namespace)) continue;
    result = { ...result, [provider]: toSignatureNamespace(namespace, half) };
  }
  return result;
}

function formatResponseProviderItemKey(provider: ResponseItemIdProvider, itemId: string): string {
  // Keep the provider namespace in the key so matching Azure/OpenAI item IDs
  // cannot merge across provider-specific response streams.
  return `${provider}:${itemId}`;
}

export function getResponseProviderItemId(
  providerMetadata: Record<string, unknown> | undefined,
): { provider: ResponseItemIdProvider; itemId: string } | undefined {
  return getResponseProviderItemIds(providerMetadata)[0];
}

export function getResponseProviderItemKey(providerMetadata: Record<string, unknown> | undefined): string | undefined {
  const item = getResponseProviderItemId(providerMetadata);
  return item ? formatResponseProviderItemKey(item.provider, item.itemId) : undefined;
}

export function getResponseProviderItemIds(
  providerMetadata: Record<string, unknown> | undefined,
): Array<{ provider: ResponseItemIdProvider; itemId: string }> {
  if (!providerMetadata) return [];

  const azureMetadata = providerMetadata.azure as Record<string, unknown> | undefined;
  const azureItemId = azureMetadata?.itemId;
  const openaiMetadata = providerMetadata.openai as Record<string, unknown> | undefined;
  const openaiItemId = openaiMetadata?.itemId;
  if (typeof azureItemId === 'string' && azureItemId === openaiItemId) {
    return [{ provider: 'azure', itemId: azureItemId }];
  }

  // AI SDK Responses metadata is expected to use exactly one provider namespace
  // per part. If a future proxy adds both, keep this deterministic.
  return RESPONSE_ITEM_ID_PROVIDERS.flatMap(provider => {
    const metadata = providerMetadata[provider] as Record<string, unknown> | undefined;
    const itemId = metadata?.itemId;
    return typeof itemId === 'string' ? [{ provider, itemId }] : [];
  });
}

/**
 * Preserves both item ids when a tool-call part and its tool-result carry
 * DIFFERENT Responses item ids for the same provider namespace. Returns
 * `merged` with the namespace rewritten to `{ itemId: <call id>,
 * resultItemId: <result id> }`; a no-op (returns `merged` unchanged) when
 * either side lacks an item id or both sides share one.
 */
function preserveResponseItemIdsOnMerge(
  callMetadata: Record<string, unknown> | undefined,
  resultMetadata: Record<string, unknown> | undefined,
  merged: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  let result = merged;
  for (const provider of RESPONSE_ITEM_ID_PROVIDERS) {
    const callItemId = (callMetadata?.[provider] as Record<string, unknown> | undefined)?.itemId;
    const resultItemId = (resultMetadata?.[provider] as Record<string, unknown> | undefined)?.itemId;
    if (typeof callItemId !== 'string' || typeof resultItemId !== 'string' || callItemId === resultItemId) {
      continue;
    }
    const namespace = (result?.[provider] ?? {}) as Record<string, unknown>;
    result = {
      ...result,
      [provider]: { ...namespace, itemId: callItemId, [RESPONSE_RESULT_ITEM_ID_KEY]: resultItemId },
    };
  }
  return result;
}

/**
 * Builds result-side provider metadata from a merged tool part's metadata:
 * `{ <provider>: { itemId: <resultItemId> } }` for each namespace carrying a
 * {@link RESPONSE_RESULT_ITEM_ID_KEY}, plus any namespace whose result
 * signature differs. Returns undefined when no namespace does (the common case — most tools share one item id across call/result).
 */
export function getResponseResultProviderMetadata(
  providerMetadata: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  if (!providerMetadata) return undefined;
  let result: Record<string, Record<string, unknown>> | undefined;
  for (const provider of RESPONSE_ITEM_ID_PROVIDERS) {
    const resultItemId = (providerMetadata[provider] as Record<string, unknown> | undefined)?.[
      RESPONSE_RESULT_ITEM_ID_KEY
    ];
    if (typeof resultItemId !== 'string') continue;
    result = { ...result, [provider]: { itemId: resultItemId } };
  }
  for (const [provider, namespace] of Object.entries(providerMetadata)) {
    if (!isNamespace(namespace) || !hasResultSignature(namespace)) continue;
    result = { ...result, [provider]: toSignatureNamespace(namespace, 'tool-result') };
  }
  return result;
}

/**
 * Reads the result-side item id stored beside `itemId` in ONE provider
 * namespace. Callers that replay a specific namespace must read both ids from
 * that same namespace: a pair stored under `azure` says nothing about whether
 * an `openai` id can be replayed.
 */
export function getResponseResultItemId(
  providerMetadata: Record<string, unknown> | undefined,
  provider: ResponseItemIdProvider,
): string | undefined {
  const resultItemId = (providerMetadata?.[provider] as Record<string, unknown> | undefined)?.[
    RESPONSE_RESULT_ITEM_ID_KEY
  ];
  return typeof resultItemId === 'string' ? resultItemId : undefined;
}

/**
 * Drops the result-side keys from every namespace. They are
 * Mastra's internal way of carrying result values on a part with a single
 * metadata slot; it must never reach a provider or a public UI surface that
 * already has a dedicated slot for the result's metadata.
 */
export function omitResultSideMetadata<T extends Record<string, unknown> | undefined>(providerMetadata: T): T {
  if (!providerMetadata) return providerMetadata;
  let result: NonNullable<T> = splitResultSignature(providerMetadata, 'tool-call');
  for (const provider of RESPONSE_ITEM_ID_PROVIDERS) {
    const namespace = result[provider] as Record<string, unknown> | undefined;
    if (!namespace || !(RESPONSE_RESULT_ITEM_ID_KEY in namespace)) continue;
    const { [RESPONSE_RESULT_ITEM_ID_KEY]: _removed, ...rest } = namespace;
    result = { ...result, [provider]: rest };
  }
  return result;
}

export function getResponseProviderItemKeys(providerMetadata: Record<string, unknown> | undefined): string[] {
  return getResponseProviderItemIds(providerMetadata).map(({ provider, itemId }) =>
    formatResponseProviderItemKey(provider, itemId),
  );
}
