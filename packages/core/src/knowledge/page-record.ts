import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { isJsonValue, withoutUndefinedProperties } from '../storage/domains/knowledge/json';
import type { KnowledgePage, KnowledgePageFacts } from '../storage/domains/knowledge/pages';
import type { KnowledgePropertySchema } from '../storage/domains/knowledge/schemas';
import {
  checkKnowledgeProperties,
  knowledgePropertiesSchemaFor,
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
  input: Omit<PageFactsInput, 'requireStrictPages'>;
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
    if (error instanceof KnowledgeSequenceItemPropertiesError) {
      const field = error.invalidType ? 'type' : `properties.${error.key}`;
      throw new PageRecordInvalidError(field, `Invalid page field: ${field}.`);
    }
    if (error instanceof KnowledgeSequenceSchemaInvalidError) {
      throw new PageRecordInvalidError(error.path === 'type' ? 'type' : 'schema', error.message);
    }
    throw error;
  }
}

export type PageFactsInput = Pick<KnowledgePageFacts, 'schema' | 'properties' | 'requireStrictPages'> & {
  type?: string | null;
  /** Replace all properties against the current declaration, on a versioned edit only. */
  rewrite?: boolean;
  /** Optional properties deliberately omitted from the replacement. */
  clear?: string[];
};

function checkReplacement(
  definition: KnowledgePropertySchema,
  type: string | null,
  current: KnowledgePage,
  properties: Record<string, unknown>,
  clear: string[],
  importer: boolean,
) {
  if (type !== null && !Object.hasOwn(definition.types ?? {}, type))
    throw new PageRecordInvalidError('type', 'Unknown target page type.');
  const shape = knowledgePropertiesSchemaFor(definition, type);
  const declared = (key: string) => !shape || Object.hasOwn(shape.properties, key);
  for (const key of Object.keys(properties))
    if (!declared(key))
      throw new PageRecordInvalidError(`properties.${key}`, `properties.${key} is not declared by the target.`);
  for (const key of clear) {
    if (
      !declared(key) ||
      (!shape && !Object.hasOwn(current.properties ?? {}, key)) ||
      shape?.required?.includes(key) ||
      Object.hasOwn(properties, key)
    )
      throw new PageRecordInvalidError(`properties.${key}`, `Cannot clear properties.${key}.`);
  }
  if (importer) return;
  for (const key of Object.keys(current.properties ?? {})) {
    if (declared(key) && !Object.hasOwn(properties, key) && !clear.includes(key))
      throw new PageRecordInvalidError(`properties.${key}`, `Supply properties.${key} or explicitly clear it.`);
  }
}

export function hasPageFacts(input: PageFactsInput): boolean {
  return (
    input.rewrite === true ||
    input.clear !== undefined ||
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
    importer?: boolean;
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
  const rewrite = input.rewrite === true;
  if (
    input.clear !== undefined &&
    (!rewrite || !Array.isArray(input.clear) || input.clear.some(k => typeof k !== 'string'))
  )
    throw new PageRecordInvalidError('clear', 'clear requires a rewrite and a list of optional property names.');
  if (rewrite) {
    if (!storage.getCapabilities().pageRewrites) throw new KnowledgeUnsupportedCapabilityError('pageRewrites');
    if (!current?.schemaBinding || !input.schema || input.schema !== current.schema)
      throw new PageRecordInvalidError('schema', 'A rewrite requires the existing page schema.');
    if (input.properties === undefined)
      throw new PageRecordInvalidError('properties', 'A rewrite requires complete properties.');
    if (current.type && input.type === undefined && !options.importer)
      throw new PageRecordInvalidError('type', 'Supply type or use null to remove it.');
  }
  for (const key of ['schema', 'type'] as const) {
    if (rewrite && key === 'type' && (input.type == null || typeof input.type === 'string')) continue;
    if (input[key] !== undefined && (typeof input[key] !== 'string' || (current && input[key] !== current[key]))) {
      throw new PageRecordInvalidError(key, `Cannot remove or change page ${key} without migration.`);
    }
  }
  const schema = input.schema ?? current?.schema;
  const type = rewrite ? (input.type ?? undefined) : (input.type ?? current?.type);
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
      binding: rewrite ? undefined : current?.schemaBinding,
    });
    const resolved = fittingDefinition(definitions, type ?? null, facts.properties ?? null);
    if (rewrite && current && properties)
      checkReplacement(resolved, type ?? null, current, properties, input.clear ?? [], !!options.importer);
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
