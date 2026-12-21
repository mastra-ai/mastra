import { SimpleAuth, type MiddlewareHandler } from '@mastra/core/server';
import { z } from 'zod';
import { exampleProfiles } from '../../configs/profiles.ts';
import { agentMessageSchema } from '../core/agent-router.ts';
import { isMastraPlatform } from '../core/storage.ts';
import { apiRoutes } from './api-routes.ts';
import type { StudioChatPolicies, StudioChatPolicy } from './studio-chat.ts';
import {
  studioWorkflowStreamSchema,
  type StudioWorkflowPolicies,
  type StudioWorkflowPolicy,
} from './studio-workflow.ts';

type DemoUser = { id: string; name: string; userId: string; organizationId: string };
interface ServerOptions {
  env?: NodeJS.ProcessEnv;
  registeredAgents: Readonly<Record<string, { readonly id: string }>>;
  studioChats?: StudioChatPolicies;
  registeredWorkflows?: Readonly<Record<string, { readonly id: string }>>;
  studioWorkflows?: StudioWorkflowPolicies;
}

const studioMetadataPaths = [
  '/api/agents',
  '/api/editor/builder/settings',
  '/api/memory/status',
  '/api/workflows',
  '/api/workflows/run-counts',
  '/api/system/packages',
  '/api/system/api-schema',
];
const deploymentIndicators = [
  'MASTRA_CLOUD_API_ENDPOINT',
  'MASTRA_PLATFORM_PROJECT_ID',
  'VERCEL',
  'NETLIFY',
  'AWS_EXECUTION_ENV',
  'AWS_LAMBDA_FUNCTION_NAME',
  'K_SERVICE',
  'RENDER',
  'FLY_APP_NAME',
  'RAILWAY_ENVIRONMENT_ID',
  'WEBSITE_INSTANCE_ID',
  'CF_PAGES',
];

export function permitsLocalStudio(env: NodeJS.ProcessEnv, bindHost: string) {
  return (
    env.MASTRA_DEV === 'true' &&
    ['127.0.0.1', '::1'].includes(bindHost) &&
    !isMastraPlatform(env) &&
    !deploymentIndicators.some(key => Boolean(env[key]))
  );
}

const studioAgentStreamSchema = z.object({
  messages: z.tuple([
    z.object({
      role: z.literal('user'),
      content: z.union([z.string(), z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1)]),
    }),
  ]),
  requestContext: z.unknown().optional(),
});
const studioProfileSchema = z.strictObject({ exampleProfile: z.string() });

/**
 * Configures bearer authentication, registered API routes and local Studio access for the demo
 * profiles.
 */
export function createServer({
  env = process.env,
  registeredAgents,
  studioChats = {},
  registeredWorkflows = {},
  studioWorkflows = {},
}: ServerOptions) {
  // The same host config is consumed by both the dev and built native server.
  const configuredHost = env.MASTRA_HOST || env.HOST;
  const host =
    env.MASTRA_DEV === 'true'
      ? configuredHost === 'localhost'
        ? '127.0.0.1'
        : configuredHost || '127.0.0.1'
      : configuredHost;
  const localStudio = permitsLocalStudio(env, host ?? '0.0.0.0');
  const agentIds = new Set(Object.values(registeredAgents).map(agent => agent.id));
  const routes = apiRoutes.filter(route => !('requiredAgent' in route) || agentIds.has(route.requiredAgent));
  const chatsByPath = new Map<string, StudioChatPolicy>(
    Object.entries(studioChats)
      .filter(([id]) => agentIds.has(id))
      .map(([id, policy]) => [`/api/agents/${id}/stream`, policy] as const),
  );
  const studioReadPaths = new Set([...studioMetadataPaths, ...[...agentIds].map(id => `/api/agents/${id}`)]);
  const workflowRunLists = new Set<string>();
  const workflowExecutions = new Map<
    string,
    {
      key: string;
      isCreateRun: boolean;
      schema: ReturnType<typeof studioWorkflowStreamSchema>;
      prepare: StudioWorkflowPolicy['prepare'];
    }
  >();
  const registeredWorkflowIds = new Set(Object.values(registeredWorkflows).map(workflow => workflow.id));
  for (const [key, policy] of Object.entries(studioWorkflows)) {
    if (!Object.hasOwn(registeredWorkflows, key)) throw new Error(`Register the Studio workflow "${key}" in Mastra.`);
    // Native routes resolve workflow IDs before registration keys.
    if (registeredWorkflowIds.has(key) && registeredWorkflows[key].id !== key) {
      throw new Error(`Studio workflow key "${key}" matches another workflow's ID.`);
    }
    const path = `/api/workflows/${encodeURIComponent(key)}`;
    const runList = path + '/runs';
    studioReadPaths.add(path);
    studioReadPaths.add(runList);
    workflowRunLists.add(runList);
    const execution = { key, schema: studioWorkflowStreamSchema(policy), prepare: policy.prepare };
    workflowExecutions.set(path + '/create-run', { ...execution, isCreateRun: true });
    workflowExecutions.set(path + '/stream', { ...execution, isCreateRun: false });
  }
  const tokens: Record<string, DemoUser> = Object.create(null);
  const profiles = new Map<string, DemoUser>();
  for (const [id, { tokenEnv, ...profile }] of Object.entries(exampleProfiles)) {
    const token = env[tokenEnv]?.trim();
    if (!token) throw new Error(`Configure ${tokenEnv}. Run npm run setup to generate local demo tokens.`);
    if (/\s/.test(token)) throw new Error(`${tokenEnv} must not contain whitespace.`);
    if (Object.hasOwn(tokens, token)) throw new Error('Demo authentication tokens must be unique.');
    const user = Object.freeze({ id, ...profile });
    tokens[token] = user;
    profiles.set(id, user);
  }
  Object.freeze(tokens);

  const auth = new SimpleAuth<DemoUser>({
    tokens,
    mapUserToResourceId: user => user.id,
    authorizeUser: (_user, request) => {
      const raw = request instanceof Request ? request : request.raw;
      if (!raw) return false;
      const { pathname } = new URL(raw.url);
      if (routes.some(route => route.method === raw.method && route.path === pathname)) return true;
      if (!localStudio) return false;
      if (raw.method === 'POST') return chatsByPath.has(pathname) || workflowExecutions.has(pathname);
      return (
        raw.method === 'GET' &&
        (studioReadPaths.has(pathname) ||
          (!pathname.endsWith('/') && workflowRunLists.has(pathname.slice(0, pathname.lastIndexOf('/')))))
      );
    },
  });

  const middleware: MiddlewareHandler = async (c, next) => {
    // This development helper is registered outside native route authentication.
    if (c.req.path === '/__restart-active-workflow-runs') return c.json({ error: 'Execution is not allowed.' }, 403);
    if (c.req.method !== 'POST') return next();
    const { pathname, search, searchParams } = new URL(c.req.url);
    const chatPolicy = chatsByPath.get(pathname);
    const workflowExecution = workflowExecutions.get(pathname);
    if (!chatPolicy && !workflowExecution) return next();
    if (!localStudio) return c.json({ error: 'Studio execution requires a local development launch.' }, 403);

    // User middleware precedes native per-route auth. Verify credentials before reading any run.
    const user = await auth.getCurrentUser(c.req.raw);
    if (!user) return c.json({ error: 'Authentication is required.' }, 401);

    let body: unknown;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      return c.json({ error: 'A JSON request body is required.' }, 400);
    }

    if (chatPolicy) {
      const parsed = studioAgentStreamSchema.safeParse(body);
      if (!parsed.success || search) {
        return c.json({ error: 'Send one text message in the request body.' }, 400);
      }
      const content = parsed.data.messages[0].content;
      const message = agentMessageSchema.safeParse(
        typeof content === 'string' ? content : content.map(part => part.text).join('\n'),
      );
      if (!message.success) return c.json({ error: 'Send one text message in the request body.' }, 400);
      const preset = studioProfileSchema.safeParse(parsed.data.requestContext);
      const denial = await chatPolicy({
        mastra: c.get('mastra'),
        message: message.data,
        user,
        exampleProfile: preset.success ? profiles.get(preset.data.exampleProfile) : undefined,
        requestContext: c.get('requestContext'),
        signal: c.req.raw.signal,
      });
      if (denial) return c.json({ error: denial.error }, denial.status);
      // Pass only server-owned execution options to the native agent route.
      const headers = new Headers(c.req.raw.headers);
      headers.delete('content-length');
      c.req.raw = new Request(c.req.raw, {
        headers,
        body: JSON.stringify({ messages: message.data, maxSteps: 1 }),
      });
      return next();
    }

    if (!workflowExecution) return next();
    const { key, isCreateRun, schema, prepare } = workflowExecution;
    if (isCreateRun && typeof body === 'object' && body && 'runId' in body) {
      return c.json({ error: 'Send an existing run ID in the query.' }, 400);
    }
    const runIds = searchParams.getAll('runId');
    // Native creation mints the ID and binds the run to the authenticated principal.
    if (isCreateRun && runIds.length === 0) return next();

    const runId = runIds[0];
    if (runIds.length !== 1 || !runId) return c.json({ error: 'Provide one newly created workflow run ID.' }, 400);
    const workflow = c.get('mastra').getWorkflow(key);
    const run = await workflow.getWorkflowRunById(runId, { withNestedWorkflows: false });
    if (!run || run.resourceId !== user.id) return c.json({ error: 'Workflow run not found.' }, 404);
    if (run.status !== 'pending') return c.json({ error: 'Only a fresh pending workflow run can be streamed.' }, 409);
    // The Studio client obtains a handle again between creating and streaming a run.
    if (isCreateRun) return c.json({ runId });

    const parsed = await schema.safeParseAsync(body);
    if (!parsed.success) return c.json({ error: 'Invalid workflow inputs or execution options.' }, 400);
    const { requestContext, resourceId: _resourceId, ...streamOptions } = parsed.data;
    const profileId = requestContext?.exampleProfile;
    // Native ownership uses the signed-in principal, independently of the selected example subject.
    // Native atomic start handles concurrent starts after this preflight check.
    const denial = await prepare?.({
      user,
      exampleProfile: profileId === undefined ? undefined : profiles.get(profileId),
      requestContext: c.get('requestContext'),
      signal: c.req.raw.signal,
    });
    if (denial) return c.json({ error: denial.error }, denial.status);
    const headers = new Headers(c.req.raw.headers);
    headers.delete('content-length');
    c.req.raw = new Request(c.req.raw, { headers, body: JSON.stringify(streamOptions) });
    return next();
  };

  return {
    server: {
      host,
      auth,
      mcp: { enabled: false as const },
      middleware,
      apiRoutes: routes,
    },
    studio: { auth },
  };
}
