import { Agent, MessageList } from '@mastra/core/agent';
import { isProcessorWorkflow } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore, KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformKnowledge, encodeKnowledgeTransport } from './index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const options = { instanceId: 'scope-test', appToken: 'mkt_synthetic', apiUrl: 'http://localhost' };
it('sends app-token calls only through the scoped endpoint and refuses raw storage', async () => {
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', 'owner');
  const send = vi.fn(async () => new Response(encodeKnowledgeTransport({ result: { mode: 'keyword', hits: [] } })));
  vi.stubGlobal('fetch', send);
  const k = new PlatformKnowledge(options);
  await expect(k.getStorage()).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  await expect(k.searchPages({ query: 'acts', read: 'all' })).resolves.toEqual([]);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    'http://localhost/v1/knowledge/scope-test/app/operations/searchPagesHybrid',
    expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer mkt_synthetic' }) }),
  );
});
it('delivers only the app token’s pins to an opted-in agent sharing a request context', async () => {
  const requestContext = new RequestContext();
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('http://localhost/v1/knowledge/scope-test/app/operations/getPinnedContext');
    expect(init.body).toBe(encodeKnowledgeTransport({ input: { read: true } }));
    const token = new Headers(init.headers).get('authorization');
    const result = token === 'Bearer mkt_synthetic' ? [{ id: 'guide', text: 'Support rules' }] : [];
    return new Response(encodeKnowledgeTransport({ result }));
  });
  vi.stubGlobal('fetch', send);
  async function signal(knowledge: PlatformKnowledge, stepNumber: number) {
    const agent = new Agent({
      id: 'app',
      name: 'app',
      instructions: 'Help',
      model: 'openai/gpt-4o-mini',
      memory: new Memory({ storage: new InMemoryStore({ id: 'app' }) }),
      knowledge,
    });
    const processors = await agent.listInputProcessors(requestContext);
    const pins = processors
      .flatMap(p => (isProcessorWorkflow(p) ? (p.__stateSignalProcessors ?? []) : [p]))
      .find(p => p.id === 'knowledge');
    return pins?.computeStateSignal?.({
      requestContext,
      stepNumber,
      threadId: 'thread',
      resourceId: 'user',
      contextWindow: { hasSnapshot: false },
      deltasSinceSnapshot: [],
      activeStateSignals: [],
      steps: [],
      state: {},
      messages: [],
      messageList: new MessageList(),
      retryCount: 0,
      abort(reason) {
        throw new Error(reason);
      },
    });
  }
  expect(await signal(new PlatformKnowledge(options), 0)).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
  const enabled = new PlatformKnowledge({ ...options, pinnedContext: true });
  expect(enabled.createTools({ write: true })).not.toHaveProperty('knowledge_pin');
  expect((await signal(enabled, 0))?.contents).toContain('Support rules');
  const other = new PlatformKnowledge({ ...options, appToken: 'mkt_other', pinnedContext: true });
  expect(await signal(other, 1)).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
  expect(new Headers(send.mock.calls[1]![1].headers).get('authorization')).toBe('Bearer mkt_other');
});

it('never downgrades an explicit missing app token to an owner credential', () => {
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', 'owner');
  expect(() => new PlatformKnowledge({ ...options, appToken: undefined })).toThrow(/appToken/);
  expect(() => new PlatformKnowledge({ ...options, accessToken: 'owner' })).toThrow(/appToken/);
});

it('snapshots concrete run scopes and requires a narrowing-aware endpoint on every operation', async () => {
  const scopes = ['client:acme:matter-1'];
  const send = vi.fn(
    async (url: string) =>
      new Response(
        encodeKnowledgeTransport({ result: url.endsWith('searchPagesHybrid') ? { mode: 'hybrid', hits: [] } : null }),
      ),
  );
  vi.stubGlobal('fetch', send);
  const client = new PlatformKnowledge({ ...options, scopes });
  scopes.push('client:acmecorp:matter-1');
  const input = { query: 'rules', read: 'all' as const };
  await client.searchPages(input);
  await client.getPage({ id: 'a', read: 'all' });
  expect(send).toHaveBeenCalledTimes(2);
  for (const [operation, args] of [
    ['searchPagesHybrid', input],
    ['getPage', { id: 'a', read: 'all' }],
  ] as const) {
    expect(send).toHaveBeenCalledWith(
      `http://localhost/v1/knowledge/scope-test/app/operations/scoped.${operation}`,
      expect.objectContaining({
        body: encodeKnowledgeTransport({ input: { scopes: ['client:acme:matter-1'], input: args } }),
      }),
    );
  }
  expect(() => new PlatformKnowledge({ instanceId: options.instanceId, accessToken: 'host', scopes: [] })).toThrow(
    /appToken/,
  );
});
