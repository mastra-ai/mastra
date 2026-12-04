import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraClient } from '../client';
import { FactoryRequestError } from './factory';

function mockFetch(...answers: Array<{ status?: number; body: unknown }>) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
    const { status = 200, body } = answers.length > 1 ? answers.shift()! : answers[0]!;
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const wireCard = {
  id: 'w1',
  orgId: 'org',
  createdBy: 'u1',
  factoryProjectId: 'fp-1',
  externalSource: {
    integrationId: 'github',
    type: 'issue',
    externalId: 'acme/app#7',
    url: 'https://github.com/acme/app/issues/7',
  },
  parentWorkItemId: null,
  title: 'Fix it',
  stages: ['backlog'],
  stageHistory: [],
  sessions: {},
  metadata: null,
  revision: 1,
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
};

describe('Factory resource', () => {
  const client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
  const urls = (fetchMock: ReturnType<typeof mockFetch>) => fetchMock.mock.calls.map(call => call[0]);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads under Factory's own routes by default and under a host's base path when given", async () => {
    const fetchMock = mockFetch({ body: { pending: [], running: [] } });
    await client.getFactory('fp 1').runQueue();
    await client.getFactory('fp-1', { basePath: '/v1/factory' }).runQueue();
    expect(urls(fetchMock)).toEqual([
      'http://localhost:4111/web/factory/projects/fp%201/run-queue',
      'http://localhost:4111/v1/factory/projects/fp-1/run-queue',
    ]);
  });

  it('asks for one board view with its parameters in one order, and reads its cards into the board shape', async () => {
    const fetchMock = mockFetch({
      body: { phases: [], boardTotal: 1, matchingTotal: 1, workItems: [{ ...wireCard, version: 'v1' }] },
    });
    const answer = await client.getFactory('fp-1').boardPhases(
      {
        board: 'work',
        sort: 'recent',
        q: 'crash',
        filters: { label: ['bug'], author: ['ana', 'bo'] },
        windows: { review: 100, build: 50 },
        item: 'w1',
      },
      { cards: true },
    );
    expect(urls(fetchMock)).toEqual([
      'http://localhost:4111/web/factory/projects/fp-1/boards/work/phases?sort=recent&q=crash&author=ana&author=bo&label=bug&window=build%3A50&window=review%3A100&item=w1&cards=true',
    ]);
    expect(answer.workItems?.[0]).toMatchObject({
      githubProjectId: 'fp-1',
      source: 'github-issue',
      sourceKey: 'acme/app#7',
      url: 'https://github.com/acme/app/issues/7',
      metadata: {},
      description: null,
      version: 'v1',
    });
  });

  it('never reads the whole project when a list asks for nothing', async () => {
    const fetchMock = mockFetch({ body: { workItems: [] } });
    expect(await client.getFactory('fp-1').listWorkItems({ workItemId: [] })).toEqual({ workItems: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers a move at once, as submitted, or as refused', async () => {
    const accepted = {
      status: 'accepted',
      transitionId: 't1',
      itemId: 'w1',
      revision: 2,
      stage: 'build',
      decisions: [],
    };
    const rejected = { status: 'rejected', transitionId: 't2', itemId: 'w1', code: 'stale_revision', reason: 'moved' };
    mockFetch(
      { body: { result: accepted } },
      { status: 202, body: { inputId: 'in-1' } },
      { status: 409, body: { result: rejected } },
    );
    const factory = client.getFactory('fp-1');
    const move = { board: 'work', stage: 'build', expectedRevision: 1, requestId: 'r', cause: 'drag' };
    expect(await factory.transitionWorkItem('w1', move)).toEqual(accepted);
    expect(await factory.transitionWorkItem('w1', move)).toEqual({ status: 'submitted', inputId: 'in-1' });
    expect(await factory.transitionWorkItem('w1', move)).toEqual(rejected);
  });

  it('throws a move the server failed without answering', async () => {
    mockFetch({ status: 500, body: { error: 'boom' } });
    await expect(
      client.getFactory('fp-1').transitionWorkItem('w1', {
        board: 'work',
        stage: 'build',
        expectedRevision: 1,
        requestId: 'r',
        cause: 'drag',
      }),
    ).rejects.toThrow(/boom/);
  });

  it("names the server's error when its message is empty", async () => {
    mockFetch({ status: 500, body: { message: '', error: 'boom' } });
    await expect(client.getFactory('fp-1').runQueue()).rejects.toThrow('boom');
  });

  it('sends a new card with its provenance in the server vocabulary', async () => {
    const fetchMock = mockFetch({ body: { workItem: wireCard } });
    await client.getFactory('fp-1').createWorkItem({
      source: 'github-issue',
      sourceKey: 'acme/app#7',
      url: 'https://github.com/acme/app/issues/7',
      title: 'Fix it',
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body).not.toHaveProperty('source');
    expect(body.externalSource).toMatchObject({ externalId: 'acme/app#7' });
  });

  it('pages decisions and acts on one', async () => {
    const fetchMock = mockFetch({ body: { decisions: [] } });
    const factory = client.getFactory('fp-1');
    await factory.decisions({ statuses: ['proposed', 'failed'], limit: 20 });
    await factory.actOnDecision('d/1', 'approve');
    expect(urls(fetchMock)).toEqual([
      'http://localhost:4111/web/factory/projects/fp-1/decisions?statuses=proposed%2Cfailed&limit=20',
      'http://localhost:4111/web/factory/projects/fp-1/decisions/d%2F1/approve',
    ]);
    expect(fetchMock.mock.calls[1]![1]!.method).toBe('POST');
  });

  it('patches and deletes cards outside the project path', async () => {
    const fetchMock = mockFetch({ body: { workItem: wireCard, ok: true } });
    const factory = client.getFactory('fp-1');
    await factory.updateWorkItem('w1', { title: 'Fixed' });
    await factory.deleteWorkItem('w1');
    expect(urls(fetchMock)).toEqual([
      'http://localhost:4111/web/factory/work-items/w1',
      'http://localhost:4111/web/factory/work-items/w1',
    ]);
  });

  it('pages audit events by actor and reads session activity', async () => {
    const fetchMock = mockFetch({ body: { events: [], actors: {} } });
    const factory = client.getFactory('fp-1');
    await factory.auditEvents({ actorIds: ['u1', 'u2'], before: 'c1', limit: 200 });
    await factory.sessionActivity();
    expect(urls(fetchMock)).toEqual([
      'http://localhost:4111/web/factory/projects/fp-1/audit?actorIds=u1%2Cu2&before=c1&limit=200',
      'http://localhost:4111/web/factory/projects/fp-1/session-activity',
    ]);
  });
  it('writes boards, intake rules and intake order, and reads what intake did', async () => {
    const fetchMock = mockFetch({ body: {} });
    const factory = client.getFactory('fp-1');
    await factory.createBoard({ key: 'bugs', name: 'Bugs', phases: [] } as never);
    await factory.resetBoard('work', 2);
    await factory.deleteBoard('bugs', 4);
    await factory.updateIntakeRoute('r 1', {} as never);
    await factory.deleteIntakeRoute('r1', 1);
    await factory.reorderIntakeRoutes({ routeIds: [] } as never);
    await factory.reroutePreview();
    await factory.setIntakeOrder({} as never);
    await factory.notRouted({ limit: 20, cursor: 'c1' });
    await factory.routeAgain('d1');
    await factory.intakeDryRun({} as never);
    const base = 'http://localhost:4111/web/factory/projects/fp-1';
    expect(urls(fetchMock)).toEqual([
      `${base}/boards`,
      `${base}/boards/work/reset`,
      `${base}/boards/bugs?expectedRevision=4`,
      `${base}/intake-routes/r%201`,
      `${base}/intake-routes/r1?expectedRevision=1`,
      `${base}/intake-routes/reorder`,
      `${base}/intake-routes/reroute`,
      `${base}/intake-order`,
      `${base}/intake/not-routed?limit=20&cursor=c1`,
      `${base}/intake/not-routed/d1/route-again`,
      `${base}/intake/dry-run`,
    ]);
    expect(fetchMock.mock.calls.map(call => call[1]?.method ?? 'GET')).toEqual([
      'POST',
      'POST',
      'DELETE',
      'PATCH',
      'DELETE',
      'POST',
      'GET',
      'PUT',
      'GET',
      'POST',
      'POST',
    ]);
  });

  it('refuses an audit page whose events lack targets', async () => {
    const event = { id: 'e1', actorId: 'u1', actorType: 'human', action: 'card.moved', metadata: {}, occurredAt: 'x' };
    mockFetch({ body: { events: [{ ...event, targets: [] }], actors: {} } }, { body: { events: [event], actors: {} } });
    const factory = client.getFactory('fp-1');
    await expect(factory.auditEvents()).resolves.toMatchObject({ events: [{ id: 'e1' }] });
    await expect(factory.auditEvents()).rejects.toThrow(/not a WireAuditPage/);
  });

  describe('when the server is older than the board loop', () => {
    const phase = (id: string) => ({ id, title: id, kind: 'resting' });

    it('gives Work and the retired Review board the loop that server ran by fixed phase ids', async () => {
      mockFetch({
        body: {
          boards: [
            { id: 'work', title: 'Work', initialPhase: 'triage', phases: ['triage', 'execute', 'done'].map(phase) },
            { id: 'review', title: 'Review', initialPhase: 'review', phases: ['review', 'done'].map(phase) },
            { id: 'custom', title: 'Custom', initialPhase: 'triage', phases: [phase('triage')] },
          ],
        },
      });

      const { boards } = await client.getFactory('fp-1').boardCatalog();

      expect(boards.map(board => board.flow)).toEqual([
        { triage: 'triage', build: 'execute', completed: 'done' },
        { pullRequestReview: 'review', completed: 'done' },
        undefined,
      ]);
    });

    it('keeps the loop a newer server sends', async () => {
      const flow = { triage: 'intake' };
      mockFetch({
        body: { boards: [{ id: 'work', title: 'Work', initialPhase: 'intake', phases: [phase('intake')], flow }] },
      });

      const { boards } = await client.getFactory('fp-1').boardCatalog();

      expect(boards[0]?.flow).toEqual(flow);
    });
  });

  it('reads the board catalog, one board and the intake routes, and saves a board', async () => {
    const fetchMock = mockFetch({ body: { boards: [] } }, { body: {} });
    const factory = client.getFactory('fp-1');
    await factory.boardCatalog();
    await factory.board('my board');
    await factory.intakeRoutes();
    await factory.replaceBoard('work', { name: 'Work', phases: [], expectedRevision: 3 });
    expect(urls(fetchMock)).toEqual([
      'http://localhost:4111/web/factory/projects/fp-1/boards',
      'http://localhost:4111/web/factory/projects/fp-1/boards/my%20board',
      'http://localhost:4111/web/factory/projects/fp-1/intake-routes',
      'http://localhost:4111/web/factory/projects/fp-1/boards/work',
    ]);
    expect(fetchMock.mock.calls[3]![1]).toMatchObject({ method: 'PATCH' });
  });

  describe('when Factory refuses a save', () => {
    it('keeps its error code and lists its conflicts as the reasons', async () => {
      mockFetch({
        status: 409,
        body: { error: 'code_behaviour_conflict', message: 'Conflicts', conflicts: ['Build must lead to Review.'] },
      });
      const refused = await client
        .getFactory('fp-1')
        .replaceBoard('work', { name: 'Work', phases: [], expectedRevision: 3 })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(FactoryRequestError);
      expect(refused).toMatchObject({ status: 409, code: 'code_behaviour_conflict', message: 'Conflicts' });
      expect((refused as FactoryRequestError).reasons).toBe('Build must lead to Review.');
    });
  });

  describe('when it reads a live stream', () => {
    const streamFetch = (frames: string) => {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(frames, { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    };
    const readAll = async <T>(stream: ReadableStream<T>) => {
      const values: T[] = [];
      for (const reader = stream.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) return values;
        values.push(value);
      }
    };

    it("reads the feed's frames as typed events, dropping its pings and a move it can't read", async () => {
      const fetchMock = streamFetch(
        [
          'event: feed\ndata: {}\n\n',
          ': ping\n\n',
          'event: move\ndata: {"inputId":"in-1","status":"accepted"}\n\n',
          'event: move\ndata: {"inputId":"in-2","status":"rejected","code":"blocked","reason":"Not yet."}\n\n',
          'event: move\ndata: {"inputId":"in-3","status":"rejected"}\n\n',
          'event: move\ndata: not json\n\n',
          'event: other\ndata: {}\n\n',
        ].join(''),
      );
      const events = await readAll(await client.getFactory('fp-1').feedEvents());
      expect(events).toEqual([
        { type: 'feed' },
        { type: 'move', answer: { inputId: 'in-1', status: 'accepted' } },
        { type: 'move', answer: { inputId: 'in-2', status: 'rejected', code: 'blocked', reason: 'Not yet.' } },
      ]);
      expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:4111/web/factory/projects/fp-1/feed-events');
    });

    it("reads the project's Knowledge changes, skipping pings and a change that isn't an object", async () => {
      const fetchMock = streamFetch(
        [
          ': ping\n\n',
          'event: change\ndata: [1]\n\n',
          'event: change\ndata: {"kind":"page","op":"update","pageId":"p1","at":"2026-12-04T00:00:00.000Z"}\n\n',
        ].join(''),
      );
      const changes = await readAll(await client.getFactory('fp-1').knowledgeChanges());
      expect(changes).toEqual([{ kind: 'page', op: 'update', pageId: 'p1', at: '2026-12-04T00:00:00.000Z' }]);
      expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:4111/web/factory/projects/fp-1/knowledge/events');
    });

    it('fails the Knowledge stream on a change that is not JSON', async () => {
      streamFetch('event: change\ndata: not json\n\n');
      await expect(readAll(await client.getFactory('fp-1').knowledgeChanges())).rejects.toThrow(SyntaxError);
    });

    describe('when the feed goes quiet', () => {
      const encoder = new TextEncoder();
      /** A feed the test writes to frame by frame, as a long-lived server stream arrives. */
      const liveFeed = () => {
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start: controller => void (source = controller) });
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(body, { status: 200 })),
        );
        return {
          send: (frame: string) => source.enqueue(encoder.encode(frame)),
          end: () => source.close(),
        };
      };

      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('fails with a Factory error when the server never answers within the idle timeout', async () => {
        vi.stubGlobal(
          'fetch',
          vi.fn((_url: string, init: RequestInit) => {
            const { promise, reject } = Promise.withResolvers<Response>();
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            return promise;
          }),
        );
        const opening = client.getFactory('fp-1').feedEvents({ idleTimeoutMs: 1_000 });
        opening.catch(() => {});

        await vi.advanceTimersByTimeAsync(1_000);

        await expect(opening).rejects.toThrow('1000 ms');
      });

      it('fails with a Factory error once nothing arrives for the idle timeout', async () => {
        liveFeed();
        const reader = (await client.getFactory('fp-1').feedEvents({ idleTimeoutMs: 1_000 })).getReader();
        const next = reader.read();
        next.catch(() => {});
        await vi.advanceTimersByTimeAsync(999);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(next).rejects.toMatchObject({
          name: 'FactoryRequestError',
          status: 0,
          message: 'The feed sent nothing, not even a ping, for 1000 ms.',
        });
      });

      it('stays open while pings keep arriving, and stops timing once the feed ends', async () => {
        const feed = liveFeed();
        const reader = (await client.getFactory('fp-1').feedEvents({ idleTimeoutMs: 1_000 })).getReader();
        const next = reader.read();
        for (let ping = 0; ping < 3; ping++) {
          await vi.advanceTimersByTimeAsync(800);
          feed.send(': ping\n\n');
        }
        await vi.advanceTimersByTimeAsync(800);
        feed.send('event: feed\ndata: {}\n\n');
        await expect(next).resolves.toEqual({ done: false, value: { type: 'feed' } });
        feed.end();
        await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
        expect(vi.getTimerCount()).toBe(0);
      });

      it('stops timing when the read is aborted', async () => {
        liveFeed();
        const controller = new AbortController();
        await client.getFactory('fp-1').feedEvents({ signal: controller.signal, idleTimeoutMs: 1_000 });
        expect(vi.getTimerCount()).toBe(1);
        controller.abort();
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it('rejects a refused stream with a Factory error', async () => {
      mockFetch({ status: 404, body: { error: 'not_found', message: 'No such project.' } });
      await expect(client.getFactory('fp-1').feedEvents()).rejects.toMatchObject({
        name: 'FactoryRequestError',
        status: 404,
        message: 'No such project.',
      });
    });
  });

  describe('when Factory does not answer', () => {
    it('rejects a write it never reached with a Factory error that says so', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        }),
      );
      const failed = await client
        .getFactory('fp-1')
        .resetBoard('work', 3)
        .catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(FactoryRequestError);
      expect(failed).toMatchObject({ status: 0, message: 'Factory could not be reached.', conflicts: [] });
      expect((failed as FactoryRequestError).reasons).toBe('Factory could not be reached.');
    });

    it('rejects an answer it cannot read with a Factory error that says so', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('<!doctype html><title>Sign in</title>', { status: 200 })),
      );
      const failed = await client
        .getFactory('fp-1')
        .createBoard({ key: 'ops', name: 'Ops', phases: [] })
        .catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(FactoryRequestError);
      expect(failed).toMatchObject({ status: 0, message: "Factory's answer could not be read.", conflicts: [] });
    });

    it('keeps a cancelled read a cancellation', async () => {
      const fetchMock = mockFetch({ body: { boards: [] } });
      const controller = new AbortController();
      controller.abort();
      const cancelled = await client
        .getFactory('fp-1')
        .boardCatalog({ signal: controller.signal })
        .catch((error: unknown) => error);
      expect(cancelled).not.toBeInstanceOf(FactoryRequestError);
      expect(cancelled).toMatchObject({ name: 'AbortError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
