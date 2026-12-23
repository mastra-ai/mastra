import type { KnowledgePropertySchema, KnowledgeStorage } from '../storage/domains/knowledge';
import {
  checkKnowledgeSchema,
  checkKnowledgeSchemaRef,
  KNOWLEDGE_SEQUENCE_ITEM_TYPE,
  KNOWLEDGE_SCHEMA_REF,
  KnowledgeSequenceSchemaInvalidError,
  knowledgeSchemaFingerprint,
  readKnowledgeRegistration,
} from '../storage/domains/knowledge';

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

export interface KnowledgeRecordBinding {
  name: string;
  version: 1;
  revision?: string;
  fingerprint: string;
  typeId: string | null;
}

/**
 * Earlier definitions of one config schema that saved pages may still be bound to. List a binding only
 * after checking that every value saved under it meets the current definition: Knowledge trusts the list.
 *
 * @experimental
 */
export interface KnowledgeSchemaPredecessors {
  /** The fingerprint of the definition the bindings were checked against; the list is ignored for any other. */
  current: string;
  /** The exact `schemaBinding` values pages carry. */
  bindings: readonly (KnowledgeRecordBinding & { strict: boolean })[];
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

  constructor(
    config: Record<string, KnowledgePropertySchema>,
    private readonly getStorage: () => Promise<KnowledgeStorage>,
    private readonly warn: (message: string) => void,
    private readonly predecessors: Readonly<Record<string, KnowledgeSchemaPredecessors>> = {},
  ) {
    this.#config = config;
  }

  /** Reads the current registration through the write transaction, never the root connection. */
  inTransaction(storage: KnowledgeStorage): KnowledgeSchemaRuntime {
    return new KnowledgeSchemaRuntime(this.#config, async () => storage, this.warn, this.predecessors);
  }

  /** The schema `name` resolves to, or null when neither config nor the store declares it. */
  async schema(name: string): Promise<KnowledgePropertySchema | null> {
    if (Object.hasOwn(this.#config, name)) return this.#config[name]!;
    const stored = await this.#readStored().schemas;
    return Object.hasOwn(stored, name) ? stored[name]! : null;
  }

  /** Record writes cannot use the read cache or legacy config-first shadowing. */
  async record(
    name: string,
    type: string | null,
    options: { protected?: boolean; binding?: KnowledgeRecordBinding & { strict?: boolean } } = {},
  ) {
    checkKnowledgeSchemaRef(name, 'schema');
    if (type !== null && !KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type))
      throw new KnowledgeSequenceSchemaInvalidError('type', 'must be a local type key.');
    const path = `propertySchemas.${name}`;
    const stored = await (await this.getStorage()).getSchemas();
    const registered = Object.hasOwn(stored, name) ? readKnowledgeRegistration(stored[name], path) : undefined;
    const configured = Object.hasOwn(this.#config, name) ? checkKnowledgeSchema(this.#config[name], path) : undefined;
    if (registered && configured && knowledgeSchemaFingerprint(registered) !== knowledgeSchemaFingerprint(configured)) {
      throw new KnowledgeSequenceSchemaInvalidError(path, 'has conflicting configured and stored definitions.');
    }
    const resolved = configured ?? registered;
    if (!resolved) throw new KnowledgeSequenceSchemaInvalidError(path, 'has no definition.');
    if (options.protected && (!resolved.strict || !resolved.revision)) {
      throw new KnowledgeSequenceSchemaInvalidError(path, 'requires a strict definition with a reviewed revision.');
    }
    const binding: KnowledgeRecordBinding = {
      name,
      version: 1,
      revision: resolved.revision,
      fingerprint: knowledgeSchemaFingerprint(resolved),
      typeId: type === null ? null : `${name}:${type}`,
    };
    const previous = options.binding;
    if (
      previous &&
      (previous.version !== binding.version ||
        previous.name !== name ||
        previous.typeId !== binding.typeId ||
        previous.revision !== binding.revision ||
        previous.fingerprint !== binding.fingerprint)
    ) {
      // Values are checked against the current definition; the page keeps the binding it was saved with.
      if (!registered && this.#isPredecessor(previous, binding, resolved.strict === true)) {
        return { resolved, binding: previous };
      }
      throw new KnowledgeSequenceSchemaInvalidError(path, 'does not match the pinned definition.');
    }
    return { resolved, binding };
  }

  /** Whether the host listed this exact binding for the current definition, differing only in fingerprint. */
  #isPredecessor(
    previous: KnowledgeRecordBinding & { strict?: boolean },
    current: KnowledgeRecordBinding,
    strict: boolean,
  ): boolean {
    const same = (a: KnowledgeRecordBinding & { strict?: boolean }, b: typeof a) =>
      a.name === b.name &&
      a.version === b.version &&
      a.typeId === b.typeId &&
      a.revision === b.revision &&
      a.strict === b.strict;
    if (!same(previous, { ...current, strict }) || !Object.hasOwn(this.predecessors, current.name)) return false;
    const known = this.predecessors[current.name]!;
    return (
      known.current === current.fingerprint &&
      known.bindings.some(binding => binding.fingerprint === previous.fingerprint && same(binding, previous))
    );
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
          out[name] = readKnowledgeRegistration(schema, `propertySchemas.${name}`);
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
