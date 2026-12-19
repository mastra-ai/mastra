import type { KnowledgePropertySchema, KnowledgeStorage } from '../storage/domains/knowledge';
import { checkKnowledgeSchema, KNOWLEDGE_SCHEMA_REF } from '../storage/domains/knowledge';

/** How long the store's property schemas are reused before {@link KnowledgeSchemaRuntime.schema} reads them again. */
export const KNOWLEDGE_STORE_SCHEMAS_TTL_MS = 30_000;

/**
 * A sequence's item schema as reads return it: the name it stores, the schema that name resolves to
 * now, and whether config (or the store) no longer declares it.
 */
export interface KnowledgeResolvedItemSchema {
  name: string;
  resolved: KnowledgePropertySchema | null;
  /** True when neither config `propertySchemas` nor the store declares this name: reads still work, item upserts are refused. */
  schemaMissing: boolean;
}

/**
 * The one resolver for named property schemas: config `propertySchemas` first, then the store's
 * `getSchemas()` for names config doesn't declare. Host sinks, agent tools and reads all ask it. @internal
 */
export class KnowledgeSchemaRuntime {
  readonly #config: Record<string, KnowledgePropertySchema>;
  #stored?: { readAt: number; schemas: Promise<Record<string, KnowledgePropertySchema>> };
  /** Store entries already warned about, by name and reason, so a bad entry warns once, not every read. */
  readonly #warned = new Set<string>();

  /** @internal The original declarations, without any cached store entries. */
  archiveConfig() {
    return structuredClone(this.#config);
  }

  constructor(
    config: Record<string, KnowledgePropertySchema>,
    private readonly getStorage: () => Promise<KnowledgeStorage>,
    private readonly warn: (message: string) => void,
  ) {
    this.#config = config;
  }

  /** The schema `name` resolves to, or null when neither config nor the store declares it. */
  async schema(name: string): Promise<KnowledgePropertySchema | null> {
    if (Object.hasOwn(this.#config, name)) return this.#config[name]!;
    const stored = await this.#readStored().schemas;
    return Object.hasOwn(stored, name) ? stored[name]! : null;
  }

  /** Every schema name config and the store declare, config first. */
  async names(): Promise<string[]> {
    const stored = await this.#readStored().schemas;
    return [...new Set([...Object.keys(this.#config), ...Object.keys(stored)])];
  }

  /** Every item type a config or store schema marks `sensitive`. */
  async sensitiveItemTypes(): Promise<string[]> {
    const stored = await this.#readStored().schemas;
    const types = new Set<string>();
    for (const schema of [...Object.values(this.#config), ...Object.values(stored)]) {
      for (const [type, declared] of Object.entries(schema.types ?? {})) if (declared.sensitive) types.add(type);
    }
    return [...types];
  }

  /** A sequence's stored `itemSchema` name as reads return it; null when it names none. */
  async itemSchema(name: string | null): Promise<KnowledgeResolvedItemSchema | null> {
    if (name === null) return null;
    const resolved = await this.schema(name);
    return { name, resolved, schemaMissing: resolved === null };
  }

  /** Makes the next lookup read the store's schemas again. */
  invalidate(): void {
    this.#stored = undefined;
  }

  #readStored(): { readAt: number; schemas: Promise<Record<string, KnowledgePropertySchema>> } {
    const now = Date.now();
    // `now >= readAt` keeps a clock that moved backwards from extending the window.
    if (this.#stored && now >= this.#stored.readAt && now - this.#stored.readAt < KNOWLEDGE_STORE_SCHEMAS_TTL_MS) {
      return this.#stored;
    }
    const entry = {
      readAt: now,
      schemas: this.getStorage().then(async storage => this.#checkStored(await storage.getSchemas())),
    };
    this.#stored = entry;
    // A failed read isn't kept, so the next call tries again.
    entry.schemas.catch(() => {
      if (this.#stored === entry) this.#stored = undefined;
    });
    return entry;
  }

  /** Keeps the store's valid entries; skips a bad name or schema with one warning naming it. */
  #checkStored(stored: Record<string, unknown>): Record<string, KnowledgePropertySchema> {
    const out: Record<string, KnowledgePropertySchema> = {};
    for (const [name, schema] of Object.entries(stored ?? {})) {
      if (Object.hasOwn(this.#config, name)) continue;
      let reason: string | undefined;
      if (!KNOWLEDGE_SCHEMA_REF.test(name)) {
        reason =
          'the name must be lowercase letters, digits, "_" or "-", starting with a letter or digit, at most 64, optionally after "<importer id>/".';
      } else {
        try {
          out[name] = checkKnowledgeSchema(schema, `propertySchemas.${name}`);
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
        }
      }
      if (reason !== undefined && !this.#warned.has(`${name}\0${reason}`)) {
        this.#warned.add(`${name}\0${reason}`);
        this.warn(`Knowledge skipped the store's property schema "${name}": ${reason}`);
      }
    }
    return out;
  }
}
