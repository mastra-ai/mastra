import { SimpleAuth, type MiddlewareHandler } from '@mastra/core/server';
import { z } from 'zod';
import { exampleProfiles } from '../../configs/profiles.ts';
import { agentMessageSchema } from '../core/agent-router.ts';
import { apiRoutes } from './api-routes.ts';
import type { StudioChatPolicies, StudioChatPolicy } from './studio-chat.ts';
import { isMastraPlatform } from '../core/storage.ts';
import { createSupportWorkflowContext, supportInputSchema } from '../workflows/support-workflow.ts';

type DemoUser = { id: string; name: string; userId: string; organizationId: string };
interface ServerOptions {
  env?: NodeJS.ProcessEnv;
  registeredAgents: Readonly<Record<string, { readonly id: string }>>;
  studioChats?: StudioChatPolicies;
}

const workflowPath = '/api/workflows/supportWorkflow';
const createRunPath = workflowPath + '/create-run';
const streamPath = workflowPath + '/stream';
const studioReadPaths = new Set([
  '/api/agents',
  '/api/editor/builder/settings',
  '/api/memory/status',
  '/api/workflows',
  '/api/workflows/run-counts',
  '/api/system/packages',
  '/api/system/api-schema',
  workflowPath,
  workflowPath + '/runs',
]);
const studioRunPath = new RegExp(`^${workflowPath}/runs/[^/]+$`);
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

const studioStreamSchema = z.strictObject({
  inputData: supportInputSchema,
  initialState: z.strictObject({}).optional(),
  requestContext: z.strictObject({ exampleProfile: z.string() }),
  resourceId: z.string().optional(),
  // Studio can hide more detail. Correlation IDs and release tags are assigned by the server.
  tracingOptions: z.strictObject({ hideInput: z.boolean().optional(), hideOutput: z.boolean().optional() }).optional(),
  perStep: z.boolean().optional(),
  // Studio previews suspensions without exposing a resume endpoint.
  closeOnSuspend: z
    .boolean()
    .optional()
    .transform(() => true),
});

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
export function createServer({ env = process.env, registeredAgents, studioChats = {} }: ServerOptions) {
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
  const agentPaths = new Set([...agentIds].map(id => `/api/agents/${id}`));
  const routes = apiRoutes.filter(route => !('requiredAgent' in route) || agentIds.has(route.requiredAgent));
  const chatsByPath = new Map<string, StudioChatPolicy>(
    Object.entries(studioChats)
      .filter(([id]) => agentIds.has(id))
      .map(([id, policy]) => [`/api/agents/${id}/stream`, policy] as const),
  );
  const studioExecutionPaths = new Set([createRunPath, streamPath, ...chatsByPath.keys()]);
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
      if (raw.method === 'POST') return studioExecutionPaths.has(pathname);
      return (
        raw.method === 'GET' &&
        (studioReadPaths.has(pathname) || agentPaths.has(pathname) || studioRunPath.test(pathname))
      );
    },
  });

  const middleware: MiddlewareHandler = async (c, next) => {
    // This development helper is registered outside native route authentication.
    if (c.req.path === '/__restart-active-workflow-runs') return c.json({ error: 'Execution is not allowed.' }, 403);
    if (c.req.method !== 'POST' || !studioExecutionPaths.has(c.req.path)) return next();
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

    const chatPolicy = chatsByPath.get(c.req.path);
    if (chatPolicy) {
      const parsed = studioAgentStreamSchema.safeParse(body);
      if (!parsed.success || new URL(c.req.url).search) {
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

    const isCreateRun = c.req.path === createRunPath;
    if (isCreateRun && typeof body === 'object' && body && 'runId' in body) {
      return c.json({ error: 'Send an existing run ID in the query.' }, 400);
    }
    const runIds = new URL(c.req.url).searchParams.getAll('runId');
    // Native creation mints the ID and binds the run to the authenticated principal.
    if (isCreateRun && runIds.length === 0) return next();

    const runId = runIds[0];
    if (runIds.length !== 1 || !runId) return c.json({ error: 'Provide one newly created workflow run ID.' }, 400);
    const workflow = c.get('mastra').getWorkflow('supportWorkflow');
    const run = await workflow.getWorkflowRunById(runId, { withNestedWorkflows: false });
    if (!run || run.resourceId !== user.id) return c.json({ error: 'Workflow run not found.' }, 404);
    if (run.status !== 'pending') return c.json({ error: 'Only a fresh pending workflow run can be streamed.' }, 409);
    // The Studio client obtains a handle again between creating and streaming a run.
    if (isCreateRun) return c.json({ runId });

    const parsed = studioStreamSchema.safeParse(body);
    const subject = parsed.success ? profiles.get(parsed.data.requestContext.exampleProfile) : undefined;
    if (!parsed.success || !subject)
      return c.json({ error: 'Use a support message and an example profile with empty initial state.' }, 400);
    // Native ownership uses the signed-in principal, independently of the selected example subject.
    // Native atomic start handles concurrent starts after this preflight check.
    createSupportWorkflowContext(subject, c.get('requestContext'));
    const headers = new Headers(c.req.raw.headers);
    headers.delete('content-length');
    c.req.raw = new Request(c.req.raw, { headers, body: JSON.stringify(parsed.data) });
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
