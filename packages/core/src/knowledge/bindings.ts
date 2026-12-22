import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JSONSchema7 } from 'json-schema';
import { standardSchemaToJSONSchema, toStandardSchema } from '../schema';
import type { PublicSchema } from '../schema';
import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { isJsonValue } from '../storage/domains/knowledge/json';
import type { KnowledgePage, KnowledgeActionBinding } from '../storage/domains/knowledge/pages';
import { knowledgeRoleAtLeast } from './declarations';
import type { KnowledgeRole } from './declarations';
import type { KnowledgeActionContext } from './dispatch';
import type { KnowledgePageFunctionInput } from './host-writes';
import type { KnowledgeImporterBase } from './importers/define';
import { pageRecord } from './page-record';
import type { KnowledgeRun } from './run';
import type { KnowledgeSchemaRuntime } from './schema-runtime';

export interface KnowledgeAction {
  description: string;
  revision: string;
  inputSchema: PublicSchema;
  outputSchema: PublicSchema;
  timeoutMs: number;
  execute(context: KnowledgeActionContext): Promise<unknown>;
}

export interface BindKnowledgeAction {
  owner?: string;
  pageId: string;
  expectedVersion: number;
  instanceId: string;
  definition: string;
  revision: string;
  action?: string;
  replaceBindingId?: string;
  writeTargetId?: string;
  acceptsDelegation?: boolean;
  delegate?: KnowledgeActionBinding['delegate'];
  minimumRole: KnowledgeRole;
  config?: Record<string, unknown>;
}

/** Set on a function page: the action it is an instance of. Its settings are never included. */
export interface KnowledgePageFunction {
  definition: string;
}

/** A page is a function when it has a default action, as a page is a sequence when it holds items. */
export function pageFunction(page: KnowledgePage): KnowledgePageFunction | undefined {
  const binding = page.actionBindings?.find(b => b.action === null);
  // An owned binding is stored as `owned/<definition>`.
  return binding && { definition: binding.owner ? binding.definition.slice(6) : binding.definition };
}

const localName = /^[a-z][a-z0-9_-]{0,63}$/;

function checkSettings(minimumRole: KnowledgeRole, config: unknown) {
  if (!['viewer', 'contributor', 'editor', 'owner'].includes(minimumRole)) throw new TypeError('Invalid minimum role.');
  if (isJsonValue(config, 32) !== true || Array.isArray(config) || typeof config !== 'object')
    throw new TypeError('Invalid action configuration.');
}

function describe(action: KnowledgeAction): {
  description: string;
  inputSchema: JSONSchema7;
  outputSchema: JSONSchema7;
} {
  if (
    !action.description.trim() ||
    !action.revision.trim() ||
    !Number.isSafeInteger(action.timeoutMs) ||
    action.timeoutMs < 1 ||
    action.timeoutMs > 2147483647
  )
    throw new TypeError('Invalid action declaration.');
  const inputSchema = standardSchemaToJSONSchema(toStandardSchema(action.inputSchema), {
    io: 'input',
    target: 'draft-07',
  });
  if (inputSchema.type !== 'object') throw new TypeError('Action input schema must declare an object.');
  return {
    description: action.description,
    inputSchema,
    outputSchema: standardSchemaToJSONSchema(toStandardSchema(action.outputSchema), {
      io: 'output',
      target: 'draft-07',
    }),
  };
}

export class KnowledgeActions {
  readonly #instances = new Map<string, KnowledgeImporterBase>();
  constructor(
    importers: readonly KnowledgeImporterBase[] = [],
    readonly ownerTransport?: import('./owner-transport').KnowledgeOwnerTransport,
  ) {
    for (const instance of importers) {
      for (const [name, action] of Object.entries(instance.actions ?? {})) {
        if (!localName.test(name)) throw new TypeError('Invalid local action name.');
        describe(action);
      }
      this.#instances.set(instance.binding.id, instance);
    }
  }

  get enabled() {
    return [...this.#instances.values()].some(instance => Object.keys(instance.actions ?? {}).length > 0);
  }

  resolve(binding: Pick<KnowledgeActionBinding, 'instanceId' | 'definition' | 'revision'>) {
    const instance = this.#instances.get(binding.instanceId);
    const storedOwner = 'owner' in binding && binding.owner !== undefined;
    if (storedOwner && !binding.definition.startsWith('owned/')) return;
    const [namespace, name, extra] = (storedOwner ? binding.definition.slice(6) : binding.definition).split('/');
    if (
      !instance ||
      namespace !== instance.binding.importer ||
      extra !== undefined ||
      !name ||
      !instance.actions ||
      !Object.hasOwn(instance.actions, name)
    )
      return;
    const action = instance.actions[name];
    if (action?.revision === binding.revision) return action;
  }

  async bind(storage: KnowledgeStorage, schemas: KnowledgeSchemaRuntime, input: BindKnowledgeAction) {
    const { pageId, expectedVersion, instanceId, definition, revision, minimumRole } = input;
    if (
      input.owner !== undefined &&
      (!localName.test(input.owner) ||
        typeof input.owner !== 'string' ||
        input.writeTargetId !== undefined ||
        input.acceptsDelegation ||
        input.delegate)
    )
      throw new TypeError('Expected a named owner on a caller-only binding.');
    if (!this.resolve({ instanceId, definition, revision })) throw new Error('Action implementation unavailable.');
    if (input.action !== undefined && !localName.test(input.action)) throw new TypeError('Invalid action name.');
    const config = input.config ?? {};
    checkSettings(minimumRole, config);
    const page = await storage.getPage({ id: pageId, read: 'all' });
    if (!page || page.deletedAt || page.isScope || page.version !== expectedVersion)
      throw new Error('Expected a current ordinary page.');
    const action = input.action ?? null;
    const bindings = page.actionBindings ?? [];
    const previous = bindings.find(b => b.action === action);
    if (input.replaceBindingId === undefined) {
      if (previous) throw new Error('Action already bound.');
    } else if (!previous || previous.id !== input.replaceBindingId) {
      throw new Error('Expected the current action binding.');
    }
    let execution: KnowledgeActionBinding['execution'];
    if (input.writeTargetId !== undefined) {
      if (!storage.getCapabilities().coordinationV1) throw new Error('Scoped execution requires coordination.');
      const target = await storage.getPage({ id: input.writeTargetId, read: 'all' });
      if (
        !target ||
        target.deletedAt ||
        target.isScope ||
        !target.parentId ||
        !page.parentId ||
        target.id === page.id ||
        target.scopeId !== page.scopeId ||
        !(target.parentId === page.id || page.parentId === target.id || page.parentId === target.parentId)
      )
        throw new Error('Expected an ordinary relative in the same scope.');
      execution = {
        targetId: target.id,
        scopeId: page.scopeId,
        sourceParent: page.parentId,
        targetParent: target.parentId,
      };
    }
    if (input.acceptsDelegation && execution) throw new TypeError('A delegate cannot have an independent write grant.');
    if (input.delegate !== undefined) {
      const recipient = bindings.find(b => b.id === input.delegate?.bindingId);
      if (
        !execution ||
        !recipient?.acceptsDelegation ||
        recipient.id === previous?.id ||
        recipient.pageId !== pageId ||
        recipient.execution ||
        recipient.delegate ||
        !Number.isSafeInteger(input.delegate.expiresAt) ||
        input.delegate.expiresAt <= Date.now()
      )
        throw new TypeError('Expected an eligible delegate and future expiry.');
    }
    const binding = {
      ...(input.acceptsDelegation === true && { acceptsDelegation: true }),
      ...(input.delegate && { delegate: { bindingId: input.delegate.bindingId, expiresAt: input.delegate.expiresAt } }),
      ...(execution && { execution }),
      id: randomUUID(),
      pageId,
      instanceId,
      // Older dispatchers reject three-part names instead of executing pinned code locally.
      definition: input.owner ? `owned/${definition}` : definition,
      ...(input.owner && { owner: input.owner }),
      revision,
      action,
      minimumRole,
      config: structuredClone(config),
    };
    const facts = await pageRecord(storage, schemas, {}, { current: page, host: true });
    return storage.updatePage({
      id: pageId,
      expectedVersion,
      record: {
        ...facts,
        actionBindings: previous ? bindings.map(b => (b === previous ? binding : b)) : [...bindings, binding],
      },
      provenance: { author: 'host' },
    });
  }

  /** The binding a function page needs, resolved against what this Knowledge declares now. */
  reference({ importer, name, config = {}, minimumRole = 'editor' }: KnowledgePageFunctionInput) {
    const instance = this.#instances.get(importer);
    const action = instance?.actions && Object.hasOwn(instance.actions, name) ? instance.actions[name] : undefined;
    if (!instance || !action) throw new Error(`Importer "${importer}" declares no action "${name}".`);
    checkSettings(minimumRole, config);
    return {
      instanceId: importer,
      definition: `${instance.binding.importer}/${name}`,
      revision: action.revision,
      minimumRole,
      config,
    };
  }

  /** Refuses a page that is already something else, so it can't become a function page. */
  async checkPage(storage: KnowledgeStorage, page: KnowledgePage) {
    if (page.actionBindings?.some(b => b.action !== null))
      throw new Error('This page has named actions, so it cannot be a function page.');
    if (await storage.sequences?.getSequence({ pageId: page.id }))
      throw new Error('This page is a sequence, so it cannot be a function page.');
  }

  /** Makes `page` an instance of `reference`; the same page back when it already is. */
  async bindPage(
    storage: KnowledgeStorage,
    schemas: KnowledgeSchemaRuntime,
    page: KnowledgePage,
    reference: ReturnType<KnowledgeActions['reference']>,
  ) {
    await this.checkPage(storage, page);
    const current = page.actionBindings?.[0];
    if (current && !current.owner && isDeepStrictEqual({ ...current, ...reference }, current)) return page;
    return this.bind(storage, schemas, {
      ...reference,
      pageId: page.id,
      expectedVersion: page.version,
      ...(current && { replaceBindingId: current.id }),
    });
  }

  async discovery(run: KnowledgeRun, page: KnowledgePage) {
    if (!page.actionBindings?.length) return {};
    const role = await run.runtime.pageRoleOn(run.principals, await run.scopeOf(page), page);
    const actions = page.actionBindings.flatMap(binding => {
      if (binding.pageId !== page.id || !knowledgeRoleAtLeast(role, binding.minimumRole)) return [];
      const action = this.resolve(binding);
      if (!action) return [];
      return [
        {
          ref: page.id,
          bindingId: binding.id,
          action: binding.action,
          definition: binding.owner ? binding.definition.slice(6) : binding.definition,
          revision: binding.revision,
          ...describe(action),
        },
      ];
    });
    return actions.length ? { actions } : {};
  }
}
