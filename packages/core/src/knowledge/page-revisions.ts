import { isDeepStrictEqual } from 'node:util';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { KnowledgeInvalidCursorError } from '../storage/domains/knowledge/pages';
import type { KnowledgePage } from '../storage/domains/knowledge/pages';
import { KnowledgeSequenceSchemaInvalidError } from '../storage/domains/knowledge/schemas';
import type { KnowledgePropertySchema } from '../storage/domains/knowledge/schemas';
import type { KnowledgeHostWriter } from './host-writes';
import { pageRecord, pageRecordError, PageRecordInvalidError } from './page-record';
import type { KnowledgeSchemaRuntime } from './schema-runtime';

/** @experimental */
export interface KnowledgeMovePagesToRevisionInput {
  /** The property schema's name. */
  schema: string;
  /** The revision to move pages to. It must be the schema's current one, or the call throws. */
  revision: string;
  /** From the previous call's result. Leave it out to start. */
  cursor?: string;
  /** The most pages to read in this call. Default 100. */
  limit?: number;
  /**
   * Returns the page's properties under the new revision, for example dollars turned into cents. It
   * can run again for a page that was edited meanwhile, so it must not have side effects. Without
   * it, properties stay as they are.
   */
  convert?(page: KnowledgePage): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Recorded as the writer of pages whose properties `convert` changed. Default `host`. */
  author?: string;
}

/** @experimental */
export interface KnowledgeMovePagesToRevisionResult {
  /** Pages this call moved. */
  moved: number;
  /** Pages this call left on their earlier revision, because their properties don't fit the new one. */
  unfit: { id: string; field: string; message: string }[];
  /**
   * Pass it to the next call. Undefined once a whole pass over the schema's pages moved nothing. A
   * later pass can return a page in `unfit` again.
   */
  cursor?: string;
}

/** Each lost race means someone else saved the page, so a handful covers a busy one. */
const MAX_ATTEMPTS = 8;

/** @internal */
export async function moveKnowledgePagesToRevision(
  host: KnowledgeHostWriter,
  { schema, revision, cursor, limit = 100, convert, author = 'host' }: KnowledgeMovePagesToRevisionInput,
): Promise<KnowledgeMovePagesToRevisionResult> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer.');
  const pass = readCursor(cursor);
  const storage = await host.getStorage();
  if (!host.schemas || !storage.listPagesBySchema || !storage.replacePageRecord)
    throw new KnowledgeUnsupportedCapabilityError('replacePageRecord');
  // Read once, so every page of the batch gets the definition saved here.
  const registrations = await storage.getSchemas();
  const schemas = host.schemas.inTransaction({ getSchemas: async () => registrations });
  const { definitions } = await schemas.record(schema, null);
  const definition = definitions[0]!;
  if (definition.revision !== revision) {
    throw new KnowledgeSequenceSchemaInvalidError(
      `propertySchemas.${schema}`,
      `has ${definition.revision ? `"${definition.revision}"` : 'no revision'} as its current revision, not "${revision}".`,
    );
  }
  await host.schemas.saveDefinitions(storage, new Map([[schema, definition]]));

  const result: KnowledgeMovePagesToRevisionResult = { moved: 0, unfit: [] };
  const pages = await storage.listPagesBySchema({ schema, after: pass.after, limit });
  for (const listed of pages) {
    let page: KnowledgePage | null = listed;
    for (let attempt = 1; page && !page.deletedAt && isBehind(page, revision); attempt++) {
      try {
        await movePage(storage, schemas, page, { convert, author });
        result.moved++;
        break;
      } catch (error) {
        if (error instanceof PageRecordInvalidError) {
          result.unfit.push({ id: page.id, field: error.field, message: error.message });
          break;
        }
        const name = (error as Error | undefined)?.name;
        const lostRace = error instanceof KnowledgeConflictError || name === 'KnowledgeNotFoundError';
        if (!lostRace || attempt === MAX_ATTEMPTS) throw error;
        page = await storage.getPage({ id: page.id, read: 'all' });
      }
    }
  }
  const moved = pass.moved || result.moved > 0;
  if (pages.length === limit) result.cursor = JSON.stringify({ after: pages.at(-1)!.id, moved });
  // A page saved meanwhile can be behind the cursor, so only a pass that moves nothing is the last.
  else if (moved) result.cursor = JSON.stringify({ moved: false });
  return result;
}

const isBehind = (page: KnowledgePage, revision: string) =>
  !!page.schemaBinding && page.schemaBinding.revision !== revision;

/** Saves the page's properties and new binding together, only over the version that was read. */
async function movePage(
  storage: KnowledgeStorage,
  schemas: KnowledgeSchemaRuntime,
  page: KnowledgePage,
  { convert, author }: Pick<KnowledgeMovePagesToRevisionInput, 'convert' | 'author'>,
): Promise<void> {
  const properties = convert ? await convert(structuredClone(page)) : page.properties;
  const parent = page.parentId ? await storage.getPage({ id: page.parentId, read: 'all' }) : null;
  let record;
  try {
    // Checked as a new page's record would be, so it gets the current definition's binding.
    record = await pageRecord(
      storage,
      schemas,
      { schema: page.schema, type: page.type, properties },
      { parent: parent ?? undefined, definitions: new Map<string, KnowledgePropertySchema>() },
    );
  } catch (error) {
    throw pageRecordError(error);
  }
  if (page.requireStrictPages !== undefined) record!.requireStrictPages = page.requireStrictPages;
  await storage.replacePageRecord!({
    id: page.id,
    expectedVersion: page.version,
    record: record!,
    provenance: { author: author! },
    // Changing only the revision isn't an edit: it would wake everything that watches the page.
    quiet: isDeepStrictEqual(record!.properties, page.properties),
  });
}

function readCursor(cursor: string | undefined): { after?: string; moved: boolean } {
  if (cursor === undefined) return { moved: false };
  try {
    const { after, moved } = JSON.parse(cursor);
    if ((after === undefined || typeof after === 'string') && typeof moved === 'boolean') return { after, moved };
  } catch {
    // Refused below.
  }
  throw new KnowledgeInvalidCursorError(cursor);
}
