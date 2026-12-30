import { KnowledgeNotFoundError } from '../../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../../storage/domains/knowledge/base';
import type { KnowledgeImportersStorage } from '../../storage/domains/knowledge/importers';
import { parseKnowledgeSequenceTime } from '../../storage/domains/knowledge/json';
import { KnowledgeSequenceSchemaInvalidError } from '../../storage/domains/knowledge/schemas';
import type { KnowledgePropertySchema } from '../../storage/domains/knowledge/schemas';
import {
  checkKnowledgeSequenceLightItem,
  KnowledgeSequenceOrderByChangeError,
  KnowledgeSequenceNotFoundError,
  KnowledgeSequencePageItemError,
  KnowledgeSequenceTooManyChildrenError,
} from '../../storage/domains/knowledge/sequences';
import type {
  KnowledgeSequenceItemRemoveInput,
  MarkKnowledgeSequenceInput,
  UpsertKnowledgeSequenceItemInput,
} from '../../storage/domains/knowledge/sequences';
import { knowledgeItemBodyLinks } from '../links';
import type {
  KnowledgeImportDeclaration,
  KnowledgeImportRefusal,
  KnowledgeImportSequenceItem,
  KnowledgeImporterSequenceOp,
  KnowledgeImportItemCounts,
} from './types';
import { unstorableFieldFinder } from './unstorable-text';

/** Item IDs agents write their own items under (step A); an importer never takes one. */
export const KNOWLEDGE_SEQUENCE_AGENT_ITEM_PREFIX = 'agent:';

export interface KnowledgeImportSequenceSinkInput {
  /** The flush's transaction view, after its page ops applied. */
  storage: KnowledgeStorage;
  importers: KnowledgeImportersStorage;
  bindingId: string;
  /** The binding's importer id: an `itemSchema` it declares is stored as `<importer id>/<name>`. */
  importer: string;
  /** The property schemas the importer declares now, by short name; an own schema wins only for these. */
  declared?: Readonly<Record<string, KnowledgePropertySchema>>;
  /** Page ops of the flush that carry a sequence declaration and weren't refused, in flush order. */
  declarations: KnowledgeImportDeclaration[];
  ops: KnowledgeImporterSequenceOp[];
  /** `writtenBy` on every item the flush writes. */
  writtenBy: string;
  /** Resolves an `itemSchema` name from Knowledge config and the store's schemas. */
  schema(name: string): Promise<KnowledgePropertySchema | null>;
}

export interface KnowledgeImportSequenceSinkResult {
  items: KnowledgeImportItemCounts;
  refused: KnowledgeImportRefusal[];
  /** Only markSequence success can resolve a refused declaration. */
  declared: Set<string>;
  /** Items whose upsert or remove landed, written or found unchanged. */
  accepted: { sourceId: string; externalId: string }[];
  /** Whether anything was written: a declaration or an item. */
  applied: boolean;
  /** Items each sequence's flush created, updated or removed, to (re)index after commit. */
  embeds: KnowledgeImportItemEmbedJob[];
}

/** A sequence's changed items, by external id, for the semantic index. */
export type KnowledgeImportItemEmbedJob = { sequenceId: string; externalIds: string[] };

/** Declaration errors that refuse that one page's declaration; all happen before markSequence writes. */
const declarationRefused = (error: unknown) =>
  error instanceof KnowledgeNotFoundError ||
  error instanceof KnowledgeSequenceOrderByChangeError ||
  error instanceof KnowledgeSequenceSchemaInvalidError ||
  error instanceof KnowledgeSequenceTooManyChildrenError;

const toInput = (
  item: KnowledgeImportSequenceItem,
  writtenBy: string,
  resolvedSchema: KnowledgePropertySchema | null,
): Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'> => ({
  resolvedSchema,
  externalId: item.externalId,
  // The host checked both are ISO 8601 date-times when it parsed the flush.
  ...(item.occurredAt !== undefined ? { occurredAt: parseKnowledgeSequenceTime(item.occurredAt)! } : {}),
  ...(item.editedAt !== undefined ? { editedAt: parseKnowledgeSequenceTime(item.editedAt)! } : {}),
  ...(item.type !== undefined ? { type: item.type } : {}),
  ...(item.title !== undefined ? { title: item.title } : {}),
  ...(item.body !== undefined ? { body: item.body } : {}),
  ...(item.links !== undefined ? { links: item.links } : {}),
  ...(item.properties !== undefined ? { properties: item.properties } : {}),
  ...(item.position !== undefined ? { position: item.position } : {}),
  ...(item.after !== undefined ? { after: item.after } : {}),
  ...(item.before !== undefined ? { before: item.before } : {}),
  writtenBy,
});

/**
 * Applies a flush's sequence declarations and item ops, after its page ops, in the same transaction.
 * Each declaration marks its page a sequence; then each sequence's items go in one bulk upsert and
 * one bulk remove, in flush order within each. Upserts go before removes, so an item the source both
 * sent and deleted in one flush ends deleted, whichever order the ops came in.
 * Every refusal is per op and the rest of the flush still commits; refusals happen before writes.
 */
export async function applyKnowledgeImportSequenceOps(
  input: KnowledgeImportSequenceSinkInput,
): Promise<KnowledgeImportSequenceSinkResult> {
  const { storage, importers, bindingId, writtenBy } = input;
  const result: KnowledgeImportSequenceSinkResult = {
    items: { created: 0, updated: 0, unchanged: 0, removed: 0, refused: 0 },
    refused: [],
    accepted: [],
    declared: new Set(),
    applied: false,
    embeds: [],
  };
  if (input.declarations.length === 0 && input.ops.length === 0) return result;
  const sequences = storage.sequences;
  // The host advertises sequences only over a store that has them.
  if (!sequences) throw new Error('Knowledge importer: this store has no sequence storage.');

  // One node read per distinct sourceId named, as a declaration or as an op's sequence.
  const pageIds = new Map<string, string | null>();
  const pageOf = async (sourceId: string) => {
    if (!pageIds.has(sourceId)) pageIds.set(sourceId, (await importers.getNode(bindingId, sourceId))?.pageId ?? null);
    return pageIds.get(sourceId)!;
  };

  // One resolution per schema name per flush, so a config change can't split a flush.
  const schemas = new Map<string, Promise<KnowledgePropertySchema | null>>();
  const schemaOf = (name: string) => {
    if (!schemas.has(name)) schemas.set(name, input.schema(name));
    return schemas.get(name)!;
  };

  for (const declaration of input.declarations) {
    const pageId = await pageOf(declaration.sourceId);
    if (!pageId) continue;
    try {
      // The host parsed the declaration; markSequence checks the name's form, this its existence.
      const marked = { ...declaration.sequence } as Omit<MarkKnowledgeSequenceInput, 'pageId'>;
      // A schema the importer declares now wins over a config schema of the same short name. A schema
      // only an older version declared stays stored for the items that reference it, but no longer
      // shadows config: after a rollback the config schema wins again.
      const own =
        marked.itemSchema && input.declared && Object.hasOwn(input.declared, marked.itemSchema)
          ? `${input.importer}/${marked.itemSchema}`
          : undefined;
      if (own && (await schemaOf(own))) marked.itemSchema = own;
      if (marked.itemSchema && !(await schemaOf(marked.itemSchema))) {
        throw new KnowledgeSequenceSchemaInvalidError(
          'sequence itemSchema',
          `names "${marked.itemSchema}", which no property schema has.`,
        );
      }
      const { status } = await sequences.markSequence({ pageId, ...marked });
      result.declared.add(declaration.sourceId);
      if (status !== 'unchanged') result.applied = true;
    } catch (error) {
      if (!declarationRefused(error)) throw error;
      // The page sink skips the upsert of a page someone merged away; its declaration goes with it,
      // whatever it was refused for (the schema is checked before the page is looked up).
      if ((await storage.getPage({ id: pageId, read: 'all' }))?.mergedInto) continue;
      result.refused.push({ sourceId: declaration.sourceId, reason: 'invalid', field: 'sequence' });
    }
  }

  const refuse = (
    sequence: string,
    externalId: string,
    reason: KnowledgeImportRefusal['reason'] = 'invalid',
    field?: string,
  ) => {
    result.refused.push({ sourceId: sequence, externalId, reason, ...(field ? { field } : {}) });
    result.items.refused++;
  };
  const bySequence = new Map<string, KnowledgeImporterSequenceOp[]>();
  // Whether `properties` can hold it depends on the store, which refuses the item itself if not.
  const unstorable = unstorableFieldFinder(storage);
  for (const op of input.ops) {
    const { externalId, ...item } = op.op === 'sequenceItem' ? op.sequenceItem : op;
    const lost = unstorable({ sequence: op.sequence, externalId, ...item }, ['properties']);
    if (lost) {
      // Nothing could be saved under such an ID, so its removal is done.
      if (op.op === 'sequenceItem') refuse(op.sequence, externalId, 'invalid', lost);
      else result.accepted.push({ sourceId: op.sequence, externalId });
      continue;
    }
    const group = bySequence.get(op.sequence);
    if (group) group.push(op);
    else bySequence.set(op.sequence, [op]);
  }
  for (const [sequence, ops] of bySequence) {
    const pageId = await pageOf(sequence);
    const marked = pageId ? await sequences.getSequence({ pageId }) : null;
    if (!pageId || !marked) {
      for (const op of ops) refuse(sequence, op.op === 'sequenceItem' ? op.sequenceItem.externalId : op.externalId);
      continue;
    }
    const upserts: KnowledgeImportSequenceItem[] = [];
    const changed = new Set<string>();
    const removes: KnowledgeSequenceItemRemoveInput[] = [];
    for (const op of ops) {
      const externalId = op.op === 'sequenceItem' ? op.sequenceItem.externalId : op.externalId;
      if (externalId.startsWith(KNOWLEDGE_SEQUENCE_AGENT_ITEM_PREFIX)) {
        refuse(sequence, externalId);
        continue;
      }
      if (op.op === 'sequenceItem') {
        upserts.push(op.sequenceItem);
        continue;
      }
      try {
        checkKnowledgeSequenceLightItem(pageId, externalId);
      } catch (error) {
        if (!(error instanceof KnowledgeSequencePageItemError)) throw error;
        refuse(sequence, externalId);
        continue;
      }
      removes.push({ externalId, writtenBy });
    }
    // Bulk writers check the sequence's live page before writing, unlike getSequence. Each call
    // refuses only its own items: upserts that committed stay counted if the removes then miss.
    const refuseIfGone = (error: unknown, items: { externalId: string }[]) => {
      if (!(error instanceof KnowledgeSequenceNotFoundError)) throw error;
      for (const item of items) refuse(sequence, item.externalId);
    };
    // Fail closed: without the schema the sequence names, items could drift from the shape readers rely on.
    const resolvedSchema = marked.itemSchema ? await schemaOf(marked.itemSchema) : null;
    if (marked.itemSchema && !resolvedSchema) {
      for (const item of upserts) refuse(sequence, item.externalId, 'schema-missing');
      upserts.length = 0;
    }
    if (upserts.length > 0) {
      try {
        // Bodies with no `[[` have no links: skip the timeline read and the resolver's reads.
        const linking = upserts.some(item => item.body?.includes('[['));
        const timeline = linking ? await storage.getPage({ id: pageId, read: 'all' }) : null;
        const bodyLinks = timeline
          ? await knowledgeItemBodyLinks(
              storage,
              timeline,
              upserts.map(item => item.body),
            )
          : upserts.map(() => []);
        const results = await sequences.upsertItems({
          sequenceId: pageId,
          items: upserts.map((item, i) => ({
            ...toInput(item, writtenBy, resolvedSchema),
            ...(bodyLinks[i] ? { bodyLinks: bodyLinks[i] } : {}),
          })),
          refusals: 'report',
        });
        results.forEach((written, i) => {
          if (written.status === 'refused')
            return refuse(sequence, upserts[i]!.externalId, 'invalid', refusedField(written.error));
          result.accepted.push({ sourceId: sequence, externalId: upserts[i]!.externalId });
          if (written.status === 'created' || written.status === 'updated') {
            result.items[written.status]++;
            result.applied = true;
            changed.add(upserts[i]!.externalId);
          } else result.items.unchanged++;
        });
      } catch (error) {
        refuseIfGone(error, upserts);
      }
    }
    if (removes.length > 0) {
      try {
        for (const [i, removed] of (await sequences.removeItems({ sequenceId: pageId, items: removes })).entries()) {
          result.accepted.push({ sourceId: sequence, externalId: removes[i]!.externalId });
          if (removed.status === 'removed') {
            result.items.removed++;
            result.applied = true;
            changed.add(removes[i]!.externalId);
          } else result.items.unchanged++;
        }
      } catch (error) {
        refuseIfGone(error, removes);
      }
    }
    if (changed.size > 0) result.embeds.push({ sequenceId: pageId, externalIds: [...changed] });
  }
  return result;
}

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/**
 * The field a refused item names, bounded so an error from any store can't carry item text: a plain
 * field name, or `properties.<key>` for a key the property schema declares. Never the message.
 */
function refusedField(error: unknown): string | undefined {
  const e = error as { name?: unknown; field?: unknown; key?: unknown } | undefined;
  if (e?.name === 'KnowledgeSequenceItemPropertiesError' && typeof e.key === 'string') {
    const key = e.key.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
    return key ? `properties.${key}` : 'properties';
  }
  return typeof e?.field === 'string' && FIELD_NAME.test(e.field) ? e.field : undefined;
}
