import {
  defaultModelPack,
  EMPTY_MODEL_PACK_SET,
  FACTORY_MODEL_SELECTION_SETTING,
  modelIdSchema,
  modelSelectionRequestSchema,
  parseStoredModelSelection,
  resolveModelSelection,
} from '@internal/factory-contract';
import type {
  ModelPackSet,
  ModelSelectionRequest,
  ResolvedModelSelection,
  StoredModelSelection,
} from '@internal/factory-contract';
import type { ThinkingLevelSetting } from '@mastra/code-sdk/thinking';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { z } from 'zod';

import { resolveRoutedModelDefaults } from '../session/routed-model-defaults.js';
import type { ModelDefaultRecord, ModelDefaultsStorage } from '../storage/domains/model-defaults/base.js';
import type {
  ConfigRoutesDeps,
  ModelCatalog,
  PersonalModelDefaultsResponse,
  SessionModelContextResolver,
} from './config.js';
import { modelPackSetSchema } from './contracts.js';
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

async function resolveModelDefaultsContext({
  c,
  auth,
  modelDefaults,
}: {
  c: Context;
  auth: RouteAuth;
  modelDefaults?: ModelDefaultsStorage;
}): Promise<ModelDefaultsContext | { response: Response }> {
  await auth.ensureUser(c);
  const tenant = auth.tenant(c);
  if (!tenant && auth.enabled()) return { response: c.json({ error: 'unauthorized' }, 401) };
  if (modelDefaults) {
    try {
      await modelDefaults.ensureReady();
      return tenant
        ? { storage: modelDefaults, orgId: tenantOrgId(tenant), userId: tenant.userId }
        : { storage: modelDefaults, orgId: 'local', userId: 'local' };
    } catch {
      return { response: modelDefaultsUnavailable(c) };
    }
  }
  return { response: modelDefaultsUnavailable(c) };
}

function modelDefaultsUnavailable(c: Context): Response {
  return c.json(
    {
      error: 'model_defaults_unavailable',
      message: 'Default model storage is unavailable — the app database is not configured or failed to start.',
    },
    503,
  );
}

export interface SessionModelTarget {
  stored: StoredModelSelection;
  modelId: string;
  thinkingLevel?: ThinkingLevelSetting;
  modelSelection: ResolvedModelSelection;
}

function sessionModelTarget(set: ModelPackSet, selection: ModelSelectionRequest): SessionModelTarget | undefined {
  if (selection.kind === 'model') {
    return {
      stored: { kind: 'model' },
      modelId: selection.modelId,
      ...(selection.thinkingLevel ? { thinkingLevel: selection.thinkingLevel } : {}),
      modelSelection: { kind: 'model' },
    };
  }
  const pack =
    selection.kind === 'default'
      ? defaultModelPack(set)
      : set.modelPacks.find(candidate => candidate.id === selection.packId);
  const head = pack?.models[0];
  if (!pack || !head) return undefined;
  return {
    stored: selection,
    modelId: head.modelId,
    thinkingLevel: head.thinkingLevel,
    modelSelection: { kind: 'pack', packId: pack.id },
  };
}

export async function resolveSessionModelPackSet(
  options: ConfigRoutesDeps,
  c: Context,
  address: SessionAddress,
): Promise<ModelPackSet> {
  const { factoryProjects, sourceControlSessions, workItems, modelDefaults } = options;
  if (!factoryProjects || !sourceControlSessions || !workItems || !modelDefaults) return EMPTY_MODEL_PACK_SET;
  const requestContext = new RequestContext();
  const tenant = options.auth.tenant(c);
  if (tenant) requestContext.set('user', { id: tenant.userId, organizationId: tenantOrgId(tenant) });
  requestContext.set('controller', address);
  const routed = await resolveRoutedModelDefaults(requestContext, {
    projects: factoryProjects,
    sourceControl: sourceControlSessions,
    workItems,
    modelDefaults,
  });
  return routed.modelPackSet;
}

export async function readSessionModelSelection(
  controller: ModelCatalog,
  { sessionId, threadId }: SessionAddress,
  set: ModelPackSet,
): Promise<ResolvedModelSelection> {
  const session = await controller.getSession?.(sessionId);
  const thread = await session?.thread?.getById?.({ threadId });
  const stored = parseStoredModelSelection(thread?.metadata?.[FACTORY_MODEL_SELECTION_SETTING]);
  const pack = resolveModelSelection(set, stored, session?.model.get() || undefined);
  return pack ? { kind: 'pack', packId: pack.id } : { kind: 'model' };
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
  const defaultsContext = (c: Context) => resolveModelDefaultsContext({ c, auth, modelDefaults });

  return [
    registerApiRoute('/web/config/default-model', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const context = await defaultsContext(c);
        if ('response' in context) return context.response;
        try {
          const record = await context.storage.get({ orgId: context.orgId, userId: context.userId });
          return c.json(personalModelDefaults(record));
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      },
    }),

    registerApiRoute('/web/config/default-model', {
      method: 'PUT',
      requiresAuth: false,
      handler: async c => {
        const context = await defaultsContext(c);
        if ('response' in context) return context.response;
        const json = await readJsonBody(c);
        if ('response' in json) return json.response;
        const parsed = z.object({ modelId: modelIdSchema }).safeParse(json.body);
        if (!parsed.success) return c.json({ error: 'Invalid modelId' }, 400);
        const { modelId } = parsed.data;
        try {
          await context.storage.set({ orgId: context.orgId, userId: context.userId, modelId });
          return c.json({ ok: true, modelId });
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      },
    }),

    registerApiRoute('/web/config/model-packs', {
      method: 'PUT',
      requiresAuth: false,
      handler: async c => {
        const context = await defaultsContext(c);
        if ('response' in context) return context.response;
        const json = await readJsonBody(c);
        if ('response' in json) return json.response;
        const parsed = modelPackSetSchema.safeParse(json.body);
        if (!parsed.success) {
          return c.json({ error: 'invalid_model_packs', message: parsed.error.issues[0]?.message }, 400);
        }
        try {
          const record = await context.storage.setModelPacks({
            orgId: context.orgId,
            userId: context.userId,
            ...parsed.data,
          });
          return c.json(personalModelDefaults(record));
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      },
    }),
  ];
}

/**
 * Persists a session's model selection and, when the host runs the session live, switches it.
 * Returns a response to refuse the write; resolves to nothing once the selection is saved.
 * The route's access check covers the session, not `address.threadId`: a writer must refuse a
 * thread that does not belong to `address.sessionId` before writing to it.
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
  packSet: (args: { c: Context; address: SessionAddress }) => Promise<ModelPackSet>;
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
      const target = sessionModelTarget(await packSet({ c, address }), selection);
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

function liveSessionModelWriter(controller: ModelCatalog): SessionModelWriter {
  return async ({ c, address, target }) => {
    const session = await controller.getSession?.(address.sessionId);
    const thread = session?.thread;
    if (!session?.model.switch || !thread?.setSettingOn) {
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
    const previous = (await thread.getById?.({ threadId }))?.metadata?.[FACTORY_MODEL_SELECTION_SETTING];
    await thread.setSettingOn({ threadId, key: FACTORY_MODEL_SELECTION_SETTING, value: target.stored });
    try {
      await (target.thinkingLevel
        ? session.model.switch(target.modelId, { thinkingLevel: target.thinkingLevel })
        : session.model.switch(target.modelId));
    } catch (error) {
      await thread.setSettingOn({ threadId, key: FACTORY_MODEL_SELECTION_SETTING, value: previous });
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
      packSet: ({ c, address }) => resolveSessionModelPackSet(options, c, address),
      write: liveSessionModelWriter(options.controller),
    }),
  ];
}
