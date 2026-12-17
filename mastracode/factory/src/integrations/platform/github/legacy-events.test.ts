import { describe, expect, it, vi } from 'vitest';

import type { GithubSignalSubscriptionRow } from '../../github/subscriptions.js';
import type { dispatchGithubWebhook, GithubWebhookDispatchIntegration } from '../../github/webhook.js';
import { deliverGithubEvent, GithubEventDeliveryIncompleteError, parseGithubEvent } from './events.js';
import type { GithubEventDeliveryConfig } from './events.js';
import { legacyGithubEventHandler } from './legacy-events.js';
import type { LegacyGithubEvent } from './legacy-events.js';
import { LinkedGithubRepositories } from './linked-repositories.js';
import { PlatformGithubModes } from './mode.js';
import type { PlatformGithubModeRecord, PlatformGithubModeStorage } from './mode.js';

type Link = { installationId: number; repositoryId: number; orgId: string };

function modeStorage(records: Record<string, PlatformGithubModeRecord> = {}) {
  const rows = new Map<string, unknown>(
    Object.entries(records).map(([orgId, record]) => [`${orgId}|__platform_github_mode__`, record]),
  );
  return {
    integrationId: 'github',
    settings: {
      get: async (orgId: string, userId: string) => structuredClone(rows.get(`${orgId}|${userId}`) ?? null),
      save: async (orgId: string, userId: string, value: unknown) => void rows.set(`${orgId}|${userId}`, value),
    },
  } as unknown as PlatformGithubModeStorage;
}

function linkedRepositories(links: Link[]) {
  const source = {
    listConfiguredExternalKeys: vi.fn(async () =>
      links.map(link => ({
        installationExternalId: String(link.installationId),
        repositoryExternalId: String(link.repositoryId),
      })),
    ),
    listByExternalRepository: vi.fn(async (args: { installationExternalId: string; repositoryExternalId: string }) =>
      links
        .filter(
          link =>
            String(link.installationId) === args.installationExternalId &&
            String(link.repositoryId) === args.repositoryExternalId,
        )
        .map(link => ({ orgId: link.orgId, factoryProjectId: 'proj-1' }) as never),
    ),
  };
  return { repositories: new LinkedGithubRepositories(() => source), source };
}

function createGithub(overrides: Partial<GithubWebhookDispatchIntegration> = {}): GithubWebhookDispatchIntegration {
  return {
    integrationStorage: {} as never,
    sourceControlStorage: {
      sessions: { getBySessionId: async () => ({ userId: 'user-1', orgId: 'org-1' }) },
    },
    getRepositoryCollaboratorPermission: vi.fn<GithubWebhookDispatchIntegration['getRepositoryCollaboratorPermission']>(
      async () => 'write',
    ),
    ...overrides,
  } as GithubWebhookDispatchIntegration;
}

function logger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

let nextId = 0;
function legacyEvent(
  event: string,
  payload: unknown,
  options: { timestamp?: number; deliveryId?: string } = {},
): LegacyGithubEvent {
  nextId += 1;
  return {
    id: `${nextId}-0`,
    timestamp: options.timestamp ?? 1_000,
    event,
    deliveryId: options.deliveryId ?? `delivery-${nextId}`,
    payload,
  };
}

function repositoryPayload(action: string, extra: Record<string, unknown> = {}, installationId = 7) {
  return { action, repository: { id: 101, full_name: 'acme/repo' }, installation: { id: installationId }, ...extra };
}

function setup(
  options: {
    links?: Link[];
    modes?: Record<string, PlatformGithubModeRecord>;
    github?: GithubWebhookDispatchIntegration;
    ingestFactoryEvent?: GithubEventDeliveryConfig['ingestFactoryEvent'];
    controller?: GithubEventDeliveryConfig['controller'];
    realDispatch?: boolean;
  } = {},
) {
  const dispatch = vi.fn<typeof dispatchGithubWebhook>().mockResolvedValue({
    delivered: 1,
    failed: 0,
    skipped: 0,
    ignored: false,
  });
  const ingestFactoryEvent = options.ingestFactoryEvent ?? vi.fn(async () => ({ status: 'committed' }));
  const github = options.github ?? createGithub();
  const { repositories, source } = linkedRepositories(
    options.links ?? [{ installationId: 7, repositoryId: 101, orgId: 'org-1' }],
  );
  const onDependabotAlert = vi.fn();
  const onLateSwitchedOrgEvent = vi.fn();
  const delivery: GithubEventDeliveryConfig = {
    controller: options.controller ?? ({} as never),
    github,
    ingestFactoryEvent,
    ...(options.realDispatch ? {} : { dispatch }),
  };
  const handle = legacyGithubEventHandler({
    delivery,
    repositories,
    modes: new PlatformGithubModes(() => modeStorage(options.modes)),
    onDependabotAlert,
    onLateSwitchedOrgEvent,
  });
  const log = logger();
  return {
    route: (event: LegacyGithubEvent) => handle(event, log as never),
    delivery,
    dispatch,
    ingestFactoryEvent,
    github,
    source,
    onDependabotAlert,
    onLateSwitchedOrgEvent,
    log,
  };
}

describe('legacy GitHub App events', () => {
  it('skips malformed and unhandled events without failing, so they do not block the log', async () => {
    const { route, dispatch, ingestFactoryEvent, log } = setup();
    for (const event of [
      legacyEvent('pull_request', '{'),
      legacyEvent('pull_request', []),
      legacyEvent('pull_request', repositoryPayload('opened'), { deliveryId: '' }),
      legacyEvent('star', repositoryPayload('created')),
    ]) {
      await expect(route(event)).resolves.toBeUndefined();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(ingestFactoryEvent).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(4);
    expect(log.warn).toHaveBeenCalledWith(
      'Platform GitHub: skipped a malformed legacy GitHub App event',
      expect.objectContaining({ eventId: expect.any(String) }),
    );
  });

  it('forwards created PR comments and PR verdict edits to Factory rules, never issue comment edits', async () => {
    const { route, dispatch, ingestFactoryEvent } = setup();
    const events = [
      legacyEvent('pull_request_review', repositoryPayload('submitted'), { deliveryId: 'review' }),
      legacyEvent('issue_comment', repositoryPayload('created'), { deliveryId: 'comment' }),
      legacyEvent('issue_comment', repositoryPayload('edited'), { deliveryId: 'comment-edited' }),
      legacyEvent('issue_comment', repositoryPayload('edited', { issue: { pull_request: { url: 'pr' } } }), {
        deliveryId: 'pr-comment-edited',
      }),
      legacyEvent('pull_request_review', repositoryPayload('edited'), { deliveryId: 'review-edited' }),
    ];
    for (const event of events) await route(event);

    expect(vi.mocked(ingestFactoryEvent!).mock.calls.map(([event]) => event.deliveryId)).toEqual([
      'review',
      'comment',
      'pr-comment-edited',
      'review-edited',
    ]);
    expect(dispatch).toHaveBeenCalledTimes(5);
  });

  it("forwards issue label and assignee changes to Factory rules, so they reach the card's routes", async () => {
    const { route, ingestFactoryEvent } = setup();
    for (const action of ['labeled', 'unlabeled', 'assigned', 'unassigned', 'milestoned']) {
      await route(legacyEvent('issues', repositoryPayload(action), { deliveryId: `issue-${action}` }));
    }
    for (const action of ['labeled', 'reopened', 'edited']) {
      await route(legacyEvent('pull_request', repositoryPayload(action), { deliveryId: `pr-${action}` }));
    }

    expect(vi.mocked(ingestFactoryEvent!).mock.calls.map(([event]) => event.deliveryId)).toEqual([
      'issue-labeled',
      'issue-unlabeled',
      'issue-assigned',
      'issue-unassigned',
      'pr-labeled',
      'pr-reopened',
    ]);
  });

  it('feeds default-branch pushes to Factory rules', async () => {
    const { route, ingestFactoryEvent } = setup();
    await route(legacyEvent('push', { ...repositoryPayload('push'), ref: 'refs/heads/main' }));
    expect(ingestFactoryEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'push' }), { orgIds: ['org-1'] });
  });

  it('fails the event when Factory ingestion fails, so the poller retries it', async () => {
    const ingestFactoryEvent = vi
      .fn<NonNullable<GithubEventDeliveryConfig['ingestFactoryEvent']>>()
      .mockRejectedValueOnce(new Error('storage down'))
      .mockResolvedValue({ status: 'committed' });
    const { route, dispatch } = setup({ ingestFactoryEvent });
    const event = legacyEvent('pull_request', repositoryPayload('opened'));

    await expect(route(event)).rejects.toThrow('storage down');
    expect(dispatch).not.toHaveBeenCalled();
    await route(event);
    expect(ingestFactoryEvent).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('handles a replayed delivery once, but retries one that failed', async () => {
    const ingestFactoryEvent = vi
      .fn<NonNullable<GithubEventDeliveryConfig['ingestFactoryEvent']>>()
      .mockRejectedValueOnce(new Error('storage down'))
      .mockResolvedValue({ status: 'committed' });
    const { route, dispatch, log } = setup({ ingestFactoryEvent });
    const failed = legacyEvent('pull_request', repositoryPayload('opened'), { deliveryId: 'failed-once' });
    const handled = legacyEvent('pull_request', repositoryPayload('opened'), { deliveryId: 'handled' });

    await expect(route(failed)).rejects.toThrow('storage down');
    await route(failed);
    await route(handled);
    await route({ ...handled, id: `${handled.id}-replay` });

    expect(ingestFactoryEvent.mock.calls.map(([event]) => event.deliveryId)).toEqual([
      'failed-once',
      'failed-once',
      'handled',
    ]);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(log.debug).toHaveBeenCalledWith('Platform GitHub: skipped a replayed legacy GitHub App delivery', {
      deliveryId: 'handled',
    });
  });

  it('hands the dispatch its integration, so a woken session can be attributed to its owner', async () => {
    const { route, dispatch, github } = setup();
    await route(legacyEvent('pull_request', repositoryPayload('synchronize')));
    expect(dispatch.mock.calls[0]?.[1].github).toBe(github);
  });

  describe('linked-project scoping', () => {
    it('drops events for repositories no Factory project links', async () => {
      const { route, dispatch, ingestFactoryEvent } = setup({ links: [] });
      await route(legacyEvent('pull_request', repositoryPayload('opened')));
      expect(dispatch).not.toHaveBeenCalled();
      expect(ingestFactoryEvent).not.toHaveBeenCalled();
    });

    it('drops events that name a different installation of a linked repository', async () => {
      const { route, dispatch } = setup();
      await route(legacyEvent('pull_request', repositoryPayload('opened', {}, 99)));
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('drops events whose payload names no repository or installation', async () => {
      const { route, dispatch } = setup();
      await route(legacyEvent('pull_request', { action: 'opened', installation: { id: 7 } }));
      await route(legacyEvent('pull_request', { action: 'opened', repository: { id: 101 } }));
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('reads the links once, not per event', async () => {
      const { route, source, dispatch } = setup();
      await route(legacyEvent('pull_request', repositoryPayload('opened')));
      await route(legacyEvent('pull_request', repositoryPayload('synchronize')));
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(source.listConfiguredExternalKeys).toHaveBeenCalledTimes(1);
    });
  });

  describe('orgs that switched to the Connect GitHub App', () => {
    const switched: PlatformGithubModeRecord = {
      version: 1,
      mode: 'connect',
      switchedAt: 5_000,
      installations: [
        {
          accountLogin: 'acme',
          installationId: 300,
          connectionId: 'conn-github',
          legacyInstallationIds: [7],
        },
      ],
    };

    it('runs a legacy event published before the switch, attributed to the re-pointed installation, then reconciles', async () => {
      const { route, dispatch, ingestFactoryEvent, onLateSwitchedOrgEvent } = setup({
        links: [{ installationId: 300, repositoryId: 101, orgId: 'org-1' }],
        modes: { 'org-1': switched },
      });
      await route(legacyEvent('pull_request', repositoryPayload('opened'), { timestamp: 4_000 }));
      expect(ingestFactoryEvent).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ installation: { id: 300 } }) }),
        { orgIds: ['org-1'] },
      );
      expect(dispatch).toHaveBeenCalledTimes(1);
      // It may land after the switch's reconcile; another one repairs anything it made stale.
      expect(onLateSwitchedOrgEvent).toHaveBeenCalledTimes(1);
    });

    it('drops a legacy event published after the switch: its Connect `github` connection delivers it', async () => {
      const { route, dispatch, ingestFactoryEvent } = setup({
        links: [{ installationId: 300, repositoryId: 101, orgId: 'org-1' }],
        modes: { 'org-1': switched },
      });
      await route(legacyEvent('pull_request', repositoryPayload('opened'), { timestamp: 5_000 }));
      expect(dispatch).not.toHaveBeenCalled();
      expect(ingestFactoryEvent).not.toHaveBeenCalled();
    });

    it('drops a pre-switch event from an installation the org did not switch from', async () => {
      const { route, dispatch } = setup({
        links: [{ installationId: 300, repositoryId: 101, orgId: 'org-1' }],
        modes: { 'org-1': switched },
      });
      await route(legacyEvent('pull_request', repositoryPayload('opened', {}, 8), { timestamp: 4_000 }));
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('still runs the event for another org that links the repository and has not switched', async () => {
      const { route, dispatch, onLateSwitchedOrgEvent } = setup({
        links: [
          { installationId: 300, repositoryId: 101, orgId: 'org-1' },
          { installationId: 7, repositoryId: 101, orgId: 'org-2' },
        ],
        modes: { 'org-1': switched },
      });
      await route(legacyEvent('pull_request', repositoryPayload('opened'), { timestamp: 9_000 }));
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(onLateSwitchedOrgEvent).not.toHaveBeenCalled();
    });
  });

  it('asks for a Dependabot sync when an alert changes, without dispatching it', async () => {
    const { route, onDependabotAlert, dispatch } = setup();
    await route(legacyEvent('dependabot_alert', repositoryPayload('created')));
    expect(onDependabotAlert).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  describe('sender gate', () => {
    function notification(sender: string, senderType = 'Bot', kind = 'review-changes-requested') {
      return {
        kind,
        metadata: {
          sender,
          senderType,
          repository: 'acme/repo',
          repositoryId: 101,
          installationId: 7,
          pullRequestNumber: 17,
        },
      } as never;
    }

    async function captureGate(github?: GithubWebhookDispatchIntegration) {
      const context = setup({ github });
      await context.route(legacyEvent('pull_request', repositoryPayload('synchronize')));
      const dependencies = context.dispatch.mock.calls[0]?.[1];
      if (!dependencies?.isAuthorizedSender) throw new Error('dispatch was not called with a sender gate');
      return { dependencies, log: context.log, github: context.github };
    }

    it('authorizes default bots regardless of login casing', async () => {
      const { dependencies } = await captureGate();
      await expect(dependencies.isAuthorizedSender?.(notification('CodeRabbitAI[bot]'))).resolves.toBe(true);
      await expect(dependencies.isAuthorizedSender?.(notification('devin-ai-integration[bot]'))).resolves.toBe(true);
    });

    it('authorizes bots the deployment opted in and rejects the rest', async () => {
      const { dependencies } = await captureGate(createGithub({ authorizedBots: ['OpenSWEBot'] }));
      await expect(dependencies.isAuthorizedSender?.(notification('openswebot'))).resolves.toBe(true);
      // Opting in extends the defaults instead of replacing them.
      await expect(dependencies.isAuthorizedSender?.(notification('coderabbitai[bot]'))).resolves.toBe(true);
      await expect(dependencies.isAuthorizedSender?.(notification('other-reviewer[bot]'))).resolves.toBe(false);
    });

    it('rejects unconfigured bots without consulting collaborator permissions', async () => {
      const { dependencies, github } = await captureGate();
      await expect(dependencies.isAuthorizedSender?.(notification('openswebot'))).resolves.toBe(false);
      expect(github.getRepositoryCollaboratorPermission).not.toHaveBeenCalled();
    });

    it('gates the kinds the webhook classifier actually emits', async () => {
      const { dependencies } = await captureGate();
      for (const kind of [
        'issue-comment-created',
        'review-comment-created',
        'review-approved',
        'review-changes-requested',
        'review-submitted',
        'review-dismissed',
      ]) {
        await expect(dependencies.isAuthorizedSender?.(notification('other-reviewer[bot]', 'Bot', kind))).resolves.toBe(
          false,
        );
      }
      await expect(
        dependencies.isAuthorizedSender?.(notification('other-reviewer[bot]', 'Bot', 'pull-request-merged')),
      ).resolves.toBe(true);
    });

    it('still permission-checks human senders', async () => {
      const { dependencies, github } = await captureGate();
      await expect(dependencies.isAuthorizedSender?.(notification('octocat', 'User'))).resolves.toBe(true);
      expect(github.getRepositoryCollaboratorPermission).toHaveBeenCalledWith(
        7,
        'acme/repo',
        'octocat',
        expect.anything(),
      );
    });

    it('logs dropped events so an unauthorized sender is not silent', async () => {
      const { dependencies, log } = await captureGate();
      dependencies.onSenderRejected?.(notification('openswebot'));
      expect(log.debug).toHaveBeenCalledWith(
        'Platform GitHub event dropped: sender not authorized',
        expect.objectContaining({ sender: 'openswebot', repository: 'acme/repo', kind: 'review-changes-requested' }),
      );
    });
  });

  it('hands a pre-switch event to both the legacy org and the org that switched, each under its own installation', async () => {
    const subscriptions = [
      { id: 'sub-legacy', orgId: 'org-legacy', status: 'open' },
      { id: 'sub-switched', orgId: 'org-switched', status: 'open' },
    ];
    const woken: { installationId: unknown; subscriptions: string[] }[] = [];
    const ingested: unknown[] = [];
    const github = createGithub({
      integrationStorage: { subscriptions: { listByTarget: async () => subscriptions } } as never,
    });
    const { route, dispatch } = setup({
      github,
      links: [
        { installationId: 7, repositoryId: 101, orgId: 'org-legacy' },
        { installationId: 900, repositoryId: 101, orgId: 'org-switched' },
      ],
      modes: {
        'org-switched': {
          version: 1,
          mode: 'connect',
          switchedAt: 10_000,
          installations: [
            {
              accountLogin: 'acme',
              installationId: 900,
              connectionId: 'conn-github',
              legacyInstallationIds: [7],
            },
          ],
        },
      },
      ingestFactoryEvent: async (event, options) => {
        ingested.push([(event.payload.installation as { id: number }).id, options?.orgIds]);
        return { status: 'committed' } as never;
      },
    });
    dispatch.mockImplementation(async (event, context) => {
      const rows = await context.listSubscriptions({} as never, undefined);
      woken.push({
        installationId: (event.payload.installation as { id: number }).id,
        subscriptions: rows.map(row => row.id),
      });
      return { delivered: rows.length, failed: 0, skipped: 0, ignored: false };
    });

    // Published before org-switched's switch, read after it.
    await route(
      legacyEvent('pull_request', repositoryPayload('opened', { pull_request: { number: 5 } }), { timestamp: 5_000 }),
    );

    expect(ingested).toEqual([
      [7, ['org-legacy']],
      [900, ['org-switched']],
    ]);
    expect(woken).toEqual([
      { installationId: 7, subscriptions: ['sub-legacy'] },
      { installationId: 900, subscriptions: ['sub-switched'] },
    ]);
  });

  describe('a comment whose wake fails for one of its sessions', () => {
    function subscribed(id: string): GithubSignalSubscriptionRow {
      return {
        id,
        orgId: 'org-1',
        targetKey: 'change-request:7:101:34',
        sessionId: `session-${id}`,
        resourceId: 'resource-1',
        threadId: `thread-${id}`,
        status: 'open',
        data: {
          installationExternalId: '7',
          projectRepositoryId: 'project-repository-1',
          repositoryExternalId: '101',
          repositorySlug: 'acme/repo',
          changeRequestId: '34',
          ownerId: 'owner-1',
          source: 'explicit-tool',
          subscribedByUserId: 'user-1',
        },
        createdAt: new Date('2026-07-13T00:00:00Z'),
        updatedAt: new Date('2026-07-13T00:00:00Z'),
      };
    }

    function wakes(failB: (attempt: number) => boolean) {
      const sent = { a: 0, b: 0 };
      const session = (id: 'a' | 'b') => ({
        thread: { getId: () => `thread-${id}`, switch: vi.fn() },
        sendNotificationSignal: vi.fn(async () => {
          sent[id] += 1;
          if (id === 'b' && failB(sent.b)) throw new Error('signal store unavailable');
          return { record: { id: `n-${id}` }, decision: { action: 'deliver' } };
        }),
      });
      const sessions = { 'session-a': session('a'), 'session-b': session('b') };
      const controller = {
        queryThreadById: async ({ threadId }: { threadId: string }) => ({ id: threadId, resourceId: 'resource-1' }),
        getSession: async (sessionId: keyof typeof sessions) => sessions[sessionId],
      } as never;
      const github = createGithub({
        integrationStorage: {
          subscriptions: { listByTarget: async () => [subscribed('a'), subscribed('b')], updateStatus: vi.fn() },
        } as never,
        sourceControlStorage: {
          sessions: {
            getBySessionId: async () => ({
              userId: 'user-1',
              orgId: 'org-1',
              projectRepositoryId: 'project-repository-1',
            }),
          },
        } as never,
      });
      return { sent, ...setup({ controller, github, realDispatch: true }) };
    }

    const comment = (deliveryId: string) =>
      legacyEvent(
        'issue_comment',
        repositoryPayload('created', {
          sender: { login: 'ada' },
          issue: { number: 34, pull_request: { url: 'https://api.github.test/pr/34' } },
          comment: { html_url: 'https://github.com/acme/repo/pull/34#issuecomment-1' },
        }),
        { deliveryId },
      );

    it('retries the session that failed, without waking the one already reached again', async () => {
      const { route, sent } = wakes(attempt => attempt === 1);

      await expect(route(comment('delivery-comment'))).rejects.toBeInstanceOf(GithubEventDeliveryIncompleteError);
      expect(sent).toEqual({ a: 1, b: 1 });

      await route(comment('delivery-comment'));
      expect(sent).toEqual({ a: 1, b: 2 });

      // Delivered to both, so a replay is skipped.
      await route(comment('delivery-comment'));
      expect(sent).toEqual({ a: 1, b: 2 });
    });

    it("keeps each copy's retry progress, so one copy's success doesn't make another's retry wake again", async () => {
      const { delivery, sent } = wakes(attempt => attempt === 1);
      const event = comment('delivery-copies');
      const parsed = parseGithubEvent(event)!;

      // The copy through conn-a fails to wake b; the one through conn-b then wakes both.
      await expect(deliverGithubEvent(delivery, parsed, ['org-1'], undefined, 'conn-a')).rejects.toBeInstanceOf(
        GithubEventDeliveryIncompleteError,
      );
      await deliverGithubEvent(delivery, parsed, ['org-1'], undefined, 'conn-b');
      expect(sent).toEqual({ a: 2, b: 2 });

      // conn-a's retry wakes only what it hasn't reached.
      await deliverGithubEvent(delivery, parsed, ['org-1'], undefined, 'conn-a');
      expect(sent).toEqual({ a: 2, b: 3 });
    });

    it('gives up after three attempts, so one broken session does not hold the log', async () => {
      const { route, sent, log } = wakes(() => true);

      await expect(route(comment('delivery-stuck'))).rejects.toBeInstanceOf(GithubEventDeliveryIncompleteError);
      await expect(route(comment('delivery-stuck'))).rejects.toBeInstanceOf(GithubEventDeliveryIncompleteError);
      await route(comment('delivery-stuck'));
      await route(comment('delivery-stuck'));

      expect(sent).toEqual({ a: 1, b: 3 });
      expect(log.error).toHaveBeenCalledWith(
        'Platform GitHub event gave up on failed subscription deliveries',
        expect.objectContaining({ deliveryId: 'delivery-stuck', failed: 1, attempts: 3 }),
      );
    });
  });
});
