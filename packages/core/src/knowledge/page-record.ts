import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { isJsonValue, withoutUndefinedProperties } from '../storage/domains/knowledge/json';
import type { KnowledgePage, KnowledgePageFacts } from '../storage/domains/knowledge/pages';
import type { KnowledgePropertySchema } from '../storage/domains/knowledge/schemas';
import {
  checkKnowledgeProperties,
  KNOWLEDGE_SEQUENCE_ITEM_TYPE,
  KnowledgeSequenceItemPropertiesError,
  KnowledgeSequenceSchemaInvalidError,
} from '../storage/domains/knowledge/schemas';
import { MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES } from '../storage/domains/knowledge/sequences';
import { KnowledgeSchemaRuntime } from './schema-runtime';

export class PageRecordInvalidError extends TypeError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'PageRecordInvalidError';
  }
}

/**
 * Validate public facts and resolve the schema binding without creating pages or parents.
 * Pass trusted rows from the write transaction: the current page for edits, and the destination
 * parent for creates and moves. The writer must still enforce the version when it saves the record.
 * @experimental
 */
export async function validateKnowledgePageRecord({
  storage,
  propertySchemas,
  input,
  current,
  parent,
  expectedVersion,
}: {
  storage: KnowledgeStorage;
  propertySchemas: Record<string, KnowledgePropertySchema>;
  input: Pick<KnowledgePageFacts, 'schema' | 'type' | 'properties'>;
  current?: KnowledgePage;
  parent?: KnowledgePage;
  expectedVersion?: number;
}): Promise<KnowledgePageFacts | undefined> {
  if (expectedVersion !== undefined && current?.version !== expectedVersion) {
    throw new KnowledgeConflictError(current?.id ?? 'page');
  }
  const schemas = new KnowledgeSchemaRuntime(
    propertySchemas,
    async () => storage,
    () => {},
  );
  try {
    return await pageRecord(storage, schemas, input, { current, parent, expectedVersion });
  } catch (error) {
    throw pageRecordError(error);
  }
}

/** A schema or value refusal as the page field it is about; any other error as it is. */
export function pageRecordError(error: unknown): unknown {
  if (error instanceof KnowledgeSequenceItemPropertiesError) {
    const field = error.invalidType ? 'type' : `properties.${error.key}`;
    return new PageRecordInvalidError(field, `Invalid page field: ${field}.`);
  }
  if (error instanceof KnowledgeSequenceSchemaInvalidError) {
    return new PageRecordInvalidError(error.path === 'type' ? 'type' : 'schema', error.message);
  }
  return error;
}

export type PageFactsInput = Pick<KnowledgePageFacts, 'schema' | 'type' | 'properties' | 'requireStrictPages'>;

export function hasPageFacts(input: PageFactsInput): boolean {
  return (
    input.schema !== undefined ||
    input.type !== undefined ||
    input.properties !== undefined ||
    input.requireStrictPages !== undefined
  );
}

/** The first definition the properties fit; when they fit none, the first one's refusal. */
function fittingDefinition(
  definitions: KnowledgePropertySchema[],
  type: string | null,
  properties: Record<string, unknown> | null,
): KnowledgePropertySchema {
  const refusals: unknown[] = [];
  for (const resolvedSchema of definitions) {
    try {
      checkKnowledgeProperties({ resolvedSchema, type, properties });
      return resolvedSchema;
    } catch (error) {
      refusals.push(error);
    }
  }
  throw refusals[0];
}

/** Resolve the whole resulting record before a writer creates parents, links or projections. */
export async function pageRecord(
  storage: KnowledgeStorage,
  schemas: KnowledgeSchemaRuntime | undefined,
  input: PageFactsInput,
  options: {
    current?: KnowledgePage;
    parent?: KnowledgePage;
    host?: boolean;
    expectedVersion?: number;
    /** Collects the definition the page was checked against, for the caller to save; without it, it is saved here. */
    definitions?: Map<string, KnowledgePropertySchema>;
  } = {},
): Promise<KnowledgePageFacts | undefined> {
  const { current } = options;
  const parent =
    options.parent ?? (current?.parentId ? await storage.getPage({ id: current.parentId, read: 'all' }) : null);
  if (
    input.requireStrictPages !== undefined &&
    (!options.host || current || typeof input.requireStrictPages !== 'boolean')
  ) {
    throw new PageRecordInvalidError('requireStrictPages', 'requireStrictPages is only available on host creation.');
  }
  if (!hasPageFacts(input) && !(current && hasPageFacts(current)) && !parent?.requireStrictPages) return;
  if (!storage.getCapabilities().pageRecordsV1) throw new KnowledgeUnsupportedCapabilityError('pageRecordsV1');
  if (current && input.properties !== undefined && options.expectedVersion !== current.version) {
    throw new PageRecordInvalidError('expectedVersion', 'Replacing properties requires the expected page version.');
  }
  for (const key of ['schema', 'type'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || (current && input[key] !== current[key]))) {
      throw new PageRecordInvalidError(key, `Cannot remove or change page ${key} without migration.`);
    }
  }
  const schema = input.schema ?? current?.schema;
  const type = input.type ?? current?.type;
  if (type !== undefined && !KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type))
    throw new PageRecordInvalidError('type', 'Invalid page type.');
  const properties =
    input.properties === undefined ? current?.properties : withoutUndefinedProperties(input.properties);
  if (
    properties !== undefined &&
    (!properties || typeof properties !== 'object' || Array.isArray(properties) || isJsonValue(properties) !== true)
  ) {
    throw new PageRecordInvalidError('properties', 'Page properties must be a JSON object.');
  }
  if (
    input.properties !== undefined &&
    new TextEncoder().encode(JSON.stringify(properties)).length > MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES
  ) {
    throw new PageRecordInvalidError(
      'properties',
      `Page properties must be at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES} bytes as JSON.`,
    );
  }
  const facts: KnowledgePageFacts = {};
  if (properties !== undefined) facts.properties = structuredClone(properties);
  if (type !== undefined) facts.type = type;
  const requirement = input.requireStrictPages ?? current?.requireStrictPages;
  if (requirement !== undefined) facts.requireStrictPages = requirement;
  if (schema !== undefined) {
    if (!schemas || (current && !current.schemaBinding))
      throw new PageRecordInvalidError('schema', 'Missing page schema binding.');
    const { definitions, binding, stored } = await schemas.record(schema, type ?? null, {
      protected: parent?.requireStrictPages,
      binding: current?.schemaBinding,
    });
    const resolved = fittingDefinition(definitions, type ?? null, facts.properties ?? null);
    facts.schema = schema;
    facts.schemaBinding = { ...binding, strict: resolved.strict === true };
    if (stored) return facts;
    if (options.definitions) options.definitions.set(schema, resolved);
    else await schemas.saveDefinitions(storage, new Map([[schema, resolved]]));
  } else if (parent?.requireStrictPages || current?.schemaBinding) {
    throw new PageRecordInvalidError('schema', 'This collection requires a strict page schema.');
  }
  return facts;
}
