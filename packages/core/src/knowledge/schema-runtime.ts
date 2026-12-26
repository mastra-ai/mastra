import type { KnowledgePropertySchema, KnowledgeStorage } from '../storage/domains/knowledge';
import {
  checkKnowledgeSchema,
  checkKnowledgeSchemaRef,
  KNOWLEDGE_SEQUENCE_ITEM_TYPE,
  KNOWLEDGE_SCHEMA_REF,
  KnowledgeSequenceSchemaInvalidError,
  knowledgeSchemaFingerprint,
  readKnowledgeRegistration,
  riskyKnowledgeSchemaChanges,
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

/** What the resolver reads: the store itself, or a write transaction on it. */
export type KnowledgeSchemaSource = Pick<
  KnowledgeStorage,
  'getSchemas' | 'getSchemaDefinition' | 'listSchemaDefinitions'
>;

/**
 * The one resolver for named property schemas: config `propertySchemas` first, then the store's
 * `getSchemas()` for names config doesn't declare. Host sinks, agent tools and reads all ask it. @internal
 */
export class KnowledgeSchemaRuntime {
  readonly #config: Record<string, KnowledgePropertySchema>;
  #stored?: { readAt: number; schemas: Promise<Record<string, KnowledgePropertySchema>> };
  /** Store entries already warned about, by name and reason, so a bad entry warns once, not every read. */
  readonly #warned: Set<string>;
  /** Definitions the root store is known to hold; saved again after a short window, in case it was cleared. */
  #definitions = { readAt: -Infinity, saved: new Set<string>() };

  constructor(
    config: Record<string, KnowledgePropertySchema>,
    private readonly getStorage: () => Promise<KnowledgeSchemaSource>,
    private readonly warn: (message: string) => void,
    warned = new Set<string>(),
  ) {
    this.#warned = warned;
    this.#config = config;
  }

  /** Reads the current registration through the write transaction, never the root connection. */
  inTransaction(storage: KnowledgeSchemaSource): KnowledgeSchemaRuntime {
    return new KnowledgeSchemaRuntime(this.#config, async () => storage, this.warn, this.#warned);
  }

  /** Only a repeatable-read snapshot can reuse registrations and history across records. */
  inPolicySnapshot(snapshot: KnowledgeSchemaSource) {
    const registrations = snapshot.getSchemas();
    const history = new Map<string, ReturnType<NonNullable<KnowledgeSchemaSource['listSchemaDefinitions']>>>();
    const source: KnowledgeSchemaSource = { getSchemas: () => registrations };
    const list = snapshot.listSchemaDefinitions?.bind(snapshot);
    if (list) {
      source.listSchemaDefinitions = ({ name }) => {
        let entries = history.get(name);
        if (!entries) {
          entries = list({ name });
          history.set(name, entries);
        }
        return entries;
      };
      source.getSchemaDefinition = async ({ name, fingerprint }) =>
        (await source.listSchemaDefinitions!({ name })).find(entry => entry.fingerprint === fingerprint)?.definition ??
        null;
    }
    return this.inTransaction(source);
  }

  fingerprints() {
    return Object.fromEntries(
      Object.entries(this.#config).map(([name, schema]) => [name, knowledgeSchemaFingerprint(schema)]),
    );
  }

  /** Keep both sources' sensitivity even if their definitions disagree. */
  async policySchemas(fingerprints: Record<string, string> = {}) {
    const source = await this.getStorage();
    const stored = await source.getSchemas();
    const unresolved = new Set<string>();
    const sensitive = new Set<string>();
    for (const name of new Set([...Object.keys(this.#config), ...Object.keys(stored), ...Object.keys(fingerprints)])) {
      const saved = await source.listSchemaDefinitions?.({ name });
      for (const schema of [this.#config[name], stored[name], ...(saved ?? []).map(entry => entry.definition)]) {
        if (!schema || typeof schema !== 'object' || !('types' in schema) || !schema.types) continue;
        for (const [type, info] of Object.entries(schema.types)) if (info?.sensitive) sensitive.add(type);
      }
      try {
        for (const entry of saved ?? []) {
          const definition = checkKnowledgeSchema(entry.definition, `propertySchemas.${name}`);
          if (knowledgeSchemaFingerprint(definition) !== entry.fingerprint) unresolved.add(name);
        }
        const schema = this.#current(name, stored);
        if (Object.hasOwn(fingerprints, name) && fingerprints[name] !== knowledgeSchemaFingerprint(schema))
          unresolved.add(name);
      } catch (error) {
        if (!(error instanceof KnowledgeSequenceSchemaInvalidError)) throw error;
        unresolved.add(name);
      }
    }
    return { unresolved, sensitive: [...sensitive] };
  }

  /** The schema `name` resolves to, or null when neither config nor the store declares it. */
  async schema(name: string): Promise<KnowledgePropertySchema | null> {
    if (Object.hasOwn(this.#config, name)) return this.#config[name]!;
    const stored = await this.#readStored().schemas;
    return Object.hasOwn(stored, name) ? stored[name]! : null;
  }

  /**
   * The definitions a record write may use: its values must fit one of them. `stored` when they come
   * from the store's saved definitions. Record writes cannot use the read cache or legacy
   * config-first shadowing.
   */
  async record(
    name: string,
    type: string | null,
    options: { protected?: boolean; binding?: KnowledgeRecordBinding & { strict?: boolean } } = {},
  ) {
    checkKnowledgeSchemaRef(name, 'schema');
    if (type !== null && !KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type))
      throw new KnowledgeSequenceSchemaInvalidError('type', 'must be a local type key.');
    const path = `propertySchemas.${name}`;
    const storage = await this.getStorage();
    const resolved = this.#current(name, await storage.getSchemas());
    const checkProtected = (definition: KnowledgePropertySchema) => {
      if (options.protected && (!definition.strict || !definition.revision)) {
        throw new KnowledgeSequenceSchemaInvalidError(path, 'requires a strict definition with a reviewed revision.');
      }
    };
    const binding: KnowledgeRecordBinding = {
      name,
      version: 1,
      revision: resolved.revision,
      fingerprint: knowledgeSchemaFingerprint(resolved),
      typeId: type === null ? null : `${name}:${type}`,
    };
    const previous = options.binding;
    if (!previous) {
      checkProtected(resolved);
      return { definitions: [resolved], binding, stored: false };
    }
    const mismatch = () => new KnowledgeSequenceSchemaInvalidError(path, 'does not match the pinned definition.');
    if (previous.version !== binding.version || previous.name !== name || previous.typeId !== binding.typeId)
      throw mismatch();
    const applies = (definition: KnowledgePropertySchema) =>
      definition.revision === previous.revision &&
      (previous.strict === undefined || previous.strict === (definition.strict === true));
    if (previous.revision === resolved.revision) {
      await this.#warnRisky(storage, resolved, previous, binding.fingerprint);
      if (!applies(resolved)) throw mismatch();
      checkProtected(resolved);
      // A definition edited under the same revision still applies: the caller checks the values against it.
      return { definitions: [resolved], binding: previous, stored: false };
    }
    // Another revision's record follows its own definitions. There can be several: a later edit may
    // use a property the definition it was first saved with doesn't list. That first one is tried
    // first, so a refusal names what it breaks.
    const stored = ((await storage.listSchemaDefinitions?.({ name })) ?? [])
      .filter(entry => applies(entry.definition))
      .sort((a, b) => Number(b.fingerprint === previous.fingerprint) - Number(a.fingerprint === previous.fingerprint));
    if (!stored.length) throw mismatch();
    const definitions = stored.map(entry => entry.definition);
    definitions.forEach(checkProtected);
    return { definitions, binding: previous, stored: true };
  }

  /** Warns once for each definition whose change under the same revision its records may not meet. */
  async #warnRisky(
    storage: KnowledgeSchemaSource,
    next: KnowledgePropertySchema,
    previous: KnowledgeRecordBinding,
    fingerprint: string,
  ): Promise<void> {
    const { name, revision } = previous;
    const key = `${name}\0${previous.fingerprint}\0${fingerprint}`;
    if (previous.fingerprint === fingerprint || !storage.getSchemaDefinition || this.#warned.has(key)) return;
    const before = await storage.getSchemaDefinition({ name, fingerprint: previous.fingerprint });
    if (!before || this.#warned.has(key)) return;
    this.#warned.add(key);
    const changes = riskyKnowledgeSchemaChanges(before, next);
    if (!changes.length) return;
    this.warn(
      `Knowledge property schema "${name}" changed ${revision ? `under the same revision "${revision}"` : 'without a revision'}, and saved pages may no longer fit it: ${changes.join('; ')}. Give the changed definition a new revision to keep those pages on the earlier one.`,
    );
  }

  /** The definition record writes use, from config or the store's schemas. */
  #current(name: string, stored: Record<string, unknown>): KnowledgePropertySchema {
    const path = `propertySchemas.${name}`;
    const registered = Object.hasOwn(stored, name) ? readKnowledgeRegistration(stored[name], path) : undefined;
    const configured = Object.hasOwn(this.#config, name) ? checkKnowledgeSchema(this.#config[name], path) : undefined;
    if (registered && configured && knowledgeSchemaFingerprint(registered) !== knowledgeSchemaFingerprint(configured)) {
      throw new KnowledgeSequenceSchemaInvalidError(path, 'has conflicting configured and stored definitions.');
    }
    const resolved = configured ?? registered;
    if (!resolved) throw new KnowledgeSequenceSchemaInvalidError(path, 'has no definition.');
    return resolved;
  }

  /**
   * Keeps these definitions in the store, before a page is saved with one. Pass the definitions the
   * pages are checked against: a second read could find a schema that changed in between. A
   * definition whose page then isn't saved does no harm.
   */
  async saveDefinitions(
    storage: KnowledgeStorage,
    definitions: ReadonlyMap<string, KnowledgePropertySchema>,
  ): Promise<void> {
    if (!storage.saveSchemaDefinition) return;
    // Only what the root store saved is remembered: a transaction can still roll back.
    const root = storage === (await this.getStorage());
    const now = Date.now();
    if (now < this.#definitions.readAt || now - this.#definitions.readAt >= KNOWLEDGE_STORE_SCHEMAS_TTL_MS) {
      this.#definitions = { readAt: now, saved: new Set() };
    }
    const saved = root ? this.#definitions.saved : new Set<string>();
    // Sorted, so two transactions saving the same definitions never wait for each other in a circle.
    for (const name of [...definitions.keys()].sort()) {
      const definition = definitions.get(name)!;
      const fingerprint = knowledgeSchemaFingerprint(definition);
      const key = `${name}\0${fingerprint}`;
      if (saved.has(key)) continue;
      await storage.saveSchemaDefinition({ name, fingerprint, definition });
      saved.add(key);
    }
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
