import { SimpleAuth, type MiddlewareHandler } from '@mastra/core/server';
import { createRoute, HTTPException } from '@mastra/server/server-adapter';
import { z } from 'zod';
import { exampleProfiles } from '../../configs/profiles.ts';
import { isMastraPlatform } from '../storage.ts';
import { routeSupport, supportMessageSchema, supportResultSchema } from '../support-router.ts';
import { createSupportWorkflowContext, supportInputSchema } from '../workflows/support-workflow.ts';

type DemoUser = { id: string; name: string; userId: string; organizationId: string };
const workflowPath = '/api/workflows/supportWorkflow';
const createRunPath = workflowPath + '/create-run';
const streamPath = workflowPath + '/stream';
const studioReadPaths = new Set([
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

function permitsRoute(method: string, path: string, localStudio: boolean) {
  if (method === 'POST' && path === '/demo/support') return true;
  if (!localStudio) return false;
  if (method === 'POST') return path === createRunPath || path === streamPath;
  return method === 'GET' && (studioReadPaths.has(path) || studioRunPath.test(path));
}

const studioStreamSchema = z.strictObject({
  inputData: supportInputSchema,
  initialState: z.strictObject({}).optional(),
  requestContext: z.strictObject({ exampleProfile: z.string() }),
  resourceId: z.string().optional(),
  // Studio can hide more detail. Correlation IDs and release tags are assigned by the server.
  tracingOptions: z.strictObject({ hideInput: z.boolean().optional(), hideOutput: z.boolean().optional() }).optional(),
  perStep: z.boolean().optional(),
  closeOnSuspend: z.boolean().optional(),
});

const supportRoute = createRoute({
  path: '/demo/support',
  method: 'POST',
  responseType: 'json',
  requiresAuth: true,
  authTransport: 'bearer',
  bodySchema: z.object({ message: supportMessageSchema }),
  responseSchema: supportResultSchema,
  handler: async ({ mastra, message, request, requestContext }) => {
    const user = requestContext.get('user') as DemoUser | undefined;
    if (!user || !/^Bearer [^\s]+$/i.test(request?.headers.get('Authorization') ?? '')) {
      throw new HTTPException(401, { message: 'A valid bearer token is required.' });
    }
    return routeSupport(mastra, message, user);
  },
});

export function createDemoAccess(env: NodeJS.ProcessEnv = process.env) {
  // The same host config is consumed by both the dev and built native server.
  const configuredHost = env.MASTRA_HOST || env.HOST;
  const host =
    env.MASTRA_DEV === 'true'
      ? configuredHost === 'localhost'
        ? '127.0.0.1'
        : configuredHost || '127.0.0.1'
      : configuredHost;
  const localStudio = permitsLocalStudio(env, host ?? '0.0.0.0');
  const tokens: Record<string, DemoUser> = Object.create(null);
  const profiles = new Map<string, DemoUser>();
  for (const [id, { tokenEnv, ...profile }] of Object.entries(exampleProfiles)) {
    const token = env[tokenEnv]?.trim();
    if (!token) throw new Error(`Configure ${tokenEnv}. Run npm run setup to generate local demo tokens.`);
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
      return Boolean(raw && permitsRoute(raw.method, new URL(raw.url).pathname, localStudio));
    },
  });

  const middleware: MiddlewareHandler = async (c, next) => {
    // This development helper is registered outside native route authentication.
    if (c.req.path === '/__restart-active-workflow-runs') return c.json({ error: 'Execution is not allowed.' }, 403);
    if (c.req.path !== createRunPath && c.req.path !== streamPath) return next();
    if (c.req.method !== 'POST') return next();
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
    if (!subject)
      return c.json({ error: 'Use a support message and an example profile with empty initial state.' }, 400);
    // Native ownership uses the signed-in principal, independently of the selected example subject.
    // Native atomic start/lease safeguards handle concurrent starts after this preflight check.
    createSupportWorkflowContext(subject, c.get('requestContext'));
    return next();
  };

  return {
    server: { host, auth, mcp: { enabled: false as const }, middleware, apiRoutes: [supportRoute] },
    studio: { auth },
  };
}
