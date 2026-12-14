import { z } from 'zod';
import { KnowledgeRequestError } from './http';
import type { KnowledgeHttp } from './http';

/**
 * Read-only views of a Knowledge instance, the way the Platform dashboard's explorer reads it: the
 * page tree, a page with its notes, lexical search, the activity feed, and importers with their
 * imported pages, runs and per-run changes. Every read goes through the instance's project check,
 * the configured fetch and no-redirect transport, and keeps the service's paging cursors.
 *
 * Knowledge has no separate "document" or "chunk" model: a page is the document, its body and notes
 * are its content, an importer is where its pages come from, and an importer run is one ingestion.
 */

export interface KnowledgeProvenanceView {
  /** Who wrote it, e.g. `agent:support` or `host`. */
  author: string;
  /** The thread the change came from, when it came from one. */
  sourceThreadId?: string;
}

export interface KnowledgePageSummary {
  id: string;
  /** The page's home scope; a scope page's own id. */
  scopeId: string;
  parentId: string | null;
  isScope: boolean;
  /** A scope page's address, e.g. `org:acme`. */
  address?: string;
  /** An ordinary page's key among its siblings. */
  key?: string;
  name: string;
  description?: string;
  version: number;
  createdBy?: KnowledgeProvenanceView;
  updatedBy?: KnowledgeProvenanceView;
  createdAt: string;
  updatedAt: string;
  /** Readable children, when the service could count them. */
  childCount?: number;
  /** `childCount` is a lower bound. */
  childCountCapped?: boolean;
  /** An importer is still writing the page; its body isn't final. */
  pending?: boolean;
}

export interface KnowledgePageContent extends KnowledgePageSummary {
  body: string;
}

export interface KnowledgeNoteView {
  id: string;
  pageId: string;
  text: string;
  /** When the noted fact was true or observed. */
  when?: string;
  /** Scope pages the note is visible under. */
  stampScopeIds: string[];
  /** Pages the note mentions. */
  mentions: string[];
  provenance: KnowledgeProvenanceView;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeTreeLevel {
  /** Child scopes first (all of them, on the first page), then child pages in order. */
  pages: KnowledgePageSummary[];
  /** Pass as `cursor` for more child pages. */
  nextCursor: string | null;
  /** The service stopped walking scopes at its limit, so some may be missing. */
  truncated: boolean;
}

export interface KnowledgePageDetail {
  page: KnowledgePageContent;
  /** Readable ancestors, root first. */
  ancestors: KnowledgePageSummary[];
  notes: KnowledgeNoteView[];
  /** Pass as `noteCursor` for more notes. */
  notesNextCursor: string | null;
  /** Readable pages the notes mention or are stamped to. */
  related: KnowledgePageSummary[];
  /** Notes on other pages that mention this one (first page). */
  mentionedBy: KnowledgeNoteView[];
}

export type KnowledgeSearchHit =
  | { type: 'page'; page: KnowledgePageContent }
  | { type: 'note'; note: KnowledgeNoteView; page: KnowledgePageContent };

export interface KnowledgeActivityEvent {
  id: string;
  action: string;
  scopeId: string;
  pageId: string;
  noteId?: string;
  provenance: KnowledgeProvenanceView;
  createdAt: string;
}

export interface KnowledgeActivityPage {
  /** Newest first. */
  events: KnowledgeActivityEvent[];
  nextCursor: string | null;
}

export interface KnowledgeImporterRunView {
  id: string;
  importerId: string;
  trigger: string;
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | (string & {});
  /** A built-in importer's failure, as text. */
  error: string | null;
  /** A custom importer's failure, as a fixed code. */
  errorCode: string | null;
  pagesCreated: number;
  pagesUpdated: number;
  pagesRemoved: number;
  startedAt: string;
  completedAt: string | null;
}

export interface KnowledgeImporterSchedule {
  /** UTC cron expression. */
  cron: string;
  enabled: boolean;
  nextRunAt: string | null;
}

/**
 * Where an instance's pages come from. Settings and credential slots are left out: the inspector
 * shows what an importer is and how it last ran, never its configuration.
 */
export interface KnowledgeImporterView {
  id: string;
  /** `builtin` for an importer Platform runs through a connection, `custom` for one the app deploys. */
  source: 'builtin' | 'custom';
  /** The built-in provider, e.g. `linear`, or the custom importer class's label. */
  label: string;
  /** Scope address the pages are written under. */
  scope: string;
  /** The connection a built-in importer reads through. */
  connectionId?: string;
  pathPrefix?: string;
  /** The environment a custom importer runs in. */
  environmentId?: string;
  environmentName?: string | null;
  /** False when a custom importer's live deploy doesn't offer it, so its runs fail. */
  inLiveDeploy?: boolean;
  paused: boolean;
  schedule: KnowledgeImporterSchedule | null;
  latestRun: KnowledgeImporterRunView | null;
}

export interface KnowledgeImportedPage {
  address: string;
  name: string;
  path: string;
  pageId: string | null;
  importedAt: string | null;
}

export interface KnowledgeImporterRunChange {
  address: string;
  name: string;
  path: string;
  pageId: string | null;
  change: 'created' | 'updated' | 'removed' | 'moved' | 'stubbed' | (string & {});
  changedAt: string | null;
  /** The run kept a body diff for this page. Absent from runs before diffs were kept. */
  hasDiff?: boolean;
}

export interface KnowledgeImporterRunChanges {
  run: KnowledgeImporterRunView;
  changes: KnowledgeImporterRunChange[];
  /** Pass as `after` to continue. */
  nextCursor: string | null;
  /** Every change is listed and the run is over. */
  done: boolean;
}

export interface KnowledgePaged<T> {
  items: T[];
  nextCursor: string | null;
}

interface Read {
  signal?: AbortSignal;
}

const id = z.string().min(1).max(512);
const cursor = z.string().min(1).max(4096);
const limit = (max: number) => z.number().int().min(1).max(max);

const treeInput = z.object({ parentId: id.optional(), cursor: cursor.optional(), limit: limit(100).optional() });
const pageInput = z.object({ pageId: id, noteCursor: cursor.optional(), noteLimit: limit(100).optional() });
const searchInput = z.object({
  query: z.string().trim().min(1).max(200),
  scopeIds: z.array(id).max(20).optional(),
  limit: limit(100).optional(),
});
const activityInput = z.object({
  scopeId: id.optional(),
  pageId: id.optional(),
  cursor: cursor.optional(),
  limit: limit(100).optional(),
});
const listInput = z.object({ importerId: id, cursor: cursor.optional(), limit: limit(100).optional() });
const runInput = z.object({ importerId: id, runId: id });
const changesInput = runInput.extend({ after: cursor.optional(), limit: limit(500).optional() });
const diffInput = runInput.extend({ address: z.string().min(1).max(2048) });

const text = z.string();
const optionalText = z
  .string()
  .nullish()
  .transform(value => value ?? undefined);
const nullableText = z
  .string()
  .nullish()
  .transform(value => value ?? null);
const count = z
  .number()
  .nullish()
  .transform(value => value ?? 0);
const provenance = z.object({ author: text, sourceThreadId: optionalText });

const pageSummary = z.object({
  id: text,
  scopeId: text,
  parentId: nullableText,
  isScope: z.boolean().default(false),
  address: optionalText,
  key: optionalText,
  name: text,
  description: optionalText,
  version: z.number().default(0),
  createdBy: provenance.optional(),
  updatedBy: provenance.optional(),
  createdAt: text,
  updatedAt: text,
  childCount: z.number().optional(),
  childCountCapped: z.boolean().optional(),
  pending: z.boolean().optional(),
});
const pageContent = pageSummary.extend({
  body: z
    .string()
    .nullish()
    .transform(value => value ?? ''),
});
const note = z.object({
  id: text,
  pageId: text,
  text,
  when: optionalText,
  stampScopeIds: z.array(text).default([]),
  mentions: z.array(text).default([]),
  provenance,
  createdAt: text,
  updatedAt: text,
});
const run = z.object({
  id: text,
  importerId: text,
  trigger: text,
  status: text,
  error: nullableText,
  errorCode: nullableText,
  pagesCreated: count,
  pagesUpdated: count,
  pagesRemoved: count,
  startedAt: text,
  completedAt: nullableText,
});
const schedule = z
  .object({ cron: text, enabled: z.boolean(), nextRunAt: nullableText })
  .nullish()
  .transform(value => value ?? null);

const treeResponse = z.object({
  pages: z.array(pageSummary),
  nextCursor: nullableText,
  truncated: z.boolean().default(false),
});
const pageResponse = z.object({
  page: pageContent,
  ancestors: z.array(pageSummary).default([]),
  notes: z.array(note).default([]),
  notesNextCursor: nullableText,
  related: z.array(pageSummary).default([]),
  mentionedBy: z.array(note).default([]),
});
const searchResponse = z.object({
  results: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('page'), page: pageContent }),
      z.object({ type: z.literal('note'), note, page: pageContent }),
    ]),
  ),
});
const activityResponse = z.object({
  events: z.array(
    z.object({
      id: text,
      action: text,
      scopeId: text,
      pageId: text,
      noteId: optionalText,
      provenance,
      createdAt: text,
    }),
  ),
  nextCursor: nullableText,
});
const importer = z
  .object({
    id: text,
    source: z.string().nullish(),
    provider: z.string().nullish(),
    label: z.string().nullish(),
    importer: z.string().nullish(),
    scope: text,
    connectionId: optionalText,
    pathPrefix: optionalText,
    environmentId: optionalText,
    environmentName: z.string().nullish(),
    inLiveDeploy: z.boolean().optional(),
    paused: z.boolean().nullish(),
    schedule,
    latestRun: run.nullish().transform(value => value ?? null),
  })
  .transform(
    ({ source, provider, label, importer: importerClass, paused, environmentName, ...rest }): KnowledgeImporterView => {
      const custom = source === 'custom';
      return {
        ...rest,
        source: custom ? 'custom' : 'builtin',
        label: (custom ? (label ?? importerClass) : provider) ?? rest.id,
        paused: paused ?? false,
        ...(custom ? { environmentName: environmentName ?? null } : {}),
      };
    },
  );
const importersResponse = z.object({ importers: z.array(importer) });
const importedPagesResponse = z.object({
  pages: z.array(z.object({ address: text, name: text, path: text, pageId: nullableText, importedAt: nullableText })),
  nextCursor: nullableText,
});
const runsResponse = z.object({ runs: z.array(run), nextCursor: nullableText });
const change = z.object({
  address: text,
  name: text,
  path: text,
  pageId: nullableText,
  change: text,
  changedAt: nullableText,
  hasDiff: z.boolean().optional(),
});
const changesResponse = z.object({
  run,
  changes: z.array(change),
  nextCursor: nullableText,
  done: z.boolean(),
});
const diffResponse = z.object({ diff: nullableText });

function query(values: Record<string, string | number | string[] | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

const segment = encodeURIComponent;

export class PlatformKnowledgeInspection {
  readonly instanceId: string;
  readonly #http: KnowledgeHttp;

  constructor(instanceId: string, http: KnowledgeHttp) {
    this.instanceId = instanceId;
    this.#http = http;
  }

  /** One level of the page tree. Without `parentId`, the root scopes. */
  async tree(options: { parentId?: string; cursor?: string; limit?: number } & Read = {}): Promise<KnowledgeTreeLevel> {
    const { parentId, cursor, limit } = treeInput.parse(options);
    return this.#get(`/tree${query({ parentId, cursor, limit })}`, treeResponse, 'Listing Knowledge pages', options);
  }

  /** A page with its body, its notes (paged), and the pages around it. */
  async page(
    pageId: string,
    options: { noteCursor?: string; noteLimit?: number } & Read = {},
  ): Promise<KnowledgePageDetail> {
    const input = pageInput.parse({ pageId, noteCursor: options.noteCursor, noteLimit: options.noteLimit });
    return this.#get(
      `/pages/${segment(input.pageId)}${query({ noteCursor: input.noteCursor, noteLimit: input.noteLimit })}`,
      pageResponse,
      'Reading a Knowledge page',
      options,
    );
  }

  /**
   * Pages and notes matching the words of `query`, best first. The search is lexical (word matches
   * ranked by rarity), so it makes no model or embedding calls.
   */
  async search(
    text: string,
    options: { scopeIds?: string[]; limit?: number } & Read = {},
  ): Promise<KnowledgeSearchHit[]> {
    const input = searchInput.parse({ query: text, scopeIds: options.scopeIds, limit: options.limit });
    const { results } = await this.#get(
      `/search${query({ q: input.query, scopeId: input.scopeIds, limit: input.limit })}`,
      searchResponse,
      'Searching Knowledge',
      options,
    );
    return results;
  }

  /** Page and note changes, newest first. */
  async activity(
    options: { scopeId?: string; pageId?: string; cursor?: string; limit?: number } & Read = {},
  ): Promise<KnowledgeActivityPage> {
    return this.#get(
      `/activity${query(activityInput.parse(options))}`,
      activityResponse,
      'Reading Knowledge activity',
      options,
    );
  }

  /** The instance's importers with their schedule and latest run. */
  async listImporters(options: Read = {}): Promise<KnowledgeImporterView[]> {
    const { importers } = await this.#get('/importers', importersResponse, 'Listing Knowledge importers', options);
    return importers;
  }

  /** Pages an importer has written. */
  async importedPages(
    importerId: string,
    options: { cursor?: string; limit?: number } & Read = {},
  ): Promise<KnowledgePaged<KnowledgeImportedPage>> {
    const input = listInput.parse({ importerId, cursor: options.cursor, limit: options.limit });
    const { pages, nextCursor } = await this.#get(
      `/importers/${segment(input.importerId)}/pages${query({ cursor: input.cursor, limit: input.limit })}`,
      importedPagesResponse,
      'Listing imported pages',
      options,
    );
    return { items: pages, nextCursor };
  }

  /** An importer's runs, newest first. */
  async listRuns(
    importerId: string,
    options: { cursor?: string; limit?: number } & Read = {},
  ): Promise<KnowledgePaged<KnowledgeImporterRunView>> {
    const input = listInput.parse({ importerId, cursor: options.cursor, limit: options.limit });
    const { runs, nextCursor } = await this.#get(
      `/importers/${segment(input.importerId)}/runs${query({ cursor: input.cursor, limit: input.limit })}`,
      runsResponse,
      'Listing importer runs',
      options,
    );
    return { items: runs, nextCursor };
  }

  async getRun(importerId: string, runId: string, options: Read = {}): Promise<KnowledgeImporterRunView> {
    const input = runInput.parse({ importerId, runId });
    return this.#get(
      `/importers/${segment(input.importerId)}/runs/${segment(input.runId)}`,
      run,
      'Reading an importer run',
      options,
    );
  }

  /** The pages one run created, updated, moved or removed, in the order it changed them. */
  async runChanges(
    importerId: string,
    runId: string,
    options: { after?: string; limit?: number } & Read = {},
  ): Promise<KnowledgeImporterRunChanges> {
    const input = changesInput.parse({ importerId, runId, after: options.after, limit: options.limit });
    return this.#get(
      `/importers/${segment(input.importerId)}/runs/${segment(input.runId)}/changes${query({ after: input.after, limit: input.limit })}`,
      changesResponse,
      'Listing a run’s changes',
      options,
    );
  }

  /** The body diff a run kept for one page, or `null` when it kept none. */
  async runDiff(importerId: string, runId: string, address: string, options: Read = {}): Promise<string | null> {
    const input = diffInput.parse({ importerId, runId, address });
    const { diff } = await this.#get(
      `/importers/${segment(input.importerId)}/runs/${segment(input.runId)}/diff${query({ address: input.address })}`,
      diffResponse,
      'Reading a run’s page diff',
      options,
    );
    return diff;
  }

  async #get<T extends z.ZodType>(path: string, schema: T, action: string, options: Read): Promise<z.output<T>> {
    const response = await this.#http.send(path, { signal: options.signal });
    if (!response.ok) throw await KnowledgeRequestError.from(response, action);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new KnowledgeRequestError(response.status, `${action} returned a response that isn't JSON`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new KnowledgeRequestError(response.status, `${action} returned an unexpected response`);
    }
    return parsed.data;
  }
}
