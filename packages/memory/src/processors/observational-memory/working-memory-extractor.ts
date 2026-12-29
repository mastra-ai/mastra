import { isDeepStrictEqual } from 'node:util';
import { parseMemoryRequestContext } from '@mastra/core/memory';
import { toStandardSchema } from '@mastra/core/schema';
import type { PublicSchema } from '@mastra/core/schema';
import { standardSchemaToJSONSchema } from '@mastra/schema-compat/schema';
import { z } from 'zod';

import { parseWorkingMemoryJson, stripNullsFromOptional } from '../../tools/working-memory';
import { acquireWorkingMemoryLock } from '../../working-memory-lock';
import { Extractor } from './extractor';
import type { ExtractorConfig, ExtractorRuntimeContext } from './extractor';

/**
 * The structured-output schema for this extractor stays generic because every structured extractor shares one
 * response object: a strict working-memory schema there would make one invalid document fail every sibling
 * extractor. The configured schema is enforced here instead, with its own validator, before anything is stored.
 * Like the working memory tool, nulls in optional fields are treated as "not provided" rather than as invalid.
 */
async function validateAgainstConfiguredSchema(schema: PublicSchema, value: unknown): Promise<unknown> {
  const standardSchema = toStandardSchema(schema);
  const jsonSchema = standardSchemaToJSONSchema(standardSchema, { io: 'input' }) as Record<string, unknown>;
  const result = await standardSchema['~standard'].validate(stripNullsFromOptional(value, jsonSchema));
  if (!result.issues) {
    return result.value;
  }

  const details = result.issues
    .map(issue => {
      const path = issue.path?.map(segment => String(typeof segment === 'object' ? segment.key : segment)).join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
  throw new Error(`Working memory update does not match the configured schema, so it was not saved: ${details}`);
}

function isEmptyPlainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

async function getWorkingMemoryDetails(context: ExtractorRuntimeContext): Promise<{
  template?: string;
  current?: string | null;
  usesSchema: boolean;
}> {
  const memory = context.memory!;
  const memoryConfig = parseMemoryRequestContext(context.requestContext)?.memoryConfig;
  const config = memory.getMergedThreadConfig(memoryConfig ?? {});
  const workingMemory = config.workingMemory;
  if (!workingMemory?.enabled) {
    return { usesSchema: false };
  }

  const [template, current] = await Promise.all([
    memory.getWorkingMemoryTemplate({ memoryConfig }),
    context.threadId
      ? memory.getWorkingMemory({
          threadId: context.threadId,
          resourceId: context.resourceId,
          memoryConfig,
        })
      : Promise.resolve(null),
  ]);

  return {
    template: typeof template?.content === 'string' ? template.content : JSON.stringify(template?.content),
    current,
    usesSchema: Boolean(workingMemory.schema),
  };
}

function buildWorkingMemoryInstructions(details: Awaited<ReturnType<typeof getWorkingMemoryDetails>>): string {
  if (details.usesSchema) {
    return [
      'Update working memory with durable facts from the observations you made.',
      'Return the full updated JSON object when working memory should change.',
      'Return null when no working memory update is needed.',
      details.template ? `Working memory JSON schema:\n${details.template}` : undefined,
      details.current ? `Current working memory JSON:\n${details.current}` : undefined,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  return [
    'Update working memory with durable facts from the observations you made.',
    'Return the full updated Markdown working memory. Preserve useful existing content and add or revise only what changed.',
    details.template ? `Working memory template:\n${details.template}` : undefined,
    details.current ? `Current working memory:\n${details.current}` : undefined,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export class WorkingMemoryConflict extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The model returns a full document. Only edits relative to its own prompt
// should win over a concurrent update. Arrays are replaced as a whole.
function diffDocument(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(after, key)) {
      entries.push([key, null]);
      continue;
    }
    const old = before[key],
      value = after[key];
    if (!isDeepStrictEqual(old, value))
      entries.push([key, isRecord(old) && isRecord(value) ? diffDocument(old, value) : value]);
  }
  return Object.fromEntries(entries);
}

// A schema can require a literal null. The ordinary merge API uses null for
// deletion, so apply those edits in the store callback instead.
function containsNull(value: unknown): boolean {
  return value === null || (isRecord(value) && Object.values(value).some(containsNull));
}
function applyDocumentPatch(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
  document: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...existing };
  for (const [key, edit] of Object.entries(patch)) {
    const previous = existing[key],
      next = document[key];
    if (!Object.hasOwn(document, key)) delete result[key];
    else if (isRecord(edit) && isRecord(next))
      result[key] = applyDocumentPatch(isRecord(previous) ? previous : {}, edit, next);
    else result[key] = edit;
  }
  return result;
}

type WorkingMemoryDocument = string | Record<string, unknown> | null;
type Details = Awaited<ReturnType<typeof getWorkingMemoryDetails>>;
function workingMemorySchema(details: Details) {
  return details.usesSchema ? z.union([z.record(z.string(), z.unknown()), z.null()]) : undefined;
}
function extractorConfig(details?: Details): ExtractorConfig<WorkingMemoryDocument> {
  return {
    name: 'Working Memory',
    includePreviousExtraction: false,
    metadataKeyPath: false,
    retryStructuredExtractionOnEmptyObject: true,
    instructions: details
      ? buildWorkingMemoryInstructions(details)
      : async context => buildWorkingMemoryInstructions(await getWorkingMemoryDetails(context)),
    schema: details
      ? workingMemorySchema(details)
      : async context => workingMemorySchema(await getWorkingMemoryDetails(context)),
    onExtracted: async ({ current, memory, threadId, resourceId, requestContext }) => {
      const memoryConfig = parseMemoryRequestContext(requestContext)?.memoryConfig;
      const config = memory!.getMergedThreadConfig(memoryConfig ?? {});
      const configuredSchema = config.workingMemory?.schema;

      let document: unknown = current;
      if (configuredSchema) {
        // An empty object carries no update (some providers, e.g. Gemini, can only emit `{}` for the generic
        // record schema), and storing it would wipe the existing working memory.
        if (current === null || isEmptyPlainObject(current)) {
          return undefined;
        }
        document = await validateAgainstConfiguredSchema(configuredSchema, current);
        // Validation drops nulls in optional fields, so `{"name": null}` can become `{}`.
        if (
          document === null ||
          (isEmptyPlainObject(document) &&
            (!details?.current ||
              config.workingMemory?.scope === 'thread' ||
              !isRecord(current) ||
              !Object.values(current).includes(null)))
        ) {
          return undefined;
        }
      }

      const workingMemory = typeof document === 'string' ? document : (JSON.stringify(document) ?? '');
      if (!workingMemory.trim()) {
        return undefined;
      }

      const args = { threadId, resourceId, memoryConfig };
      if (!details || !resourceId || config.workingMemory?.scope === 'thread' || !memory!.storage) {
        await memory!.updateWorkingMemory({ ...args, workingMemory });
        return document as WorkingMemoryDocument;
      }
      const snapshot = details.current ?? null;
      const patch =
        configuredSchema && isRecord(document)
          ? diffDocument(parseWorkingMemoryJson(snapshot) ?? {}, document)
          : undefined;
      if (patch && !Object.keys(patch).length) return document as WorkingMemoryDocument;
      const merge = (existing?: string) => {
        if (patch && isRecord(document)) {
          return JSON.stringify(applyDocumentPatch(parseWorkingMemoryJson(existing) ?? {}, patch, document));
        }
        if ((existing || null) !== snapshot && existing !== workingMemory)
          throw new WorkingMemoryConflict('Working memory changed during observation');
        return workingMemory;
      };
      const store = await memory!.storage.getStore('memory');
      if (!store) throw new Error('Memory storage domain is not available');
      if (store.supportsAtomicWorkingMemoryMerge) {
        if (patch && !containsNull(document)) await memory!.mergeWorkingMemory({ ...args, workingMemory: patch });
        else await store.mergeResourceWorkingMemory({ resourceId, merge });
      } else {
        const release = await acquireWorkingMemoryLock(`resource-${resourceId}`);
        try {
          const existing = await memory!.getWorkingMemory(args);
          await store.updateResource({ resourceId, workingMemory: merge(existing ?? undefined) });
        } finally {
          release();
        }
      }
      return document as WorkingMemoryDocument;
    },
  };
}

export class WorkingMemoryExtractor extends Extractor<WorkingMemoryDocument> {
  constructor() {
    super(extractorConfig(), false, true);
  }

  override async resolve(context: ExtractorRuntimeContext) {
    // Keep the exact prompt snapshot local to this invocation, not the shared extractor.
    const details = await getWorkingMemoryDetails(context);
    return new Extractor<WorkingMemoryDocument>(extractorConfig(details), false, true);
  }
}
