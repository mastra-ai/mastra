import type { Mastra } from '@mastra/core/mastra';
import type { MastraMCPToolset } from '@mastra/core/server';
import {
  getObservabilityStorageCapabilities,
  implementsObservabilityStorageMethod,
  NO_OBSERVABILITY_STORAGE_CAPABILITIES,
} from '../handlers/observability-shared';
import type { ObservabilityStorageCapabilities } from '../handlers/observability-shared';

/** What the server can serve, used by `mcp.requires` to hide tools whose backing route would fail. */
export interface BuiltinMCPCapabilities {
  /** A registered agent has memory, or stored agents (which can have memory) are available. */
  memory: boolean;
  /** The editor is configured and storage has the agents domain. */
  storedAgents: boolean;
  /** `null` when there is no observability store. */
  observability: ObservabilityStorageCapabilities | null;
  /** Scores have no feature declaration; these report whether the store implements the methods. */
  scores: { list: boolean; analyze: boolean };
  /** The store serves light traces (span records without input, output, or attributes). */
  traceStructure: boolean;
}

type StoreCapabilities = Pick<BuiltinMCPCapabilities, 'observability' | 'scores' | 'traceStructure'>;

const SCORE_ANALYSIS_METHODS = [
  'getScoreAggregate',
  'getScoreBreakdown',
  'getScoreTimeSeries',
  'getScorePercentiles',
] as const;

const storeCapabilities = new WeakMap<Mastra, Promise<StoreCapabilities | undefined>>();

const NO_STORE: StoreCapabilities = {
  observability: null,
  scores: { list: false, analyze: false },
  traceStructure: false,
};

/** `undefined` when the store lookup failed, so the next call tries again. */
async function resolveStoreCapabilities(mastra: Mastra): Promise<StoreCapabilities | undefined> {
  if (mastra.observability?.getReader?.()) return resolveReaderCapabilities(mastra);
  let store;
  try {
    store = await mastra.getStorage()?.getStore('observability');
  } catch {
    return undefined;
  }
  if (!store) return NO_STORE;
  return {
    observability: getObservabilityStorageCapabilities(store),
    scores: {
      list: implementsObservabilityStorageMethod(store, 'listScores'),
      analyze: SCORE_ANALYSIS_METHODS.every(method => implementsObservabilityStorageMethod(store, method)),
    },
    // Stores override either name; the base class forwards one to the other.
    traceStructure:
      implementsObservabilityStorageMethod(store, 'getTraceLight') ||
      implementsObservabilityStorageMethod(store, 'getStructure'),
  };
}

/** Building the MCP tool list waits for the reader's capabilities, so a reader that hangs mustn't hold it up. */
const READER_CAPABILITIES_TIMEOUT_MS = 5_000;

/**
 * With an observability reader, the observability routes are answered by the reader, so its `GET /capabilities`
 * says which of their tools work. `undefined` when it doesn't answer with JSON in time, so the next call asks
 * again.
 */
async function resolveReaderCapabilities(mastra: Mastra): Promise<StoreCapabilities | undefined> {
  const signal = AbortSignal.timeout(READER_CAPABILITIES_TIMEOUT_MS);
  let answer: { capabilities?: unknown } | undefined;
  try {
    answer = await Promise.race([
      readCapabilities(mastra, signal),
      // The whole lookup, body included, for a reader that doesn't stop when the request is aborted.
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ]);
  } catch {
    return undefined;
  }
  if (!answer) return undefined;
  return {
    observability: overlay(NO_OBSERVABILITY_STORAGE_CAPABILITIES, answer.capabilities),
    scores: { list: true, analyze: true },
    traceStructure: true,
  };
}

/** The reader's `GET /capabilities` answer, or `undefined` when it isn't 2xx. */
async function readCapabilities(mastra: Mastra, signal: AbortSignal): Promise<{ capabilities?: unknown } | undefined> {
  const response = await mastra.observability!.getReader!()!.handle(
    new Request('http://localhost/api/observability/capabilities', { headers: { accept: 'application/json' }, signal }),
    { path: '/capabilities', environment: mastra.getEnvironment?.() },
  );
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  return ((await response.json()) ?? {}) as { capabilities?: unknown };
}

/** `defaults` (all false) with each boolean the answer sends, nested ones included. */
function overlay<T extends object>(defaults: T, answer: unknown): T {
  if (!answer || typeof answer !== 'object') return defaults;
  const result: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  for (const [key, current] of Object.entries(result)) {
    const value = (answer as Record<string, unknown>)[key];
    if (current && typeof current === 'object') result[key] = overlay(current, value);
    else if (typeof value === 'boolean') result[key] = value;
  }
  return result as T;
}

/**
 * Store capabilities are resolved once per Mastra instance (the store does not change while the process runs),
 * unless the lookup fails, which is retried on the next call; memory and the editor are checked on every call
 * because agents can be added at runtime.
 *
 * Only the `observability` and `observability_analytics` toolsets use the store capabilities, so with `toolsets`
 * that include neither, the store (or the observability reader) isn't asked.
 */
export async function getBuiltinMCPCapabilities(
  mastra: Mastra,
  toolsets?: ReadonlySet<MastraMCPToolset>,
): Promise<BuiltinMCPCapabilities> {
  const usesStore = !toolsets || toolsets.has('observability') || toolsets.has('observability_analytics');
  let pending = usesStore ? storeCapabilities.get(mastra) : Promise.resolve(NO_STORE);
  if (!pending) {
    pending = resolveStoreCapabilities(mastra);
    storeCapabilities.set(mastra, pending);
  }
  const storage = mastra.getStorage();
  const storedAgents =
    Boolean(mastra.getEditor?.()) && Boolean(await storage?.getStore('agents').catch(() => undefined));
  const agentMemory = Object.values(mastra.listAgents?.() ?? {}).some(agent => agent.hasOwnMemory?.());
  const store = await pending;
  if (!store) storeCapabilities.delete(mastra);
  return { ...(store ?? NO_STORE), storedAgents, memory: agentMemory || storedAgents };
}
