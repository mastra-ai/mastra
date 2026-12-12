import type { ModelSelectionRequest } from '@internal/factory-contract';
import { http, HttpResponse } from 'msw';
import type { RouteObject } from 'react-router';

import { listedRepository } from '../../../../../e2e/ui/factory-projects';
import { server } from '../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL } from '../../../../../e2e/ui/render';
import type { WorkItemStarters } from '../../../../api/types';
import type { SessionModelTarget } from '../../../../hooks/useSessionModel';
import type { FactoryUserSession } from '../../../domains/workspaces/services/user-sessions';

/** Holds the loader of the route at `path` until `gate` settles, as a slow page's reads would. */
export function holdLoader(routes: RouteObject[], path: string, gate: Promise<void>): RouteObject[] {
  return routes.map(route => {
    const children = route.children && holdLoader(route.children, path, gate);
    const { loader } = route;
    if (route.path !== path || typeof loader !== 'function') return children ? { ...route, children } : route;
    return {
      ...route,
      loader: async (args, context) => {
        await gate;
        return loader(args, context);
      },
    };
  });
}

export const FACTORY_ID = 'factory-draft-handoff';
export const DRAFT_SESSION_ID = '30000000-0000-4000-8000-000000000001';
export const OTHER_DRAFT_SESSION_ID = '30000000-0000-4000-8000-000000000002';
const REPOSITORY_ID = 'repository-draft-handoff';
const AGENT_CONTROLLER_API = `${TEST_BASE_URL}/api/agent-controller/code`;

const createdSession: FactoryUserSession = {
  id: 'row-draft',
  sessionId: DRAFT_SESSION_ID,
  projectRepositoryId: REPOSITORY_ID,
  orgId: 'org-1',
  userId: 'user-1',
  visibility: 'private',
  title: 'fix the login bug',
  branch: `user/session-${DRAFT_SESSION_ID}`,
  baseBranch: 'main',
  sandboxId: null,
  sandboxWorkdir: null,
  materializedAt: null,
  createdAt: '2026-08-07T09:00:00.000Z',
  updatedAt: '2026-08-07T09:00:00.000Z',
};

export interface DraftRoute {
  createBodies: unknown[];
  posted: string[];
  bindings: string[];
  bindingsBeforePrompt: string[];
  modelSwitchRequests: number;
  finishWorkspace: () => void;
}

interface DraftRouteOptions {
  modelDefaultsGate?: Promise<void>;
  /** Holds the session create response until it settles. */
  createGate?: Promise<void>;
  /** Holds each read of the draft's session until it settles. */
  sessionReadGate?: Promise<void>;
  /** Answers this many session creates with a server error before accepting one. */
  failedCreates?: number;
  /** Holds each session model selection response until it settles. */
  modelSwitchGate?: Promise<void>;
  defaultModelId?: string | null;
  /** Messages the session thread holds once it exists. */
  persistedMessages?: unknown[];
  /** What the server counts on the default board for the starter buttons; nothing waits unless stated. */
  starters?: Partial<WorkItemStarters>;
  /** The Factory's cards, as the instants the activity band reads. */
  cards?: CardTimes[];
}

interface CardTimes {
  createdAt: string;
  /** When the card entered its board's completed phase, if it sits there now. */
  doneAt?: string;
}

/** Answers the starters read as the server does for a board where only `counted` waits. */
export function stubStarters(counted: Partial<WorkItemStarters> = {}) {
  const starters: WorkItemStarters = {
    failed: 0,
    changesRequested: 0,
    review: { count: 0 },
    undecided: 0,
    untriaged: 0,
    unplannedBugs: 0,
    stale: 0,
    ...counted,
  };
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/starters`, () =>
      HttpResponse.json(starters),
    ),
  );
}

/** Answers the activity read as the server does: every card counted, only instants from `since` on listed. */
function stubActivity(cards: CardTimes[]) {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/activity`, ({ request }) => {
      const since = Date.parse(new URL(request.url).searchParams.get('since') ?? '');
      if (Number.isNaN(since)) return HttpResponse.json({ error: 'invalid_activity_since' }, { status: 400 });
      const fromSince = (instants: Array<string | undefined>) =>
        instants.filter(at => at !== undefined && Date.parse(at) >= since);
      return HttpResponse.json({
        total: cards.length,
        createdAt: fromSince(cards.map(card => card.createdAt)),
        doneAt: fromSince(cards.map(card => card.doneAt)),
      });
    }),
  );
}

function readSentMessage(body: unknown): string {
  if (typeof body !== 'object' || body === null || !('message' in body)) return '';
  return typeof body.message === 'string' ? body.message : '';
}

export function stubDraftRoute({
  modelDefaultsGate,
  createGate,
  sessionReadGate,
  failedCreates = 0,
  modelSwitchGate,
  defaultModelId = null,
  persistedMessages = [],
  starters,
  cards = [],
}: DraftRouteOptions = {}): DraftRoute {
  let releaseWorkspace = () => {};
  // The server creates the session's thread only once the controller session
  // boots, so until then reading its history is a 404, as in production.
  let threadExists = false;
  const workspaceReady = new Promise<void>(resolve => {
    releaseWorkspace = () => {
      threadExists = true;
      resolve();
    };
  });
  const route: DraftRoute = {
    createBodies: [],
    posted: [],
    bindings: [],
    bindingsBeforePrompt: [],
    modelSwitchRequests: 0,
    finishWorkspace: () => releaseWorkspace(),
  };

  function readBody(body: unknown, key: string): string {
    return typeof body === 'object' && body !== null && key in body ? String(Reflect.get(body, key)) : '';
  }

  server.use(
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: 'user-1' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({
        projects: [
          {
            id: FACTORY_ID,
            name: 'Acme Factory',
            repositories: [listedRepository(REPOSITORY_ID, 'acme/app', { branch: 'main' })],
          },
        ],
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}`, async () => {
      await modelDefaultsGate;
      return HttpResponse.json({
        project: {
          id: FACTORY_ID,
          name: 'Acme Factory',
          modelScope: 'hybrid',
          defaultModelId: 'openai/gpt-4o-mini',
          defaultThinkingLevel: 'medium',
          modelPacks: [
            { id: 'factory', name: 'Factory', models: [{ modelId: 'openai/gpt-4o-mini', thinkingLevel: 'medium' }] },
          ],
          defaultModelPackId: 'factory',
        },
      });
    }),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
      HttpResponse.json({ decisions: [] }),
    ),
    http.get(`${TEST_BASE_URL}/web/config/default-model`, async () => {
      await modelDefaultsGate;
      return HttpResponse.json({
        modelId: defaultModelId,
        thinkingLevel: null,
        modelPacks: defaultModelId
          ? [{ id: 'personal', name: 'Personal', models: [{ modelId: defaultModelId, thinkingLevel: 'medium' }] }]
          : [],
        defaultModelPackId: defaultModelId ? 'personal' : null,
      });
    }),
    http.get(`${TEST_BASE_URL}/web/config/models`, () =>
      HttpResponse.json({
        models: [
          { id: 'openai/gpt-4o-mini', provider: 'openai', modelName: 'gpt-4o-mini', hasApiKey: true },
          { id: 'openai/gpt-5.4-mini', provider: 'openai', modelName: 'gpt-5.4-mini', hasApiKey: true },
        ],
        fallbackModelId: 'openai/gpt-4o-mini',
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/sessions`, () => HttpResponse.json({ sessions: [] })),
    http.post(`${TEST_BASE_URL}/web/source-control/projects/${REPOSITORY_ID}/sessions`, async ({ request }) => {
      route.createBodies.push(await request.json());
      await createGate;
      if (route.createBodies.length <= failedCreates) {
        return HttpResponse.json({ message: 'Database unavailable' }, { status: 500 });
      }
      return HttpResponse.json({ session: createdSession });
    }),
    http.get(`${TEST_BASE_URL}/web/github/subscriptions`, () => HttpResponse.json({ subscriptions: [] })),
    http.get(`${TEST_BASE_URL}/web/user-sessions/${DRAFT_SESSION_ID}`, async () => {
      await sessionReadGate;
      return HttpResponse.json({ session: createdSession });
    }),
    http.post(`${AGENT_CONTROLLER_API}/sessions`, async () => {
      await workspaceReady;
      return HttpResponse.json({ controllerId: 'code', resourceId: DRAFT_SESSION_ID, threadId: DRAFT_SESSION_ID });
    }),
    http.post(`${AGENT_CONTROLLER_API}/sessions/:resourceId/mode`, async ({ request }) => {
      route.bindings.push(`mode:${readBody(await request.json(), 'modeId')}`);
      return HttpResponse.json({ ok: true });
    }),
    http.get(`${AGENT_CONTROLLER_API}/models`, () => HttpResponse.json({ models: [] })),
    http.get(`${AGENT_CONTROLLER_API}/sessions/:resourceId`, ({ params }) =>
      HttpResponse.json({
        controllerId: 'code',
        resourceId: params.resourceId,
        modeId: 'build',
        modelId: 'openai/gpt-4o-mini',
        threadId: DRAFT_SESSION_ID,
        settings: { yolo: false, thinkingLevel: 'medium', notifications: 'bell', smartEditing: true },
      }),
    ),
    http.put(`${AGENT_CONTROLLER_API}/sessions/:resourceId/state`, () => HttpResponse.json({})),
    http.get(`${AGENT_CONTROLLER_API}/sessions/:resourceId/permissions`, () => HttpResponse.json({})),
    http.get(`${AGENT_CONTROLLER_API}/sessions/:resourceId/threads`, () => HttpResponse.json({ threads: [] })),
    http.get(`${AGENT_CONTROLLER_API}/sessions/:resourceId/threads/:threadId/messages`, () =>
      threadExists
        ? HttpResponse.json({ messages: persistedMessages })
        : HttpResponse.json({ error: 'Thread not found' }, { status: 404 }),
    ),
    http.get(
      `${AGENT_CONTROLLER_API}/sessions/:resourceId/stream`,
      () =>
        new Response(new ReadableStream<Uint8Array>({ start() {}, cancel() {} }), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    ),
    http.put<never, SessionModelTarget & { selection: ModelSelectionRequest }>(
      `${TEST_BASE_URL}/web/config/session-model`,
      async ({ request }) => {
        const { selection } = await request.json();
        route.modelSwitchRequests += 1;
        await modelSwitchGate;
        if (selection.kind === 'model') {
          const thinkingSuffix = selection.thinkingLevel ? ` thinking:${selection.thinkingLevel}` : '';
          route.bindings.push(`model:${selection.modelId}${thinkingSuffix}`);
          return HttpResponse.json({ modelSelection: { kind: 'model' } });
        }
        const packId = selection.kind === 'pack' ? selection.packId : 'personal';
        route.bindings.push(selection.kind === 'pack' ? `pack:${packId}` : 'default');
        return HttpResponse.json({ modelSelection: { kind: 'pack', packId } });
      },
    ),
    http.post(`${AGENT_CONTROLLER_API}/sessions/:resourceId/messages`, async ({ request }) => {
      route.bindingsBeforePrompt = [...route.bindings];
      route.posted.push(readSentMessage(await request.json()));
      await workspaceReady;
      return HttpResponse.json({ ok: true });
    }),
    http.get(`${TEST_BASE_URL}/web/workspace/rendered/list`, () =>
      HttpResponse.json({
        workspacePath: `/workspace/${DRAFT_SESSION_ID}`,
        root: '.artifacts',
        rootPath: '',
        entries: [],
      }),
    ),
  );

  stubStarters(starters);
  stubActivity(cards);
  return route;
}
