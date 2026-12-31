import {
  EMPTY_MODEL_PACK_SET,
  FACTORY_MODEL_SELECTION_SETTING,
  followedModelRoute,
  modelSelectionRequestSchema,
  parseStoredModelSelection,
  resolveModelSelection,
} from '@internal/factory-contract';
import type {
  ModelPackSet,
  ModelSelectionRequest,
  PhaseModel,
  ResolvedModelSelection,
  StoredModelSelection,
} from '@internal/factory-contract';
import { MODEL_FALLBACK_STATE_KEY } from '@mastra/code-sdk/model-fallback';
import type { ThinkingLevelSetting } from '@mastra/code-sdk/thinking';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { z } from 'zod';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, OperationError } from '../api/operation.js';
import type { FactoryOperation, OperationCaller, OperationContext, OperationInput } from '../api/operation.js';
import { resolveRoutedModelDefaults } from '../session/routed-model-defaults.js';
import type { RoutedModelDefaults } from '../session/routed-model-defaults.js';
import { listOwnFactorySessionThreads } from '../session/session-threads.js';
import type { ModelDefaultRecord, ModelDefaultsStorage } from '../storage/domains/model-defaults/base.js';
import type {
  ConfigRoutesDeps,
  ModelCatalog,
  PersonalModelDefaultsResponse,
  SessionModelContextResolver,
} from './config.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { tenantOrgId } from './provider-credentials.js';
import type { RouteAuth } from './route.js';

interface ModelDefaultsContext {
  storage: ModelDefaultsStorage;
  orgId: string;
  userId: string;
}

const sessionAddressFieldsSchema = z.object({
  resourceId: z.string().min(1),
  threadId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
});

function withSessionId<T extends { resourceId: string; sessionId?: string }>(address: T) {
  return { ...address, sessionId: address.sessionId ?? address.resourceId };
}

export const sessionAddressSchema = sessionAddressFieldsSchema.transform(withSessionId);

const sessionModelBodySchema = sessionAddressFieldsSchema
  .extend({ selection: modelSelectionRequestSchema })
  .transform(withSessionId);

export type SessionAddress = z.output<typeof sessionAddressSchema>;

const modelDefaultsUnavailable = () =>
  new OperationError(503, {
    error: 'model_defaults_unavailable',
    message: 'Default model storage is unavailable — the app database is not configured or failed to start.',
  });

/** Whose model defaults a request reads and writes: the signed-in caller's, or the one local user's without sign-in. */
async function resolveModelDefaultsContext(
  ctx: OperationContext,
  modelDefaults: ModelDefaultsStorage | undefined,
): Promise<ModelDefaultsContext> {
  const { tenant } = ctx;
  if (!tenant && ctx.authEnabled) throw new OperationError(401, { error: 'unauthorized' });
  if (!modelDefaults) throw modelDefaultsUnavailable();
  try {
    await modelDefaults.ensureReady();
  } catch {
    throw modelDefaultsUnavailable();
  }
  return tenant
    ? { storage: modelDefaults, orgId: tenantOrgId(tenant), userId: tenant.userId }
    : { storage: modelDefaults, orgId: 'local', userId: 'local' };
}

export interface SessionModelTarget {
  stored: StoredModelSelection;
  modelId: string;
  thinkingLevel?: ThinkingLevelSetting;
  modelSelection: ResolvedModelSelection;
}

/** The packs a session routes on, and the pack or model its board phase names. */
type SessionModelPacks = Pick<RoutedModelDefaults, 'modelPackSet' | 'phaseModel'>;

function sessionModelTarget(
  { modelPackSet: set, phaseModel }: SessionModelPacks,
  selection: ModelSelectionRequest,
): SessionModelTarget | undefined {
  if (selection.kind === 'model') {
    return {
      stored: { kind: 'model' },
      modelId: selection.modelId,
      ...(selection.thinkingLevel ? { thinkingLevel: selection.thinkingLevel } : {}),
      modelSelection: { kind: 'model' },
    };
  }
  const route = selection.kind === 'default' ? followedModelRoute(set, phaseModel) : undefined;
  // Back to default in a phase on a single model: the session follows that model, still stamped default.
  if (route?.kind === 'model') {
    return {
      stored: selection,
      modelId: route.model.modelId,
      thinkingLevel: route.model.thinkingLevel,
      modelSelection: { kind: 'model', ...route.model },
    };
  }
  const pack =
    selection.kind === 'default' ? route?.pack : set.modelPacks.find(candidate => candidate.id === selection.packId);
  const head = pack?.models[0];
  if (!pack || !head) return undefined;
  return {
    stored: selection,
    modelId: head.modelId,
    thinkingLevel: head.thinkingLevel,
    modelSelection: { kind: 'pack', packId: pack.id },
  };
}

export async function resolveSessionModelPacks(
  options: ConfigRoutesDeps,
  tenant: OperationCaller['tenant'],
  address: SessionAddress,
): Promise<SessionModelPacks> {
  const { factoryProjects, sourceControlSessions, workItems, modelDefaults } = options;
  if (!factoryProjects || !sourceControlSessions || !workItems || !modelDefaults) {
    return { modelPackSet: EMPTY_MODEL_PACK_SET };
  }
  const requestContext = new RequestContext();
  if (tenant) requestContext.set('user', { id: tenant.userId, organizationId: tenantOrgId(tenant) });
  requestContext.set('controller', address);
  return resolveRoutedModelDefaults(requestContext, {
    projects: factoryProjects,
    sourceControl: sourceControlSessions,
    workItems,
    modelDefaults,
    boards: options.boards,
  });
}

/**
 * The session's thread as stored, for a session that isn't live on this server. The request names the
 * resource and thread, and access is only checked for the session, so the thread must be one of its own.
 */
async function storedSessionThread(
  { controller, sourceControlSessions, workItems }: SessionThreadDeps,
  { sessionId, resourceId, threadId }: SessionAddress,
) {
  const { queryThreads, queryThreadById } = controller;
  const row = await sourceControlSessions?.getBySessionId(sessionId);
  if (!row || !queryThreads || !queryThreadById) return undefined;
  const threads = await listOwnFactorySessionThreads(
    {
      queryThreads: args => queryThreads.call(controller, args),
      queryThreadById: args => queryThreadById.call(controller, args),
    },
    row,
    workItems,
  );
  return threads.find(thread => thread.id === threadId && thread.resourceId === resourceId);
}

type SessionThreadDeps = Pick<ConfigRoutesDeps, 'controller' | 'sourceControlSessions' | 'workItems'>;

export async function readSessionModelSelection(
  deps: SessionThreadDeps,
  address: SessionAddress,
  { modelPackSet, phaseModel }: SessionModelPacks,
): Promise<ResolvedModelSelection> {
  const session = await deps.controller.getSession?.(address.sessionId);
  const thread = session
    ? await session.thread?.getById?.({ threadId: address.threadId })
    : await storedSessionThread(deps, address);
  const stored = parseStoredModelSelection(thread?.metadata?.[FACTORY_MODEL_SELECTION_SETTING]);
  const storedModelId = thread?.metadata?.currentModelId;
  const modelId = session ? session.model.get() : typeof storedModelId === 'string' ? storedModelId : undefined;
  const route = resolveModelSelection(modelPackSet, stored, modelId || undefined, phaseModel);
  if (route?.kind === 'pack') return { kind: 'pack', packId: route.pack.id };
  // The phase's single model: the session follows it, so the picker shows it rather than the session's own model.
  if (route?.kind === 'model') return { kind: 'model', ...route.model };
  return { kind: 'model' };
}

function personalModelDefaults(record: ModelDefaultRecord | null): PersonalModelDefaultsResponse {
  if (!record) return { modelId: null, thinkingLevel: null, ...EMPTY_MODEL_PACK_SET };
  return {
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    modelPacks: record.modelPacks,
    defaultModelPackId: record.defaultModelPackId,
  };
}

async function readJsonBody(c: Context): Promise<{ body: unknown } | { response: Response }> {
  try {
    return { body: await c.req.json() };
  } catch {
    return { response: c.json({ error: 'Invalid JSON body' }, 400) };
  }
}

/**
 * The caller's personal model defaults and model packs: `GET`/`PUT /web/config/default-model`
 * and `PUT /web/config/model-packs`. Needs only auth and the model-defaults domain, so a
 * host without Factory's model catalog can serve them.
 */
export function modelDefaultsRoutes({
  auth,
  modelDefaults,
}: {
  auth: RouteAuth;
  modelDefaults?: ModelDefaultsStorage;
}): ApiRoute[] {
  return modelDefaultsOperations(modelDefaults).map(operation => operationRoute(operation, { auth }));
}

function modelDefaultsOperations(modelDefaults: ModelDefaultsStorage | undefined): FactoryOperation[] {
  const failed = (error: unknown) => json({ error: error instanceof Error ? error.message : String(error) }, 500);
  const body = async (input: OperationInput) => {
    try {
      return await input.json();
    } catch {
      throw new OperationError(400, { error: 'Invalid JSON body' });
    }
  };

  return [
    defineOperation('defaultModelGet', {
      access: 'read',
      effect: 'read',
      handle: async (_input, ctx) => {
        const context = await resolveModelDefaultsContext(ctx, modelDefaults);
        try {
          const record = await context.storage.get({ orgId: context.orgId, userId: context.userId });
          return json(personalModelDefaults(record));
        } catch (error) {
          return failed(error);
        }
      },
    }),

    defineOperation('defaultModelUpdate', {
      access: 'write',
      effect: 'destructive',
      handle: async (input, ctx) => {
        const context = await resolveModelDefaultsContext(ctx, modelDefaults);
        const parsed = FACTORY_ROUTE_CONTRACTS.defaultModelUpdate.bodySchema.safeParse(await body(input));
        if (!parsed.success) return json({ error: 'Invalid modelId' }, 400);
        const { modelId } = parsed.data;
        try {
          await context.storage.set({ orgId: context.orgId, userId: context.userId, modelId });
          return json({ ok: true, modelId });
        } catch (error) {
          return failed(error);
        }
      },
    }),

    defineOperation('modelPacksUpdate', {
      access: 'write',
      effect: 'destructive',
      handle: async (input, ctx) => {
        const context = await resolveModelDefaultsContext(ctx, modelDefaults);
        const parsed = FACTORY_ROUTE_CONTRACTS.modelPacksUpdate.bodySchema.safeParse(await body(input));
        if (!parsed.success) {
          return json({ error: 'invalid_model_packs', message: parsed.error.issues[0]?.message }, 400);
        }
        try {
          const record = await context.storage.setModelPacks({
            orgId: context.orgId,
            userId: context.userId,
            ...parsed.data,
          });
          return json(personalModelDefaults(record));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  ];
}

/**
 * Persists a session's model selection and, when the host runs the session live, switches it.
 * Returns a response to refuse the write; resolves to nothing once the selection is saved.
 */
export type SessionModelWriter = (args: {
  c: Context;
  address: SessionAddress;
  target: SessionModelTarget;
}) => Promise<{ response: Response } | void>;

/**
 * `PUT /web/config/session-model`: resolves the selection against the pack set the session runs on,
 * then hands it to `write`. A host without live sessions stores the selection on the thread and
 * applies it on the next run.
 */
export function sessionModelRoute({
  resolveContext,
  packSet,
  write,
}: {
  resolveContext: SessionModelContextResolver;
  /** The packs the session routes on, with the pack or model its board phase names, if any. */
  packSet: (args: { c: Context; address: SessionAddress }) => Promise<ModelPackSet & { phaseModel?: PhaseModel }>;
  write: SessionModelWriter;
}): ApiRoute {
  return registerApiRoute('/web/config/session-model', {
    method: 'PUT',
    requiresAuth: false,
    handler: async c => {
      const json = await readJsonBody(c);
      if ('response' in json) return json.response;
      const parsed = sessionModelBodySchema.safeParse(json.body);
      if (!parsed.success) {
        return c.json({ error: 'invalid_session_model', message: parsed.error.issues[0]?.message }, 400);
      }
      const { selection, ...address } = parsed.data;
      const context = await resolveContext(c, address);
      if (context && 'response' in context) return context.response;
      const { phaseModel, ...modelPackSet } = await packSet({ c, address });
      const target = sessionModelTarget({ modelPackSet, phaseModel }, selection);
      if (!target) {
        return c.json(
          {
            error: 'model_pack_not_found',
            message: 'That model pack no longer exists. Reopen the model menu to see the current packs.',
          },
          404,
        );
      }
      try {
        const refused = await write({ c, address, target });
        if (refused) return refused.response;
        return c.json({ modelSelection: target.modelSelection });
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
      }
    },
  });
}

function controllerSessionModelWriter(deps: SessionThreadDeps): SessionModelWriter {
  const { controller } = deps;
  return async ({ c, address, target }) => {
    const session = await controller.getSession?.(address.sessionId);
    // Another server may run this session, or none: save the pick on the thread for its next run.
    if (!session && controller.setThreadModel && (await storedSessionThread(deps, address))) {
      await controller.setThreadModel({
        resourceId: address.resourceId,
        threadId: address.threadId,
        modelId: target.modelId,
        ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
        metadata: { [FACTORY_MODEL_SELECTION_SETTING]: target.stored, [MODEL_FALLBACK_STATE_KEY]: undefined },
      });
      return;
    }
    const thread = session?.thread;
    if (!session?.model.switch || !thread?.setSettingsOn) {
      return {
        response: c.json(
          { error: 'session_not_running', message: 'This session is not running yet. Try again once it has started.' },
          409,
        ),
      };
    }
    const { threadId } = address;
    if (thread.getId() !== threadId) {
      return {
        response: c.json(
          {
            error: 'session_thread_mismatch',
            message: 'This session moved to another thread. Reload it and pick the model again.',
          },
          409,
        ),
      };
    }
    const metadata = (await thread.getById?.({ threadId }))?.metadata;
    // A pick is a fresh start: the route runs from its first model, whatever fell back before.
    // One write, so the pick and the reset land together or not at all, and a rejected write fails the pick.
    await thread.setSettingsOn({
      threadId,
      settings: { [FACTORY_MODEL_SELECTION_SETTING]: target.stored, [MODEL_FALLBACK_STATE_KEY]: undefined },
    });
    try {
      await (target.thinkingLevel
        ? session.model.switch(target.modelId, { thinkingLevel: target.thinkingLevel })
        : session.model.switch(target.modelId));
    } catch (error) {
      await thread.setSettingsOn({
        threadId,
        settings: {
          [FACTORY_MODEL_SELECTION_SETTING]: metadata?.[FACTORY_MODEL_SELECTION_SETTING],
          [MODEL_FALLBACK_STATE_KEY]: metadata?.[MODEL_FALLBACK_STATE_KEY],
        },
      });
      throw error;
    }
  };
}

export function modelPackRoutes(
  options: ConfigRoutesDeps,
  resolveSessionModelContext: SessionModelContextResolver,
): ApiRoute[] {
  return [
    ...modelDefaultsRoutes({ auth: options.auth, modelDefaults: options.modelDefaults }),
    sessionModelRoute({
      resolveContext: resolveSessionModelContext,
      packSet: async ({ c, address }) => {
        const { modelPackSet, phaseModel } = await resolveSessionModelPacks(options, options.auth.tenant(c), address);
        return phaseModel ? { ...modelPackSet, phaseModel } : modelPackSet;
      },
      write: controllerSessionModelWriter(options),
    }),
  ];
}
