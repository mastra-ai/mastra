import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import type { ProcessorContext, ProcessorStreamWriter } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

import type { Memory } from '../../index';
import type { BuiltInExtractorSlug, Extractor, ExtractorSource } from './extractor';
import { BUILT_IN_EXTRACTOR_SLUGS, isBuiltInExtractorSlug } from './extractor';

import { WorkingMemoryConflict } from './working-memory-extractor';

export interface ExtractedValueMetadata {
  currentTask?: string;
  suggestedResponse?: string;
  threadTitle?: string;
  extracted?: Record<string, unknown>;
}

export interface ExtractionFailure {
  slug: string;
  error: string;
}

export interface ExtractedBuiltInValues {
  currentTask?: string;
  suggestedContinuation?: string;
  threadTitle?: string;
}

type BuiltInMetadataField = Exclude<keyof ExtractedValueMetadata, 'extracted'>;
type ExtractedBuiltInField = keyof ExtractedBuiltInValues;

const BUILT_IN_METADATA_FIELDS: Record<
  BuiltInExtractorSlug,
  { metadataField: BuiltInMetadataField; builtInField: ExtractedBuiltInField }
> = {
  'current-task': { metadataField: 'currentTask', builtInField: 'currentTask' },
  'suggested-response': { metadataField: 'suggestedResponse', builtInField: 'suggestedContinuation' },
  'thread-title': { metadataField: 'threadTitle', builtInField: 'threadTitle' },
};

function isPresentExtractedValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

export function normalizeExtractedValues(values?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!values) {
    return undefined;
  }

  const normalized = Object.fromEntries(Object.entries(values).filter(([, value]) => isPresentExtractedValue(value)));
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function mergeExtractedValues(
  ...valueSets: Array<Record<string, unknown> | undefined>
): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = {};
  for (const values of valueSets) {
    const normalized = normalizeExtractedValues(values);
    if (normalized) {
      Object.assign(merged, normalized);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function mergeExtractionFailures(
  ...failureSets: Array<ExtractionFailure[] | undefined>
): ExtractionFailure[] | undefined {
  const failures = failureSets.flatMap(set => set ?? []);
  return failures.length > 0 ? failures : undefined;
}

const UNSAFE_METADATA_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function getMetadataPathSegments(keyPath: string | false): string[] | undefined {
  if (keyPath === false) {
    return undefined;
  }

  const segments = keyPath.split('.').filter(Boolean);
  if (segments.some(segment => UNSAFE_METADATA_PATH_SEGMENTS.has(segment))) {
    throw new Error(`Extractor metadataKeyPath "${keyPath}" contains an unsafe path segment.`);
  }
  return segments.length > 0 ? segments : undefined;
}

function getValueAtPath(metadata: ExtractedValueMetadata | undefined, keyPath: string | false): unknown {
  if (!metadata) {
    return undefined;
  }

  const segments = getMetadataPathSegments(keyPath);
  if (!segments) {
    return undefined;
  }

  let current: unknown = metadata;
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function setValueAtPath(metadata: ExtractedValueMetadata, keyPath: string | false, value: unknown): void {
  if (!isPresentExtractedValue(value)) {
    return;
  }

  const segments = getMetadataPathSegments(keyPath);
  if (!segments) {
    return;
  }

  let current = metadata as Record<string, unknown>;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      current[segment] = {};
    }
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]!] = value;
}

function readBuiltInMetadataValues(metadata: ExtractedValueMetadata): Partial<Record<BuiltInExtractorSlug, unknown>> {
  const values: Partial<Record<BuiltInExtractorSlug, unknown>> = {};
  for (const slug of BUILT_IN_EXTRACTOR_SLUGS) {
    const { metadataField } = BUILT_IN_METADATA_FIELDS[slug]!;
    values[slug] = metadata[metadataField];
  }
  return values;
}

export function getPriorExtractedValues(
  metadata?: ExtractedValueMetadata,
  extractors?: readonly Extractor<any>[],
): Record<string, unknown> | undefined {
  if (!metadata) {
    return undefined;
  }

  if (!extractors) {
    return mergeExtractedValues(readBuiltInMetadataValues(metadata), metadata.extracted);
  }

  const values: Record<string, unknown> = {};
  for (const extractor of extractors) {
    const value = getValueAtPath(metadata, extractor.metadataKeyPath);
    if (isPresentExtractedValue(value)) {
      values[extractor.slug] = value;
    }
  }
  return normalizeExtractedValues(values);
}

function renderExtractedValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function buildExtractedValueContextSections(
  extractors: readonly Extractor<any>[],
  values?: Record<string, unknown>,
): string[] {
  const normalized = normalizeExtractedValues(values);
  if (!normalized) {
    return [];
  }

  const injectableSlugs = new Set(
    extractors
      .filter(extractor => !isBuiltInExtractorSlug(extractor.slug) && extractor.includePreviousExtraction)
      .map(extractor => extractor.slug),
  );

  return Object.entries(normalized)
    .filter(([slug]) => injectableSlugs.has(slug))
    .map(([slug, value]) => `<${slug}>\n${renderExtractedValue(value)}\n</${slug}>`);
}

function getStringExtractedValue(values: Record<string, unknown> | undefined, slug: string): string | undefined {
  const value = values?.[slug];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function getBuiltInExtractedValues(values?: Record<string, unknown>): ExtractedBuiltInValues {
  const builtIns: ExtractedBuiltInValues = {};
  for (const slug of BUILT_IN_EXTRACTOR_SLUGS) {
    const { builtInField } = BUILT_IN_METADATA_FIELDS[slug]!;
    builtIns[builtInField] = getStringExtractedValue(values, slug);
  }
  return builtIns;
}

export function filterUserExtractedValues(
  values?: Record<string, unknown>,
  extractors?: readonly Extractor<any>[],
): Record<string, unknown> | undefined {
  const normalized = normalizeExtractedValues(values);
  if (!normalized) {
    return undefined;
  }

  const userValues = Object.fromEntries(
    Object.entries(normalized).filter(([slug]) => {
      const extractor = extractors?.find(candidate => candidate.slug === slug);
      return extractor
        ? extractor.metadataKeyPath !== false && extractor.metadataKeyPath.startsWith('extracted.')
        : !isBuiltInExtractorSlug(slug);
    }),
  );
  return Object.keys(userValues).length > 0 ? userValues : undefined;
}

export function buildThreadMetadataFromExtractedValues(
  extractors: readonly Extractor<any>[],
  values?: Record<string, unknown>,
): ExtractedValueMetadata {
  const metadata: ExtractedValueMetadata = {};
  const normalized = normalizeExtractedValues(values);
  if (!normalized) {
    return metadata;
  }

  for (const extractor of extractors) {
    if (!Object.prototype.hasOwnProperty.call(normalized, extractor.slug)) {
      continue;
    }
    setValueAtPath(metadata, extractor.metadataKeyPath, normalized[extractor.slug]);
  }
  return metadata;
}

/**
 * Pass the thread `updateThreadMetadata` reads: a copy read before the Reflector ran would drop
 * what other writers saved meanwhile. A value the Reflector did not extract keeps the thread's.
 */
export function applyReflectionValuesToThreadMetadata(
  threadMetadata: Record<string, unknown> | undefined,
  extractors: readonly Extractor<any>[],
  values: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const update = buildThreadMetadataFromExtractedValues(extractors, values);
  const current = getThreadOMMetadata(threadMetadata);
  return setThreadOMMetadata(threadMetadata, {
    currentTask: update.currentTask ?? current?.currentTask,
    suggestedResponse: update.suggestedResponse ?? current?.suggestedResponse,
    threadTitle: update.threadTitle ?? current?.threadTitle,
    extracted: { ...current?.extracted, ...update.extracted },
  });
}

export async function applyExtractorHooks(opts: {
  source: ExtractorSource;
  extractors: readonly Extractor<any>[];
  values?: Record<string, unknown>;
  failures?: ExtractionFailure[];
  previousValues?: Record<string, unknown>;
  rawObservations?: string;
  /**
   * Rendered recent conversation for hooks. Pass a function to defer rendering: it only runs
   * (once) when a non-internal `onExtracted` hook is about to receive it.
   */
  recentMessages?: string | (() => string);
  threadId: string;
  resourceId?: string;
  mainAgent?: ProcessorContext['agent'];
  memory?: Memory;
  sendSignal?: ProcessorContext['sendSignal'];
  sendStateSignal?: ProcessorContext['sendStateSignal'];
  writer?: ProcessorStreamWriter;
  abortSignal?: AbortSignal;
  requestContext?: RequestContext;
  observationCommitted?: Promise<boolean>;
}): Promise<{ values?: Record<string, unknown>; failures?: ExtractionFailure[] }> {
  const values = normalizeExtractedValues(opts.values) ?? {};
  const failures: ExtractionFailure[] = [...(opts.failures ?? [])];
  let recentMessages: string | undefined;
  let recentMessagesResolved = false;
  const resolveRecentMessages = () => {
    if (!recentMessagesResolved) {
      recentMessages = typeof opts.recentMessages === 'function' ? opts.recentMessages() : opts.recentMessages;
      recentMessagesResolved = true;
    }
    return recentMessages;
  };

  // Resolve a stale working-memory snapshot before running application hooks.
  const ordered = [...opts.extractors].sort(
    (a, b) => Number(b.slug === 'working-memory') - Number(a.slug === 'working-memory'),
  );
  for (const extractor of ordered) {
    const isHook = extractor.mode === 'hook';
    const hasValue = Object.prototype.hasOwnProperty.call(values, extractor.slug);
    if (!isHook && !hasValue) {
      continue;
    }

    const current = isHook ? opts.rawObservations : values[extractor.slug];
    if (!isHook && !isPresentExtractedValue(current)) {
      delete values[extractor.slug];
      continue;
    }

    if (!extractor.onExtracted || extractor.internal) {
      continue;
    }

    try {
      const hookValue = await extractor.onExtracted({
        source: opts.source,
        extractor,
        threadId: opts.threadId,
        resourceId: opts.resourceId,
        previous: isHook ? undefined : opts.previousValues?.[extractor.slug],
        current,
        rawObservations: opts.rawObservations,
        get recentMessages() {
          return resolveRecentMessages();
        },
        mainAgent: opts.mainAgent,
        memory: opts.memory,
        sendSignal: opts.sendSignal,
        sendStateSignal: opts.sendStateSignal,
        writer: opts.writer,
        abortSignal: opts.abortSignal,
        requestContext: opts.requestContext,
        observationCommitted: opts.observationCommitted,
      });
      if (isHook || hookValue === undefined) {
        continue;
      }
      const parsed = extractor.schema.safeParse(hookValue);
      if (parsed.success) {
        values[extractor.slug] = parsed.data;
      } else {
        delete values[extractor.slug];
        failures.push({ slug: extractor.slug, error: parsed.error.message });
      }
    } catch (error) {
      // Only observation cycles can retry a stale working-memory snapshot. A
      // summary or reflection still returns its text and reports the failed field.
      if (opts.abortSignal?.aborted || (opts.observationCommitted && error instanceof WorkingMemoryConflict))
        throw error;
      if (!isHook) {
        delete values[extractor.slug];
      }
      failures.push({ slug: extractor.slug, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    values: normalizeExtractedValues(values),
    failures: mergeExtractionFailures(failures),
  };
}
