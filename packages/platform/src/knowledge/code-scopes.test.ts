import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import {
  KnowledgeScopeDeclarationConflictError,
  KnowledgeScopeDeclarationForbiddenError,
  KnowledgeScopeDeclarationUnsupportedError,
  PlatformKnowledge,
} from './index';
import type { PlatformKnowledgeOptions } from './index';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function readBody(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text;
}

type Reply = { status?: number; body: unknown };

/** A fake Knowledge service; every operation it was sent is recorded in order. */
async function service(handle: (operation: string, input: any) => Reply | Promise<Reply>) {
  const calls: Array<{ operation: string; input: any }> = [];
  const server = createServer(async (req, res) => {
    const operation = /\/operations\/([^/?]+)/.exec(req.url ?? '')?.[1] ?? '';
    const { input } = JSON.parse((await readBody(req)) || '{}');
    calls.push({ operation, input });
    const { status = 200, body } = await handle(operation, input);
    res.writeHead(status, { 'content-type': status === 200 ? 'application/json' : 'application/problem+json' });
    res.end(JSON.stringify(status === 200 ? { result: body } : body));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const connect = async (options: Partial<PlatformKnowledgeOptions> = {}) =>
    new PlatformKnowledge({
      apiUrl: `http://127.0.0.1:${address.port}`,
      instanceId: 'instance',
      accessToken: 'token',
      ...options,
    }).getStorage();
  return { calls, connect };
}

const scopes = {
  'docs:$orgId': { access: [{ principal: 'self', role: 'editor' as const }] },
};
const codeScopes = { app: 'support-app', declarations: scopes };
const served = { configVersion: 3, scopes };
const page = { id: 'p1' };

function answer(operation: string): Reply {
  if (operation === 'declareScopes') return { body: served };
  if (operation === 'getPage') return { body: page };
  if (operation === 'getScopeDeclarations') return { body: scopes };
  return { status: 500, body: { detail: `unexpected ${operation}` } };
}

const operations = (calls: Array<{ operation: string }>) => calls.map(call => call.operation);

describe('scopes declared in code through PlatformKnowledge', () => {
  it('declares the scopes once, before the first call that depends on them', async () => {
    const { calls, connect } = await service(answer);
    const storage = await connect({ codeScopes });

    await Promise.all([storage.getPage({ id: 'p1', read: 'all' }), storage.getScopeDeclarations()]);
    await storage.getPage({ id: 'p1', read: 'all' });

    expect(operations(calls)[0]).toBe('declareScopes');
    expect(operations(calls).filter(operation => operation === 'declareScopes')).toHaveLength(1);
    expect(calls[0]!.input).toEqual({ source: 'support-app', scopes });
  });

  it('sends nothing extra when the app declares no scopes', async () => {
    const { calls, connect } = await service(answer);
    const storage = await connect();

    await storage.getPage({ id: 'p1', read: 'all' });

    expect(operations(calls)).toEqual(['getPage']);
  });

  it('declares again from a new client, as after a restart or reload', async () => {
    const { calls, connect } = await service(answer);

    await (await connect({ codeScopes })).getPage({ id: 'p1', read: 'all' });
    await (await connect({ codeScopes })).getPage({ id: 'p1', read: 'all' });

    expect(operations(calls)).toEqual(['declareScopes', 'getPage', 'declareScopes', 'getPage']);
  });

  it('sends the version an explicit update was written against', async () => {
    const { calls, connect } = await service(answer);
    const storage = await connect({ codeScopes: { ...codeScopes, expectedVersion: 3 } });

    await storage.getPage({ id: 'p1', read: 'all' });

    expect(calls[0]).toEqual({
      operation: 'declareScopes',
      input: { source: 'support-app', scopes, expectedVersion: 3 },
    });
  });

  it('refuses every dependent call with a typed conflict, without sending them', async () => {
    const conflict = {
      type: 'conflict',
      title: 'Conflict',
      status: 409,
      name: 'KnowledgeScopeDeclarationConflictError',
      detail: 'Scope declarations conflict with the instance',
      configVersion: 7,
      conflicts: [
        { key: 'docs:$orgId', reason: 'changed' },
        { key: 'team:$orgId', reason: 'manual' },
      ],
    };
    const { calls, connect } = await service(operation =>
      operation === 'declareScopes' ? { status: 409, body: conflict } : answer(operation),
    );
    const storage = await connect({ codeScopes });

    const first = await storage.getPage({ id: 'p1', read: 'all' }).catch((error: unknown) => error);
    const second = await storage.getScopeDeclarations().catch((error: unknown) => error);

    expect(first).toBeInstanceOf(KnowledgeScopeDeclarationConflictError);
    expect(first).toMatchObject({
      name: 'KnowledgeScopeDeclarationConflictError',
      configVersion: 7,
      conflicts: conflict.conflicts,
    });
    expect((first as Error).message).toContain('codeScopes.expectedVersion` to 7');
    expect((first as Error).message).toContain('team:$orgId');
    expect(second).toBe(first);
    expect(operations(calls)).toEqual(['declareScopes']);
  });

  it('refuses dependent calls when the token may not change scopes', async () => {
    const { calls, connect } = await service(operation =>
      operation === 'declareScopes'
        ? {
            status: 403,
            body: {
              type: 'authorization_error',
              title: 'Forbidden',
              status: 403,
              detail: 'Missing org:settings:manage',
            },
          }
        : answer(operation),
    );
    const storage = await connect({ codeScopes });

    const error = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KnowledgeScopeDeclarationForbiddenError);
    expect((error as Error).message).toContain('org:settings:manage');
    expect(operations(calls)).toEqual(['declareScopes']);
  });

  it('refuses dependent calls on a service that cannot store declared scopes', async () => {
    const { calls, connect } = await service(operation =>
      operation === 'declareScopes'
        ? { status: 404, body: { title: 'Not Found', detail: 'Knowledge operation not found' } }
        : answer(operation),
    );
    const storage = await connect({ codeScopes });

    await expect(storage.getPage({ id: 'p1', read: 'all' })).rejects.toBeInstanceOf(
      KnowledgeScopeDeclarationUnsupportedError,
    );
    await expect(storage.getPage({ id: 'p1', read: 'all' })).rejects.toBeInstanceOf(
      KnowledgeScopeDeclarationUnsupportedError,
    );
    expect(operations(calls)).toEqual(['declareScopes']);
  });

  it('tries the declaration again after a failure that may pass', async () => {
    let failures = 1;
    const { calls, connect } = await service(operation => {
      if (operation === 'declareScopes' && failures-- > 0) return { status: 503, body: { detail: 'Unavailable' } };
      return answer(operation);
    });
    const storage = await connect({ codeScopes });

    await expect(storage.getPage({ id: 'p1', read: 'all' })).rejects.toThrow('Unavailable');
    await expect(storage.getPage({ id: 'p1', read: 'all' })).resolves.toEqual(page);

    expect(operations(calls)).toEqual(['declareScopes', 'declareScopes', 'getPage']);
  });

  it('sends every declared scope, not only the ones that changed', async () => {
    const { calls, connect } = await service(answer);
    const declarations = { ...scopes, 'team:$teamId': { exclusive: true as const, access: [] }, 'notes:$noteId': {} };
    const storage = await connect({ codeScopes: { app: 'support-app', declarations, expectedVersion: 3 } });

    await storage.getPage({ id: 'p1', read: 'all' });

    expect(calls[0]!.input).toEqual({ source: 'support-app', scopes: declarations, expectedVersion: 3 });
  });

  it('says how to retry an explicit update that was written against an old version', async () => {
    const { connect } = await service(operation =>
      operation === 'declareScopes'
        ? {
            status: 409,
            body: {
              name: 'KnowledgeScopeDeclarationConflictError',
              detail: 'Scope declarations conflict',
              configVersion: 9,
              conflicts: [{ key: 'docs:$orgId', reason: 'stale-version' }],
            },
          }
        : answer(operation),
    );
    const storage = await connect({ codeScopes: { ...codeScopes, expectedVersion: 3 } });

    const error = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KnowledgeScopeDeclarationConflictError);
    expect(error).toMatchObject({ configVersion: 9, conflicts: [{ key: 'docs:$orgId', reason: 'stale-version' }] });
    expect((error as Error).message).toContain('codeScopes.expectedVersion` to 9');
  });

  describe('explains how to add a new scope next to an update', () => {
    const refusal = async (status: number, body: Record<string, unknown>) => {
      const { connect } = await service(operation =>
        operation === 'declareScopes' ? { status, body } : answer(operation),
      );
      const storage = await connect({ codeScopes: { ...codeScopes, expectedVersion: 3 } });
      return ((await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e)) as Error).message;
    };
    const conflict = (reason: string) => ({
      name: 'KnowledgeScopeDeclarationConflictError',
      detail: 'Scope declarations conflict.',
      configVersion: 9,
      conflicts: [{ key: 'docs:$orgId', reason }],
    });

    it('when the instance does not have the scope yet', async () => {
      const message = await refusal(409, conflict('not-code-owned'));

      expect(message).toContain('"docs:$orgId" is new');
      expect(message).toContain('without `codeScopes.expectedVersion`');
      expect(message).not.toContain('managed in Platform');
    });

    it('when the version is also outdated', async () => {
      const message = await refusal(409, conflict('stale-version'));

      expect(message).toContain('codeScopes.expectedVersion` to 9');
      expect(message).toContain('without `codeScopes.expectedVersion`');
    });

    it("without doubling the full stop after the service's own words", async () => {
      expect(await refusal(409, conflict('changed'))).not.toContain('..');
      expect(await refusal(403, { detail: 'Declaring scopes requires an organization API key.' })).not.toContain('..');
    });
  });

  describe('with empty declarations, which drop every scope the app declared', () => {
    const none = { app: 'support-app', declarations: {} };

    it('sends the empty set once, before the first call that depends on it', async () => {
      const { calls, connect } = await service(answer);
      const storage = await connect({ codeScopes: none });

      await Promise.all([storage.getPage({ id: 'p1', read: 'all' }), storage.getScopeDeclarations()]);
      await storage.getPage({ id: 'p1', read: 'all' });

      expect(calls[0]).toEqual({ operation: 'declareScopes', input: { source: 'support-app', scopes: {} } });
      expect(operations(calls).filter(operation => operation === 'declareScopes')).toHaveLength(1);
    });

    it('sends the scopes it was created with when the object is emptied later', async () => {
      const { calls, connect } = await service(answer);
      const declarations: Record<string, object> = { ...scopes };
      const storage = await connect({ codeScopes: { app: 'support-app', declarations } });

      delete declarations['docs:$orgId'];
      await storage.getPage({ id: 'p1', read: 'all' });

      expect(calls[0]!.input).toEqual({ source: 'support-app', scopes });
    });

    it('sends nothing when `codeScopes` is undefined', async () => {
      const { calls, connect } = await service(answer);
      const storage = await connect({ codeScopes: undefined });

      await storage.getPage({ id: 'p1', read: 'all' });

      expect(operations(calls)).toEqual(['getPage']);
    });

    it('sends the expected version', async () => {
      const { calls, connect } = await service(answer);
      const storage = await connect({ codeScopes: { ...none, expectedVersion: 3 } });

      await storage.getPage({ id: 'p1', read: 'all' });

      expect(calls[0]!.input).toEqual({ source: 'support-app', scopes: {}, expectedVersion: 3 });
    });

    it('refuses every dependent call with a typed conflict', async () => {
      const { calls, connect } = await service(operation =>
        operation === 'declareScopes'
          ? {
              status: 409,
              body: { name: 'KnowledgeScopeDeclarationConflictError', configVersion: 9, conflicts: [] },
            }
          : answer(operation),
      );
      const storage = await connect({ codeScopes: { ...none, expectedVersion: 3 } });

      const first = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);
      const second = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);

      expect(first).toBeInstanceOf(KnowledgeScopeDeclarationConflictError);
      expect(first).toMatchObject({ configVersion: 9, conflicts: [] });
      expect(second).toBe(first);
      expect(operations(calls)).toEqual(['declareScopes']);
    });

    it('says that an older service cannot drop the last scope, and asks it only once', async () => {
      const { calls, connect } = await service(operation =>
        operation === 'declareScopes'
          ? { status: 400, body: { title: 'Bad Request', detail: 'Supply source, scopes and an expectedVersion.' } }
          : answer(operation),
      );
      const storage = await connect({ codeScopes: none });

      const first = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);
      const second = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);

      expect(first).toBeInstanceOf(KnowledgeScopeDeclarationUnsupportedError);
      expect((first as Error).message).toContain('empty `codeScopes.declarations`');
      expect((first as Error).message).toContain('Supply source, scopes and an expectedVersion');
      expect((first as Error).message).toContain('No scopes were released');
      expect(second).toBe(first);
      expect(operations(calls)).toEqual(['declareScopes']);
    });
  });

  it('keeps the service error for other declarations it calls invalid', async () => {
    const { connect } = await service(operation =>
      operation === 'declareScopes' ? { status: 400, body: { detail: 'Invalid scope key' } } : answer(operation),
    );
    const storage = await connect({ codeScopes });

    const error = await storage.getPage({ id: 'p1', read: 'all' }).catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(KnowledgeScopeDeclarationUnsupportedError);
    expect((error as Error).message).toBe('Invalid scope key');
  });

  describe('refuses before any call', () => {
    const create = (value: unknown, options: Partial<PlatformKnowledgeOptions> = { accessToken: 'token' }) =>
      new PlatformKnowledge({
        apiUrl: 'http://127.0.0.1:1',
        instanceId: 'instance',
        ...options,
        codeScopes: value as PlatformKnowledgeOptions['codeScopes'],
      });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['blank', '  '],
      ['not a string', 7],
      ['with a space', 'support app'],
      ['starting with a dash', '-support'],
      ['over 64 characters', 'a'.repeat(65)],
    ])('an app name that is %s', (_name, app) => {
      expect(() => create({ app, declarations: scopes })).toThrow(/`codeScopes\.app`/);
      expect(() => create({ app, declarations: {} })).toThrow(/`codeScopes\.app`/);
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['a list', ['docs:$orgId']],
      ['a promise', Promise.resolve(scopes)],
      ['a set', new Set(['docs:$orgId'])],
      ['a class instance', new (class Declarations {})()],
    ])('declarations that are %s', (_name, declarations) => {
      expect(() => create({ app: 'support-app', declarations })).toThrow(/`codeScopes\.declarations`/);
    });

    it.each([
      ['undefined', { 'team:$teamId': undefined }],
      ['undefined next to a good one', { ...scopes, 'team:$teamId': undefined }],
      ['null', { 'team:$teamId': null }],
      ['a list', { 'team:$teamId': [] }],
      ['a promise', { 'team:$teamId': Promise.resolve({}) }],
    ])('a declaration that is %s, naming its key', (_name, declarations) => {
      expect(() => create({ app: 'support-app', declarations })).toThrow(/`codeScopes\.declarations`.*"team:\$teamId"/);
    });

    it.each([
      ['negative', -1],
      ['fractional', 1.5],
      ['null', null],
    ])('an expected version that is %s', (_name, expectedVersion) => {
      expect(() => create({ ...codeScopes, expectedVersion })).toThrow(/`codeScopes\.expectedVersion`/);
    });

    it('declarations with an app token', () => {
      expect(() => create(codeScopes, { appToken: 'mkt_token' })).toThrow('codeScopes');
    });

    it('takes app names up to 64 characters', () => {
      expect(() => create({ app: 'a'.repeat(64), declarations: scopes })).not.toThrow();
      expect(() => create({ app: 'Support_app.v2-eu', declarations: scopes })).not.toThrow();
    });
  });

  it('requires the app name and declarations in the type', () => {
    // @ts-expect-error the service needs to know which app declares the scopes
    const unnamed: PlatformKnowledgeOptions = { codeScopes: { declarations: scopes } };
    // @ts-expect-error an app name alone declares nothing
    const empty: PlatformKnowledgeOptions = { codeScopes: { app: 'support-app' } };
    expect([unnamed, empty]).toHaveLength(2);
  });

  it('keeps `scopes` for narrowing an app token', () => {
    expect(
      () =>
        new PlatformKnowledge({
          apiUrl: 'http://127.0.0.1:1',
          instanceId: 'instance',
          accessToken: 'token',
          // @ts-expect-error declarations go in codeScopes
          scopes,
        }),
    ).toThrow('Pass scopes as an array with appToken');
  });
});
