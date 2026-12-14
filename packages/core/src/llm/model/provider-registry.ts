/**
 * Runtime provider registry loader
 * Loads provider data from JSON file and exports typed interfaces
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { Provider, ModelForProvider, ModelRouterModelId } from '../index.js';
import { getCapabilityFileName } from './capability-file.js';
import type { ProviderCapabilityFile } from './capability-file.js';
import type { ModelReasoningOption, ProviderConfig, MastraModelGatewayInterface } from './gateways/base.js';
import { getGatewayId, shouldEnableGateway } from './gateways/gateway-helpers.js';
import { MastraGateway } from './gateways/mastra.js';
import { ModelsDevGateway } from './gateways/models-dev.js';
import { NetlifyGateway } from './gateways/netlify.js';
import staticRegistryJson from './provider-registry.json';
// Sourced from the package entry point so that `ProviderModelsMap` augmentations
// declared against `@mastra/core/llm` flow into these derived types.
import type { ProviderModels } from './provider-types.generated.js';

// Re-export types for convenience
export type { Provider, ModelForProvider, ModelRouterModelId, ProviderModels };
export type { AttachmentCapabilities, ModelReasoningOption } from './gateways/base.js';

interface RegistryData {
  providers: Record<string, ProviderConfig>;
  models: Record<string, string[]>;
  version: string;
}

// On disk the registry has no top-level `models` map (registry files written by
// older versions may still have one); it is derived from `providers[*].models` on load.
type RegistryFileData = Omit<RegistryData, 'models'> & { models?: Record<string, string[]> };

// JSON imports widen string literals to `string`, so fields like
// `modelOverrides[*].shape` don't match their literal-union types.
const staticRegistry = staticRegistryJson as RegistryFileData;

/**
 * Check if running in offline/air-gapped mode.
 * When MASTRA_OFFLINE is set to 'true' or '1', all network fetches for provider data are skipped.
 */
export function isOfflineMode(): boolean {
  const value = process.env.MASTRA_OFFLINE;
  return value === 'true' || value === '1';
}

function getEnabledGatewayIds(gateways: MastraModelGatewayInterface[]): Set<string> {
  const enabledGatewayIds = new Set<string>();

  for (const gateway of gateways) {
    const enabled = shouldEnableGateway(gateway);
    if (enabled) {
      enabledGatewayIds.add(getGatewayId(gateway));
    }
  }

  return enabledGatewayIds;
}

function sanitizeRegistryDataForRuntime(data: RegistryFileData, enabledGatewayIds: Set<string>): RegistryData {
  const providers = Object.fromEntries(
    Object.entries(data.providers).filter(([, config]) => enabledGatewayIds.has(config.gateway)),
  );

  const models = Object.fromEntries(
    Object.entries(providers).map(([providerId, config]) => [providerId, config.models]),
  );

  return {
    ...data,
    providers,
    models,
  };
}

// In-memory cache for dynamic loading mode
let registryData: RegistryData | null = null;

// Static mode: the bundled registry never changes, so its filtered view only depends on which
// gateways are enabled. That set is recomputed on every read because gateway enablement can
// depend on env vars and custom gateways can be registered at any time.
let filteredStaticRegistry: { enabledGatewayKey: string; data: RegistryData } | null = null;

// Cache file helpers (dev mode only)
// Use functions so we don't call os.homedir() at top level, which
// causes an error in sandboxed environments when you merely
// import @mastra/core. In those sandboxes, if you just don't use these
// functions then you don't hit these errors.
const CACHE_DIR = () => path.join(os.homedir(), '.cache', 'mastra');
const CACHE_FILE = () => path.join(CACHE_DIR(), 'gateway-refresh-time');
const GLOBAL_PROVIDER_REGISTRY_JSON = () => path.join(CACHE_DIR(), 'provider-registry.json');
const GLOBAL_PROVIDER_TYPES_DTS = () => path.join(CACHE_DIR(), 'provider-types.generated.d.ts');
const GLOBAL_CAPABILITIES_DIR = () => path.join(CACHE_DIR(), 'capabilities');

let modelRouterCacheFailed = false;

/**
 * Write a file atomically using the write-to-temp-then-rename pattern (synchronous version).
 * This prevents file corruption when multiple processes write to the same file concurrently.
 *
 * @param filePath - The target file path
 * @param content - The content to write
 * @param encoding - The encoding to use (default: 'utf-8')
 */
function atomicWriteFileSync(filePath: string, content: string, encoding: BufferEncoding = 'utf-8'): void {
  // Use random suffix to avoid collisions between concurrent writes
  const randomSuffix = Math.random().toString(36).substring(2, 15);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomSuffix}.tmp`;

  try {
    fs.writeFileSync(tempPath, content, encoding);
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}

/**
 * Syncs provider files from global cache to local dist/ directory if needed.
 * Compares file contents to determine if copy is necessary.
 * Validates JSON before copying to prevent propagating corrupted files.
 */
function syncGlobalCacheToLocal(): void {
  try {
    // Check if global cache files exist
    const globalJsonExists = fs.existsSync(GLOBAL_PROVIDER_REGISTRY_JSON());
    const globalDtsExists = fs.existsSync(GLOBAL_PROVIDER_TYPES_DTS());

    if (!globalJsonExists && !globalDtsExists) {
      // No global cache, nothing to sync
      return;
    }

    // Use getPackageRoot() to find the correct location in node_modules or local dev
    const packageRoot = getPackageRoot();
    const localJsonPath = path.join(packageRoot, 'dist', 'provider-registry.json');
    const localDtsPath = path.join(packageRoot, 'dist', 'llm', 'model', 'provider-types.generated.d.ts');

    // Ensure local dist directory exists
    fs.mkdirSync(path.dirname(localJsonPath), { recursive: true });
    fs.mkdirSync(path.dirname(localDtsPath), { recursive: true });

    // Sync JSON file if global exists and differs from local
    if (globalJsonExists) {
      const globalJsonContent = fs.readFileSync(GLOBAL_PROVIDER_REGISTRY_JSON(), 'utf-8');

      // Validate JSON before copying to prevent propagating corrupted files.
      // Silently delete on corruption — the next gateway sync will rewrite a
      // valid file, so logging here just creates noise when an older mastra
      // version (without the digit-quoting fix) shares the global cache.
      try {
        JSON.parse(globalJsonContent);
      } catch {
        try {
          fs.unlinkSync(GLOBAL_PROVIDER_REGISTRY_JSON());
        } catch {
          // Ignore deletion errors
        }
        return;
      }

      let shouldCopyJson = true;

      if (fs.existsSync(localJsonPath)) {
        const localJsonContent = fs.readFileSync(localJsonPath, 'utf-8');
        shouldCopyJson = globalJsonContent !== localJsonContent;
      }

      if (shouldCopyJson) {
        // Use atomic write to prevent corruption from concurrent writes
        atomicWriteFileSync(localJsonPath, globalJsonContent, 'utf-8');
      }
    }

    // Capabilities are loaded lazily per-provider by loadProviderAttachmentModels().
    // The global cache dir is included in findCapabilitiesDirs() so no bulk sync is needed.

    // Sync .d.ts file if global exists and differs from local
    if (globalDtsExists) {
      const globalDtsContent = fs.readFileSync(GLOBAL_PROVIDER_TYPES_DTS(), 'utf-8');

      // Validate .d.ts content: check for unquoted provider names that start with a digit
      // (e.g. "readonly 302ai:" instead of "readonly '302ai':"), which produces invalid TypeScript.
      // This can happen if the global cache was written by an older version without the quoting fix.
      // Silently delete on corruption — the next gateway sync will rewrite a valid file.
      if (/readonly\s+\d/.test(globalDtsContent)) {
        try {
          fs.unlinkSync(GLOBAL_PROVIDER_TYPES_DTS());
        } catch {
          // Ignore deletion errors
        }
        // Don't sync corrupted .d.ts file; fall through to keep existing local file
      } else {
        let shouldCopyDts = true;

        if (fs.existsSync(localDtsPath)) {
          const localDtsContent = fs.readFileSync(localDtsPath, 'utf-8');
          shouldCopyDts = globalDtsContent !== localDtsContent;
        }

        if (shouldCopyDts) {
          // Use atomic write to prevent corruption from concurrent writes
          atomicWriteFileSync(localDtsPath, globalDtsContent, 'utf-8');
        }
      }
    }
  } catch {
    // Silent fail - fall back to existing files. Sync errors are recoverable
    // on the next call and don't need to be surfaced to users.
  }
}

function getLastRefreshTimeFromDisk(): Date | null {
  try {
    if (!fs.existsSync(CACHE_FILE())) {
      return null;
    }
    const timestamp = fs.readFileSync(CACHE_FILE(), 'utf-8').trim();
    return new Date(parseInt(timestamp, 10));
  } catch (err) {
    console.warn('[GatewayRegistry] Failed to read cache file:', err);
    modelRouterCacheFailed = true;
    return null;
  }
}

function saveLastRefreshTimeToDisk(date: Date): void {
  try {
    if (!fs.existsSync(CACHE_DIR())) {
      fs.mkdirSync(CACHE_DIR(), { recursive: true });
    }
    fs.writeFileSync(CACHE_FILE(), date.getTime().toString(), 'utf-8');
  } catch (err) {
    modelRouterCacheFailed = true;
    console.warn('[GatewayRegistry] Failed to write cache file:', err);
  }
}

function getPackageRoot(): string {
  try {
    // Use require.resolve to find the package root reliably
    const require = createRequire(import.meta.url || 'file://');
    const packageJsonPath = require.resolve('@mastra/core/package.json');
    return path.dirname(packageJsonPath);
  } catch {
    // Fallback to cwd if we can't resolve the package
    return process.cwd();
  }
}

function loadRegistry(useDynamicLoading: boolean, customGateways: MastraModelGatewayInterface[] = []): RegistryData {
  const enabledGatewayIds = getEnabledGatewayIds([
    new ModelsDevGateway({}),
    new NetlifyGateway(),
    new MastraGateway(),
    ...customGateways,
  ]);

  // Production: use static import (bundled at build time)
  if (!useDynamicLoading) {
    const enabledGatewayKey = JSON.stringify([...enabledGatewayIds].sort());
    if (filteredStaticRegistry?.enabledGatewayKey !== enabledGatewayKey) {
      filteredStaticRegistry = {
        enabledGatewayKey,
        data: sanitizeRegistryDataForRuntime(staticRegistry, enabledGatewayIds),
      };
    }
    return filteredStaticRegistry.data;
  }

  // Dynamic loading mode: check in-memory cache first. The registry proxy calls this on every
  // property access, so the disk sync below must only run when the data actually gets (re)loaded.
  // In-process refreshes reset registryData, so they still sync and reload.
  if (registryData) {
    return registryData;
  }

  // Dynamic loading mode: sync global cache to local before loading
  syncGlobalCacheToLocal();

  // Dynamic loading mode: load from file system for live updates
  const packageRoot = getPackageRoot();
  const possiblePaths: string[] = [
    // Built: in dist/ relative to package root (first priority - what gets distributed)
    path.join(packageRoot, 'dist', 'provider-registry.json'),
    // Development: in src/ relative to package root
    path.join(packageRoot, 'src', 'llm', 'model', 'provider-registry.json'),
    // Fallback: relative to cwd (for monorepo setups)
    path.join(process.cwd(), 'packages/core/src/llm/model/provider-registry.json'),
    path.join(process.cwd(), 'src/llm/model/provider-registry.json'),
  ];

  const errors: string[] = [];

  for (const jsonPath of possiblePaths) {
    try {
      const content = fs.readFileSync(jsonPath, 'utf-8');
      const parsed = JSON.parse(content) as RegistryFileData;
      registryData = sanitizeRegistryDataForRuntime(parsed, enabledGatewayIds);
      return registryData;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      errors.push(`${jsonPath}: ${errorMessage}`);

      // If the file exists but has corrupted JSON (not ENOENT), delete it and fall back to static registry
      // This handles cases where concurrent writes corrupted the file before the atomic write fix
      const isFileNotFound = err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT';
      const isJsonParseError = err instanceof SyntaxError;

      if (!isFileNotFound && isJsonParseError) {
        console.warn(
          `[GatewayRegistry] Detected corrupted provider-registry.json at ${jsonPath}. ` +
            `Deleting corrupted file and falling back to static registry.`,
        );
        try {
          fs.unlinkSync(jsonPath);
        } catch {
          // Ignore deletion errors
        }
        // Fall back to static registry (bundled at build time)
        registryData = sanitizeRegistryDataForRuntime(staticRegistry, enabledGatewayIds);
        return registryData;
      }

      continue;
    }
  }

  // If all paths failed, fall back to static registry instead of throwing
  // This provides a more graceful degradation
  console.warn(
    `[GatewayRegistry] Could not load provider registry from any path. Falling back to static registry.\n` +
      `Tried paths:\n${errors.join('\n')}`,
  );
  registryData = sanitizeRegistryDataForRuntime(staticRegistry, enabledGatewayIds);
  return registryData;
}

// Export registry data via Proxy for lazy loading
export const PROVIDER_REGISTRY = new Proxy({} as Record<string, ProviderConfig>, {
  get(_target, prop: string) {
    const registry = GatewayRegistry.getInstance();
    const providers = registry.getProviders();
    return providers[prop];
  },
  ownKeys() {
    const registry = GatewayRegistry.getInstance();
    const providers = registry.getProviders();
    return Object.keys(providers);
  },
  has(_target, prop: string) {
    const registry = GatewayRegistry.getInstance();
    const providers = registry.getProviders();
    return prop in providers;
  },
  getOwnPropertyDescriptor(_target, prop) {
    const registry = GatewayRegistry.getInstance();
    const providers = registry.getProviders();
    if (prop in providers) {
      return {
        enumerable: true,
        configurable: true,
      };
    }
    return undefined;
  },
}) as Record<Provider, ProviderConfig>;

export const PROVIDER_MODELS = new Proxy({} as ProviderModels, {
  get(_target, prop: string) {
    const registry = GatewayRegistry.getInstance();
    const models = registry.getModels();
    return models[prop];
  },
  ownKeys() {
    const registry = GatewayRegistry.getInstance();
    const models = registry.getModels();
    return Object.keys(models);
  },
  has(_target, prop: string) {
    const registry = GatewayRegistry.getInstance();
    const models = registry.getModels();
    return prop in models;
  },
  getOwnPropertyDescriptor(_target, prop) {
    const registry = GatewayRegistry.getInstance();
    const models = registry.getModels();
    if (prop in models) {
      return {
        enumerable: true,
        configurable: true,
      };
    }
    return undefined;
  },
});

/**
 * Parse a model string to extract provider and model ID
 * Examples:
 *   "openai/gpt-4o" -> { provider: "openai", modelId: "gpt-4o" }
 *   "fireworks/accounts/etc/model" -> { provider: "fireworks", modelId: "accounts/etc/model" }
 *   "gpt-4o" -> { provider: null, modelId: "gpt-4o" }
 */
export function parseModelString(modelString: string): { provider: string | null; modelId: string } {
  const firstSlashIndex = modelString.indexOf('/');

  if (firstSlashIndex !== -1) {
    // Has at least one slash - extract everything before first slash as provider
    const provider = modelString.substring(0, firstSlashIndex);
    const modelId = modelString.substring(firstSlashIndex + 1);

    if (provider && modelId) {
      return {
        provider,
        modelId,
      };
    }
  }

  // No slash or invalid format
  return {
    provider: null,
    modelId: modelString,
  };
}

/**
 * Get provider configuration by provider ID
 */
export function getProviderConfig(providerId: string): ProviderConfig | undefined {
  const registry = GatewayRegistry.getInstance();
  return registry.getProviderConfig(providerId);
}

/**
 * Check if a provider is registered
 */
export function isProviderRegistered(providerId: string): boolean {
  const registry = GatewayRegistry.getInstance();
  return registry.isProviderRegistered(providerId);
}

/**
 * Get all registered provider IDs
 */
export function getRegisteredProviders(): string[] {
  const registry = GatewayRegistry.getInstance();
  const providers = registry.getProviders();
  return Object.keys(providers);
}

// ---------------------------------------------------------------------------
// Provider capabilities (per-model attachment / modality metadata)
// ---------------------------------------------------------------------------

type CapabilityDimension = 'attachment' | 'temperature' | 'structuredOutput';

const providerCapCaches: Record<CapabilityDimension, Map<string, string[] | null>> = {
  attachment: new Map(),
  temperature: new Map(),
  structuredOutput: new Map(),
};

// models.dev dropped these OpenAI models (Dec 2026) although OpenAI still serves them. Since the
// openai capability file still exists, an unlisted model resolves to `false`, which silently
// switched them from native structured output to prompt-injected JSON. Pin their known support.
const openaiModelsDroppedFromModelsDev: Record<string, boolean> = Object.fromEntries(
  ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-pro', 'o3', 'o3-pro'].map(id => [`openai/${id}`, true]),
);

const capabilityOverrides: Partial<Record<CapabilityDimension, Record<string, boolean>>> = {
  // DeepSeek's native endpoint rejects response_format for this routed model even
  // though models.dev currently reports structured_output support.
  structuredOutput: {
    'deepseek/deepseek-v4-pro': false,
    ...openaiModelsDroppedFromModelsDev,
  },
  attachment: {
    ...openaiModelsDroppedFromModelsDev,
  },
  temperature: {
    // Bedrock-hosted grok-4.6 rejects `temperature` (HTTP 400 "This model doesn't
    // support the temperature field"), even though direct xai (`xai/grok-4.6`) accepts
    // it. Bedrock diverges from the underlying vendor here, so the vendor fallback below
    // is not enough — pin it explicitly. See mastra-ai/mastra#23319.
    'aws-bedrock/grok-4.6': false,
  },
};

/**
 * AI SDK provider ids that differ from this registry's provider keys. Provider instances
 * (e.g. `@ai-sdk/amazon-bedrock`) expose their own `provider` string, which we map onto
 * the capability-file provider key before resolving.
 */
const PROVIDER_ALIASES: Record<string, string> = {
  'amazon-bedrock': 'aws-bedrock',
};

/** Bedrock model-id region prefixes (cross-region inference profiles). */
const BEDROCK_REGION_PREFIX = /^(global|us-gov|us|eu|apac|jp|au|in)\./;

/** Underlying vendor segment carried by fully-qualified Bedrock model ids. */
const BEDROCK_VENDOR_SEGMENT =
  /^(?!openai\.gpt-oss-)(anthropic|xai|meta|amazon|cohere|mistral|ai21|deepseek|openai)\.(.+)$/;

/** Fallback vendor lookup for short Bedrock ids (`claude-sonnet-5`) that omit the vendor. */
const BEDROCK_VENDOR_BY_PREFIX: Array<[RegExp, string]> = [
  [/^claude/, 'anthropic'],
  [/^grok/, 'xai'],
  [/^llama/, 'meta'],
  [/^(nova|titan)/, 'amazon'],
  [/^command/, 'cohere'],
  [/^(mistral|mixtral|pixtral)/, 'mistral'],
  [/^jamba/, 'ai21'],
  [/^deepseek/, 'deepseek'],
];

/**
 * Resolve a Bedrock model id to its underlying vendor and short model id.
 *
 * Bedrock ids arrive in several shapes: a router short id (`claude-sonnet-5`), or a
 * provider-instance id with a region prefix and vendor segment
 * (`us.anthropic.claude-sonnet-5`, `us.xai.grok-4.6`). We strip the region prefix, peel
 * off the vendor segment when present, and otherwise infer the vendor from the model-name
 * prefix so the capability data of the underlying provider can be consulted.
 */
function resolveBedrockVendorModel(modelId: string): { vendor: string | null; shortId: string } {
  const withoutRegion = modelId.replace(BEDROCK_REGION_PREFIX, '');

  const segmentMatch = withoutRegion.match(BEDROCK_VENDOR_SEGMENT);
  if (segmentMatch) {
    return { vendor: segmentMatch[1]!, shortId: segmentMatch[2]! };
  }

  for (const [pattern, vendor] of BEDROCK_VENDOR_BY_PREFIX) {
    if (pattern.test(withoutRegion)) return { vendor, shortId: withoutRegion };
  }

  return { vendor: null, shortId: withoutRegion };
}

function isDirectory(dir: string): boolean {
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function findCapabilitiesDirs(useDynamicLoading: boolean): string[] {
  const packageRoot = getPackageRoot();
  const distCapabilitiesDir = path.join(packageRoot, 'dist', 'capabilities');
  const sourceCapabilitiesDir = path.join(packageRoot, 'src', 'llm', 'model', 'capabilities');
  const workspaceSourceCapabilitiesDir = path.join(process.cwd(), 'packages/core/src/llm/model/capabilities');

  const dirs: string[] = [];

  // In dynamic mode, prefer the global cache so fresher gateway-synced data wins.
  if (useDynamicLoading) {
    const globalCapDir = GLOBAL_CAPABILITIES_DIR();
    if (isDirectory(globalCapDir)) dirs.push(globalCapDir);
  }

  if (isDirectory(distCapabilitiesDir)) dirs.push(distCapabilitiesDir);

  // Published packages only include dist/. Source fallbacks are for local workspace/dev
  // runs where @mastra/core may resolve through a stale partial dist while checked-in
  // source capability files are available.
  if (isDirectory(sourceCapabilitiesDir)) dirs.push(sourceCapabilitiesDir);
  if (workspaceSourceCapabilitiesDir !== sourceCapabilitiesDir && isDirectory(workspaceSourceCapabilitiesDir)) {
    dirs.push(workspaceSourceCapabilitiesDir);
  }

  return dirs;
}

let capabilitiesDirCache: string[] | undefined;

/** Parsed capability file cache — avoids re-reading JSON per dimension. */
const parsedCapFileCache = new Map<string, ProviderCapabilityFile | null>();

function loadProviderCapabilityFile(provider: string, useDynamicLoading: boolean): ProviderCapabilityFile | null {
  if (parsedCapFileCache.has(provider)) return parsedCapFileCache.get(provider)!;

  if (capabilitiesDirCache === undefined) {
    capabilitiesDirCache = findCapabilitiesDirs(useDynamicLoading);
  }

  for (const capabilitiesDir of capabilitiesDirCache) {
    const filePath = path.join(capabilitiesDir, getCapabilityFileName(provider));
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(content) as ProviderCapabilityFile;
      parsedCapFileCache.set(provider, data);
      return data;
    } catch {
      continue;
    }
  }

  parsedCapFileCache.set(provider, null);
  return null;
}

function loadProviderCapability(
  provider: string,
  dimension: CapabilityDimension,
  useDynamicLoading: boolean,
): string[] | null {
  const cache = providerCapCaches[dimension];
  if (cache.has(provider)) return cache.get(provider)!;

  const file = loadProviderCapabilityFile(provider, useDynamicLoading);
  const models = file?.[dimension] ?? null;
  cache.set(provider, models);
  return models;
}

function getProviderCapabilitySupport(
  provider: string,
  modelId: string,
  dimension: CapabilityDimension,
  useDynamicLoading: boolean,
): boolean | undefined {
  const models = loadProviderCapability(provider, dimension, useDynamicLoading);
  if (!models) return undefined;
  return models.includes(modelId);
}

/**
 * Whether the provider's model list enumerates this model. Capability arrays only
 * hold models with the capability set, so a model that supports nothing would be
 * absent from all of them — the registry's model list is the real membership signal.
 */
function providerListsModel(provider: string, modelId: string): boolean {
  return GatewayRegistry.getInstance().getModels()[provider]?.includes(modelId) ?? false;
}

function modelSupportsCapability(modelRouterId: string, dimension: CapabilityDimension): boolean | undefined {
  const parsed = parseModelString(modelRouterId);
  const provider = parsed.provider ? (PROVIDER_ALIASES[parsed.provider] ?? parsed.provider) : parsed.provider;
  let modelId = parsed.modelId;

  // Bedrock provider instances carry region/vendor-qualified ids
  // (`us.anthropic.claude-sonnet-5`); reduce to the short id the registry uses so both
  // the override map and the capability files resolve consistently with router ids.
  let bedrockVendor: string | null = null;
  if (provider === 'aws-bedrock') {
    const resolved = resolveBedrockVendorModel(modelId);
    bedrockVendor = resolved.vendor;
    modelId = resolved.shortId;
  }

  const canonicalRouterId = provider ? `${provider}/${modelId}` : modelId;
  const override =
    capabilityOverrides[dimension]?.[canonicalRouterId] ?? capabilityOverrides[dimension]?.[modelRouterId];
  if (override !== undefined) return override;

  if (!provider) return undefined;

  const registry = GatewayRegistry.getInstance();
  const useDynamicLoading = registry['useDynamicLoading'];
  const directSupport = getProviderCapabilitySupport(provider, modelId, dimension, useDynamicLoading);

  // Positive direct match wins immediately.
  if (directSupport === true) return true;

  // The provider actually serving the request is authoritative. If it publishes
  // capability data for this dimension and lists the model, its `false` stands —
  // a gateway can lack capabilities the upstream provider offers directly
  // (OpenRouter has no image-capable endpoint for `deepseek/deepseek-v4-flash`
  // even though DeepSeek's own API does).
  //
  // Fall back to the underlying provider's capability file when the gateway
  // never answered: either it has no data for this dimension at all (Netlify and
  // custom gateways only implement `fetchProviders()`), or it doesn't enumerate
  // the nested model (e.g. `openrouter/anthropic/claude-sonnet-4-6`).
  const gatewayAnswered = directSupport !== undefined && providerListsModel(provider, modelId);
  const nestedProviderDelimiter = modelId.indexOf('/');
  if (nestedProviderDelimiter !== -1 && !gatewayAnswered) {
    const nestedProvider = modelId.substring(0, nestedProviderDelimiter);
    const nestedModelId = modelId.substring(nestedProviderDelimiter + 1);
    if (nestedProvider && nestedModelId) {
      const nestedSupport = getProviderCapabilitySupport(nestedProvider, nestedModelId, dimension, useDynamicLoading);
      if (nestedSupport !== undefined) return nestedSupport;
    }
  }

  // Bedrock has no capability file of its own. When the direct lookup is inconclusive,
  // fall back to the underlying vendor's authoritative file (Claude → anthropic,
  // grok → xai) so Bedrock-hosted models inherit the vendor's sampling-param facts.
  if (provider === 'aws-bedrock' && directSupport === undefined && bedrockVendor) {
    const vendorSupport = getProviderCapabilitySupport(bedrockVendor, modelId, dimension, useDynamicLoading);
    if (vendorSupport !== undefined) return vendorSupport;
  }

  return directSupport;
}

function loadReasoningByModel(provider: string): Record<string, ModelReasoningOption[]> | undefined {
  const useDynamicLoading = GatewayRegistry.getInstance()['useDynamicLoading'];
  return loadProviderCapabilityFile(provider, useDynamicLoading)?.reasoning;
}

type ReasoningSource = { provider: string; modelId: string };

function splitNestedModelId(modelId: string): ReasoningSource | undefined {
  const delimiter = modelId.indexOf('/');
  if (delimiter <= 0 || delimiter === modelId.length - 1) return undefined;
  return { provider: modelId.substring(0, delimiter), modelId: modelId.substring(delimiter + 1) };
}

function reasoningSourcesInPrecedence(provider: string, modelId: string): ReasoningSource[] {
  if (provider === 'aws-bedrock') {
    const { vendor, shortId } = resolveBedrockVendorModel(modelId);
    return [
      { provider, modelId },
      { provider, modelId: shortId },
      ...(vendor ? [{ provider: vendor, modelId: shortId }] : []),
    ];
  }
  const nested = splitNestedModelId(modelId);
  if (!nested) return [{ provider, modelId }];
  return [{ provider, modelId }, { provider: `${provider}/${nested.provider}`, modelId: nested.modelId }, nested];
}

function sourceAnswersForModel({ provider, modelId }: ReasoningSource): boolean {
  const reasoningByModel = loadReasoningByModel(provider);
  if (!reasoningByModel) return false;
  return Object.hasOwn(reasoningByModel, modelId) || providerListsModel(provider, modelId);
}

/**
 * The reasoning controls a model accepts: effort values, a token budget, or an on/off toggle.
 * Returns `[]` when the provider data lists the model without reasoning controls, and `undefined`
 * when no provider data describes the model. The first source that publishes reasoning data and
 * lists the model answers for it: the provider itself, then a gateway's per-provider data, then
 * the nested or Bedrock vendor's data.
 */
export function getModelReasoningOptions(modelRouterId: string): ModelReasoningOption[] | undefined {
  const parsed = parseModelString(modelRouterId);
  if (!parsed.provider) return undefined;
  const provider = PROVIDER_ALIASES[parsed.provider] ?? parsed.provider;
  const answeringSource = reasoningSourcesInPrecedence(provider, parsed.modelId).find(sourceAnswersForModel);
  if (!answeringSource) return undefined;
  return loadReasoningByModel(answeringSource.provider)?.[answeringSource.modelId] ?? [];
}

/** @internal Reset capability caches. For testing only. */
export function _resetCapabilityCaches(): void {
  for (const cache of Object.values(providerCapCaches)) cache.clear();
  parsedCapFileCache.clear();
  capabilitiesDirCache = undefined;
}

/**
 * Check whether a model supports image/file attachments.
 * Returns `true` if the model is listed, `false` if the provider is known but
 * the model isn't listed, or `undefined` when no data exists for the provider.
 */
export function modelSupportsAttachments(modelRouterId: string): boolean | undefined {
  return modelSupportsCapability(modelRouterId, 'attachment');
}

/**
 * Check whether a model supports the `temperature` sampling parameter.
 * Returns `true` if the model is listed, `false` if the provider is known but
 * the model isn't listed, or `undefined` when no data exists for the provider.
 */
export function modelSupportsTemperature(modelRouterId: string): boolean | undefined {
  return modelSupportsCapability(modelRouterId, 'temperature');
}

/**
 * Check whether a model supports native structured output.
 * Returns `true` if the model is listed, `false` if the provider is known but
 * the model isn't listed, or `undefined` when no data exists for the provider.
 */
export function modelSupportsStructuredOutput(modelRouterId: string): boolean | undefined {
  return modelSupportsCapability(modelRouterId, 'structuredOutput');
}

/**
 * Type guard to check if a string is a valid OpenAI-compatible model ID
 */
export function isValidModelId(modelId: string): modelId is ModelRouterModelId {
  const { provider } = parseModelString(modelId);
  return provider !== null && isProviderRegistered(provider);
}

export interface GatewayRegistryOptions {
  /**
   * Enable dynamic loading from file system instead of using static bundled registry.
   * Required for syncGateways() and auto-refresh to work.
   * Defaults to true when MASTRA_DEV=true, false otherwise.
   */
  useDynamicLoading?: boolean;
}

/**
 * GatewayRegistry - Manages dynamic loading and refreshing of provider data from gateways
 * Singleton class that handles runtime updates to the provider registry
 */
export class GatewayRegistry {
  private static instance: GatewayRegistry | null = null;
  private lastRefreshTime: Date | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;
  private isRefreshing = false;
  private useDynamicLoading: boolean;
  private customGateways: MastraModelGatewayInterface[] = [];

  private constructor(options: GatewayRegistryOptions = {}) {
    const isDev = process.env.MASTRA_DEV === 'true' || process.env.MASTRA_DEV === '1';
    this.useDynamicLoading = options.useDynamicLoading ?? isDev;
  }

  /**
   * Get the singleton instance
   */
  static getInstance(options?: GatewayRegistryOptions): GatewayRegistry {
    if (!GatewayRegistry.instance) {
      GatewayRegistry.instance = new GatewayRegistry(options);
      return GatewayRegistry.instance;
    }

    if (options?.useDynamicLoading === true) {
      GatewayRegistry.instance.useDynamicLoading = true;
    }

    return GatewayRegistry.instance;
  }

  /**
   * Register custom gateways for type generation
   * @param gateways - Array of custom gateway instances
   */
  registerCustomGateways(gateways: MastraModelGatewayInterface[]): void {
    this.customGateways = gateways;
  }

  /**
   * Get all registered custom gateways
   */
  getCustomGateways(): MastraModelGatewayInterface[] {
    return this.customGateways;
  }

  /**
   * Sync providers from all gateways
   * Requires dynamic loading to be enabled (useDynamicLoading=true).
   * @param forceRefresh - Force refresh even if recently synced
   * @param writeToSrc - Write to src/ directory in addition to dist/ (useful for manual generation in repo)
   */
  async syncGateways(forceRefresh = false, writeToSrc = false): Promise<void> {
    // Only allow sync when dynamic loading is enabled or when explicitly writing to src (build script)
    if (!this.useDynamicLoading && !writeToSrc) {
      // console.debug('[GatewayRegistry] Skipping sync (dynamic loading disabled, registry is static)');
      return;
    }

    // Skip all network fetches when running in offline/air-gapped mode
    if (isOfflineMode()) {
      return;
    }

    if (this.isRefreshing && !forceRefresh) {
      // console.debug('[GatewayRegistry] Sync already in progress, skipping...');
      return;
    }

    this.isRefreshing = true;

    try {
      // console.debug('[GatewayRegistry] Starting gateway sync...');

      // Import gateway classes and generation functions
      const { ModelsDevGateway } = await import('./gateways/models-dev.js');
      const { NetlifyGateway } = await import('./gateways/netlify.js');
      const { MastraGateway } = await import('./gateways/mastra.js');
      const { fetchProvidersFromGateways, writeRegistryFiles } = await import('./registry-generator.js');

      // Initialize default gateways. Mastra Gateway is dynamic-only and should not be written into checked-in static artifacts.
      const defaultGateways = [
        new ModelsDevGateway({}),
        new NetlifyGateway(),
        ...(writeToSrc ? [] : [new MastraGateway()]),
      ];

      // Combine default and custom gateways
      const gateways = [...defaultGateways, ...this.customGateways];

      // Fetch provider data
      const {
        providers,
        models,
        attachmentCapabilities,
        temperatureCapabilities,
        structuredOutputCapabilities,
        reasoningCapabilities,
        failedGateways,
      } = await fetchProvidersFromGateways(gateways);

      // If any gateway failed, skip writing to prevent partial results from
      // overwriting the complete bundled registry. The existing static registry
      // already contains all provider data, so a partial write would only
      // remove providers (e.g. writing only Netlify providers when models.dev
      // is down strips all direct providers like openai, anthropic, etc.).
      if (failedGateways.length > 0) {
        return;
      }

      // Get package root for file paths
      const packageRoot = getPackageRoot();

      // Write to global cache first (so all projects can benefit)
      try {
        fs.mkdirSync(CACHE_DIR(), { recursive: true });
        await writeRegistryFiles(
          GLOBAL_PROVIDER_REGISTRY_JSON(),
          GLOBAL_PROVIDER_TYPES_DTS(),
          providers,
          models,
          attachmentCapabilities,
          temperatureCapabilities,
          structuredOutputCapabilities,
          reasoningCapabilities,
          // The global cache is shared with older @mastra/core versions, which require the top-level `models` map.
          { includeModelsKey: true },
        );
        // console.debug(`[GatewayRegistry] ✅ Updated global cache at ${CACHE_DIR()}`);
      } catch (error) {
        console.warn('[GatewayRegistry] Failed to write to global cache:', error);
      }

      // Write to dist/ (the bundled location that gets distributed)
      const distJsonPath = path.join(packageRoot, 'dist', 'provider-registry.json');
      const distTypesPath = path.join(packageRoot, 'dist', 'llm', 'model', 'provider-types.generated.d.ts');

      await writeRegistryFiles(
        distJsonPath,
        distTypesPath,
        providers,
        models,
        attachmentCapabilities,
        temperatureCapabilities,
        structuredOutputCapabilities,
        reasoningCapabilities,
      );
      // console.debug(`[GatewayRegistry] ✅ Updated registry files in dist/`);

      // Copy to src/ only when explicitly requested (e.g., running the generation script)
      const shouldWriteToSrc = writeToSrc;
      if (shouldWriteToSrc) {
        const srcJsonPath = path.join(packageRoot, 'src', 'llm', 'model', 'provider-registry.json');
        const srcTypesPath = path.join(packageRoot, 'src', 'llm', 'model', 'provider-types.generated.d.ts');

        // Copy the already-generated files
        await fs.promises.copyFile(distJsonPath, srcJsonPath);
        await fs.promises.copyFile(distTypesPath, srcTypesPath);

        const distCapDir = path.join(packageRoot, 'dist', 'capabilities');
        const srcCapDir = path.join(packageRoot, 'src', 'llm', 'model', 'capabilities');
        if (fs.existsSync(distCapDir)) {
          await fs.promises.mkdir(srcCapDir, { recursive: true });
          const capFiles = fs.readdirSync(distCapDir).filter(f => f.endsWith('.json'));
          for (const file of capFiles) {
            await fs.promises.copyFile(path.join(distCapDir, file), path.join(srcCapDir, file));
          }
        }
        // console.debug(`[GatewayRegistry] ✅ Copied registry files to src/ (${writeToSrc ? 'manual' : 'dynamic loading'})`);
      }

      // Clear the in-memory cache to force reload (dynamic loading only)
      if (this.useDynamicLoading) {
        registryData = null;
        for (const cache of Object.values(providerCapCaches)) cache.clear();
        parsedCapFileCache.clear();
        capabilitiesDirCache = undefined;
      }

      this.lastRefreshTime = new Date();
      saveLastRefreshTimeToDisk(this.lastRefreshTime);
      // console.debug(`[GatewayRegistry] ✅ Gateway sync completed at ${this.lastRefreshTime.toISOString()}`);
    } catch {
      // Silently ignore — the bundled registry already contains all
      // model data so a failed sync is non-critical.
    } finally {
      this.isRefreshing = false;
    }
  }

  /**
   * Get the last refresh time (from memory or disk cache)
   */
  getLastRefreshTime(): Date | null {
    return this.lastRefreshTime || getLastRefreshTimeFromDisk();
  }

  /**
   * Start auto-refresh on an interval
   * Requires dynamic loading to be enabled (useDynamicLoading=true).
   * @param intervalMs - Interval in milliseconds (default: 1 hour)
   */
  startAutoRefresh(intervalMs = 60 * 60 * 1000): void {
    // Only allow auto-refresh when dynamic loading is enabled
    if (!this.useDynamicLoading) {
      // console.debug('[GatewayRegistry] Skipping auto-refresh (dynamic loading disabled, registry is static)');
      return;
    }

    // Skip auto-refresh when running in offline/air-gapped mode
    if (isOfflineMode()) {
      return;
    }

    if (this.refreshInterval) {
      // console.debug('[GatewayRegistry] Auto-refresh already running');
      return;
    }

    // console.debug(`[GatewayRegistry] Starting auto-refresh (interval: ${intervalMs}ms)`);

    // Check if we need to run an immediate sync
    const lastRefresh = getLastRefreshTimeFromDisk();
    const now = Date.now();
    const shouldRefresh = !modelRouterCacheFailed && (!lastRefresh || now - lastRefresh.getTime() > intervalMs);

    if (shouldRefresh) {
      this.syncGateways().catch(() => {});
    }

    this.refreshInterval = setInterval(() => {
      if (modelRouterCacheFailed && this.refreshInterval) {
        clearInterval(this.refreshInterval);
        this.refreshInterval = null;
        return;
      }
      this.syncGateways().catch(() => {});
    }, intervalMs);

    // Prevent the interval from keeping the process alive
    if (this.refreshInterval.unref) {
      this.refreshInterval.unref();
    }
  }

  /**
   * Stop auto-refresh
   */
  stopAutoRefresh(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
      // console.debug('[GatewayRegistry] Auto-refresh stopped');
    }
  }

  /**
   * Get provider configuration by ID
   */
  getProviderConfig(providerId: string): ProviderConfig | undefined {
    const data = loadRegistry(this.useDynamicLoading, this.customGateways);
    return data.providers[providerId];
  }

  /**
   * Check if a provider is registered
   */
  isProviderRegistered(providerId: string): boolean {
    const data = loadRegistry(this.useDynamicLoading, this.customGateways);
    return providerId in data.providers;
  }

  /**
   * Get all registered providers
   */
  getProviders(): Record<string, ProviderConfig> {
    const data = loadRegistry(this.useDynamicLoading, this.customGateways);
    return data.providers;
  }

  /**
   * Get all models
   */
  getModels(): Record<string, string[]> {
    return loadRegistry(this.useDynamicLoading, this.customGateways).models;
  }
}

// Auto-start refresh if enabled
// Defaults to enabled when MASTRA_DEV=true (which enables dynamic loading by default)
// Disabled entirely when MASTRA_OFFLINE is set (air-gapped/offline environments)
const isDev = process.env.MASTRA_DEV === 'true' || process.env.MASTRA_DEV === '1';
const autoRefreshEnabled =
  !isOfflineMode() &&
  (process.env.MASTRA_AUTO_REFRESH_PROVIDERS === 'true' ||
    (process.env.MASTRA_AUTO_REFRESH_PROVIDERS !== 'false' && isDev));

if (autoRefreshEnabled) {
  // console.debug('[GatewayRegistry] Auto-refresh enabled');
  GatewayRegistry.getInstance({ useDynamicLoading: isDev }).startAutoRefresh();
}
