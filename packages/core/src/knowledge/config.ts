import type { MastraCompositeStore } from '../storage';
import type { KnowledgePropertySchema } from '../storage/domains/knowledge';
import type { MastraEmbeddingModel, MastraEmbeddingOptions, MastraVector } from '../vector';
import type { KnowledgeScopeDeclarations } from './declarations';
import type { KnowledgeImporterBase } from './importers';
import type { KnowledgeInstructionsOption } from './instructions';
import type { KnowledgeSchemaPredecessors } from './schema-runtime';

/** @experimental Knowledge APIs are experimental and may change without notice. */
export interface KnowledgeConfig {
  id?: string;
  name?: string;
  /** Prose context for agents. */
  description?: string;
  /**
   * The scope types and concrete scopes this Knowledge knows, who gets which role on them, and the
   * child scopes, pages and pins that come with them. Required: every run scope of an attached agent
   * must match a declaration. Spread `knowledgeMemoryScopes()` to declare Memory's `thread:` and
   * `resource:` scopes and an `org:` tenant; `{}` declares nothing.
   */
  scopes: KnowledgeScopeDeclarations;
  /**
   * Named property schemas, keyed by name (lowercase letters, digits, `_` and `-`, at most 64; at most
   * 50 schemas). A sequence names the one its items follow with `itemSchema`. Importers declare their
   * own, kept as `<importer id>/<name>`, so they need no entry here. Checked when Knowledge is constructed.
   */
  propertySchemas?: Record<string, KnowledgePropertySchema>;
  /**
   * Earlier definitions of `propertySchemas` entries, by schema name, that saved pages may still be bound
   * to. A page bound to a listed definition can be edited and moved: its values are checked against the
   * current definition and it keeps its binding. Only the definition may differ; the name, type,
   * `revision` and `strict` must match. Without an entry, a page bound to any other definition is refused.
   *
   * @experimental
   */
  schemaPredecessors?: Record<string, KnowledgeSchemaPredecessors>;
  storage?: MastraCompositeStore;
  /**
   * Vector store and embedder for semantic search. With both, `knowledge_search` blends keyword and
   * semantic results, and page and note writes made through the tools are embedded. Without them,
   * search is keyword only. Writes through `upsertPage`, `removePage` and the note methods are embedded
   * too; content written straight to the store is not.
   */
  vector?: MastraVector;
  embedder?: MastraEmbeddingModel<string>;
  embedderOptions?: MastraEmbeddingOptions;
  /**
   * Tools an attached agent gets: `true` for read and write (`knowledge_search`, `knowledge_read`,
   * `knowledge_page`, `knowledge_note`), `{ read: true }` for `knowledge_search` and `knowledge_read`,
   * `{ write: true }` for `knowledge_page` and `knowledge_note`. Off by default.
   *
   * `{ read: { maxTokens } }` turns read on and caps each `knowledge_read` body window or match
   * result and each `knowledge_list` result (estimated tokens, default 1,000, at least 100); the
   * tools say in `more` how to read on, and line-range writes accept at most one read's worth.
   * Raise it for large-context models or pages with long sections, lower it for small ones.
   *
   * `{ write: { allowBulkEdits: true } }` turns write on and lets `knowledge_page` delete a page
   * with every page under it in one call (`withChildren` plus `expectedPages`, the count the agent
   * expects to delete), up to 10,000 pages. Off by default: without it a page with child pages is refused.
   */
  tools?: boolean | { read?: boolean | { maxTokens?: number }; write?: boolean | { allowBulkEdits?: boolean } };
  /**
   * Pinned pages delivered to an attached agent every turn, plus the `knowledge_pin` tool. Needs
   * Memory. Off by default. `maxPins` defaults to 20, `maxTokens` (estimated, whole set) to the store budget or 500.
   */
  pinnedContext?: boolean | { maxPins?: number; maxTokens?: number };
  /** Usage instructions added whenever Knowledge attaches tools. */
  instructions?: KnowledgeInstructionsOption;
  /**
   * Importers this app runs against its own Knowledge storage: one instance per configured source,
   * e.g. `[new HelpSpotImporter({ id: 'support', target: 'docs#support', settings, credentials })]`.
   * Run one with `knowledge.importers.run(bindingId)`. Needs a storage adapter with importer
   * support (PostgreSQL, LibSQL, in-memory).
   *
   * @experimental
   */
  importers?: readonly KnowledgeImporterBase[];
}
