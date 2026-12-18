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
    const storage = await connect({ scopes });

    await Promise.all([storage.getPage({ id: 'p1', read: 'all' }), storage.getScopeDeclarations()]);
    await storage.getPage({ id: 'p1', read: 'all' });

    expect(operations(calls)[0]).toBe('declareScopes');
    expect(operations(calls).filter(operation => operation === 'declareScopes')).toHaveLength(1);
    expect(calls[0]!.input).toEqual({ scopes });
  });

  it('sends nothing extra when the app declares no scopes', async () => {
    const { calls, connect } = await service(answer);
    const storage = await connect();

    await storage.getPage({ id: 'p1', read: 'all' });

    expect(operations(calls)).toEqual(['getPage']);
  });

  it('declares again from a new client, as after a restart or reload', async () => {
    const { calls, connect } = await service(answer);

    await (await connect({ scopes })).getPage({ id: 'p1', read: 'all' });
    await (await connect({ scopes })).getPage({ id: 'p1', read: 'all' });

    expect(operations(calls)).toEqual(['declareScopes', 'getPage', 'declareScopes', 'getPage']);
  });

  it('sends the version an explicit update was written against', async () => {
    const { calls, connect } = await service(answer);
    const storage = await connect({ scopes, updateScopes: { expectedVersion: 3 } });

    await storage.getPage({ id: 'p1', read: 'all' });

    expect(calls[0]).toEqual({ operation: 'declareScopes', input: { scopes, expectedVersion: 3 } });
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
    const storage = await connect({ scopes });

    const first = await storage.getPage({ id: 'p1', read: 'all' }).catch((error: unknown) => error);
    const second = await storage.getScopeDeclarations().catch((error: unknown) => error);

    expect(first).toBeInstanceOf(KnowledgeScopeDeclarationConflictError);
    expect(first).toMatchObject({
      name: 'KnowledgeScopeDeclarationConflictError',
      configVersion: 7,
      conflicts: conflict.conflicts,
    });
    expect((first as Error).message).toContain('updateScopes: { expectedVersion: 7 }');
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
    const storage = await connect({ scopes });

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
    const storage = await connect({ scopes });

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
    const storage = await connect({ scopes });

    await expect(storage.getPage({ id: 'p1', read: 'all' })).rejects.toThrow('Unavailable');
    await expect(storage.getPage({ id: 'p1', read: 'all' })).resolves.toEqual(page);

    expect(operations(calls)).toEqual(['declareScopes', 'declareScopes', 'getPage']);
  });

  it('takes an explicit update only with scopes to update', () => {
    expect(
      () =>
        new PlatformKnowledge({
          apiUrl: 'http://127.0.0.1:1',
          instanceId: 'instance',
          accessToken: 'token',
          updateScopes: { expectedVersion: 3 },
        }),
    ).toThrow(TypeError);
  });
});
