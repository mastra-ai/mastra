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
   * Returns the page's properties under the new revision, for example dollars turned into cents.
   * Without it, properties stay as they are. It can run more than once for a page, so it must not have
   * side effects. Moving back to an earlier revision and then forward converts values again.
   */
  convert?(page: KnowledgePage): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Recorded as the writer of pages whose properties `convert` changed. Default `host`. */
  author?: string;
  /** Reads one pass and writes nothing. `moved` counts the pages that would move. */
  dryRun?: boolean;
}

/** @experimental */
export interface KnowledgeMovePagesToRevisionResult {
  /** Pages this call moved. */
  moved: number;
  /** Pages this call left for the next pass, because other writes kept changing them. */
  skipped: number;
  /**
   * Pages this call left on their earlier revision, because their properties don't fit the new one.
   * Each pass lists them again.
   */
  unfit: { id: string; field: string; message: string }[];
  /** Which pass over the schema's pages this call was part of, from 1. */
  pass: number;
  /** Pass it to the next call. Undefined once a whole pass moved and skipped nothing. */
  cursor?: string;
}

/** Each lost race means someone else saved the page, so a handful covers a busy one. */
const MAX_ATTEMPTS = 8;

/** @internal */
export async function moveKnowledgePagesToRevision(
  host: KnowledgeHostWriter,
  {
    schema,
    revision,
    cursor,
    limit = 100,
    convert,
    author = 'host',
    dryRun = false,
  }: KnowledgeMovePagesToRevisionInput,
): Promise<KnowledgeMovePagesToRevisionResult> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer.');
  const at = readCursor(cursor, { schema, revision, dryRun });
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
  if (!dryRun) await host.schemas.saveDefinitions(storage, new Map([[schema, definition]]));

  const result: KnowledgeMovePagesToRevisionResult = { moved: 0, skipped: 0, unfit: [], pass: at.pass };
  const pages = await storage.listPagesBySchema({ schema, after: at.after, limit });
  for (const listed of pages) {
    let page: KnowledgePage | null = listed;
    for (let attempt = 1; page && !page.deletedAt && isBehind(page, revision); attempt++) {
      try {
        await movePage(storage, schemas, page, { convert, author, dryRun });
        result.moved++;
        break;
      } catch (error) {
        if (error instanceof PageRecordInvalidError) {
          result.unfit.push({ id: page.id, field: error.field, message: error.message });
          break;
        }
        const name = (error as Error | undefined)?.name;
        if (!(error instanceof KnowledgeConflictError) && name !== 'KnowledgeNotFoundError') throw error;
        if (attempt === MAX_ATTEMPTS) {
          result.skipped++;
          break;
        }
        page = await storage.getPage({ id: page.id, read: 'all' });
      }
    }
  }
  const unfinished = at.unfinished || result.moved + result.skipped > 0;
  const next = { schema, revision, dryRun, pass: at.pass, unfinished };
  if (pages.length === limit) result.cursor = JSON.stringify({ ...next, after: pages.at(-1)!.id });
  // A page saved meanwhile can be behind the cursor, so only a pass that moves nothing is the last.
  else if (unfinished && !dryRun) result.cursor = JSON.stringify({ ...next, pass: at.pass + 1, unfinished: false });
  return result;
}

const isBehind = (page: KnowledgePage, revision: string) =>
  !!page.schemaBinding && page.schemaBinding.revision !== revision;

/** Saves the page's properties and new binding together, only over the version that was read. */
async function movePage(
  storage: KnowledgeStorage,
  schemas: KnowledgeSchemaRuntime,
  page: KnowledgePage,
  { convert, author, dryRun }: Pick<KnowledgeMovePagesToRevisionInput, 'convert' | 'author' | 'dryRun'>,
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
  if (dryRun) return;
  await storage.replacePageRecord!({
    id: page.id,
    expectedVersion: page.version,
    record: record!,
    provenance: { author: author! },
    // Changing only the revision isn't an edit: it would wake everything that watches the page.
    quiet: isDeepStrictEqual(record!.properties, page.properties),
  });
}

interface MoveCursor {
  schema: string;
  revision: string;
  dryRun: boolean;
  pass: number;
  /** Whether this pass has moved or skipped a page. */
  unfinished: boolean;
  after?: string;
}

function readCursor(
  cursor: string | undefined,
  move: Pick<MoveCursor, 'schema' | 'revision' | 'dryRun'>,
): Pick<MoveCursor, 'pass' | 'unfinished' | 'after'> {
  if (cursor === undefined) return { pass: 1, unfinished: false };
  try {
    const { schema, revision, dryRun, pass, unfinished, after } = JSON.parse(cursor) as MoveCursor;
    if (
      schema === move.schema &&
      revision === move.revision &&
      dryRun === move.dryRun &&
      Number.isInteger(pass) &&
      typeof unfinished === 'boolean' &&
      (after === undefined || typeof after === 'string')
    )
      return { pass, unfinished, after };
  } catch {
    // Refused below.
  }
  throw new KnowledgeInvalidCursorError(cursor);
}
