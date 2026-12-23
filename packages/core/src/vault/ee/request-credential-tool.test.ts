import { describe, expect, it } from 'vitest';
import { Agent } from '../../agent';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '../../agent/__tests__/mock-model';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, requestCredentialTool, Vault } from './index';

const SECRET = 'form-secret-90125';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const as = (id: string) => {
  const rc = new RequestContext();
  rc.set(MASTRA_NORMALIZED_USER_KEY, { id });
  return rc;
};

async function setup({ withVault = true } = {}) {
  const storage = new InMemoryStore();
  await storage.init();
  const vault = new Vault({
    storage: (await storage.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    onAudit: () => {},
  });
  const prompts: unknown[] = [];
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      const first = calls++ === 0;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `id-${calls}`, modelId: 'mock', timestamp: new Date(0) },
          ...(first
            ? [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'call-1',
                  toolName: 'request_credential',
                  input: JSON.stringify({
                    label: 'Acme login',
                    hosts: ['api.acme.com'],
                    fields: [{ name: 'username', secret: false }, { name: 'password' }],
                  }),
                },
                { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
              ]
            : [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'done' },
                { type: 'text-end' as const, id: 't' },
                { type: 'finish' as const, finishReason: 'stop' as const, usage },
              ]),
        ]),
      };
    },
  });
  const agent = new Agent({
    id: 'helper',
    name: 'helper',
    instructions: 'help',
    model,
    memory: new MockMemory({ storage }),
    tools: { request_credential: requestCredentialTool },
  });
  new Mastra({ agents: { agent }, ...(withVault && { vault }), storage, logger: false });

  const start = async (requestContext: RequestContext) => {
    const stream = await agent.stream('log in', { requestContext, memory: { thread: 't1', resource: 'r1' } });
    let suspended: any;
    const results: any[] = [];
    const errors: any[] = [];
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'tool-call-suspended') suspended = chunk.payload;
      if (chunk.type === 'tool-result') results.push(chunk.payload.result);
      if (chunk.type === 'tool-error') errors.push(chunk.payload.error);
    }
    return { runId: stream.runId, suspended, results, errors };
  };
  const resume = async (runId: string, data: unknown, requestContext: RequestContext) => {
    const stream = await agent.resumeStream(data as any, { runId, toolCallId: 'call-1', requestContext });
    const chunks: any[] = [];
    for await (const chunk of stream.fullStream) chunks.push(chunk);
    return { chunks, result: chunks.find(c => c.type === 'tool-result')?.payload.result };
  };
  return { storage, vault, prompts, start, resume };
}

const values = { username: 'ada', password: SECRET };

describe('request_credential', () => {
  it('suspends with a form, then resumes with a reference and never the value', async () => {
    const t = await setup();
    const { runId, suspended } = await t.start(as('u1'));
    expect(suspended.suspendPayload).toMatchObject({
      type: 'vault_credential_request',
      label: 'Acme login',
      hosts: ['api.acme.com'],
      agentId: 'helper',
      fields: [
        { name: 'username', secret: false },
        { name: 'password', secret: true },
      ],
    });
    const { ticket } = suspended.suspendPayload;
    const { id: grantId } = await t.vault.requests.submit({ ticket, requestContext: as('u1'), values });
    const workflows = (await t.storage.getStore('workflows'))!;
    const suspendedRuns = JSON.stringify(await workflows.listWorkflowRuns());
    expect(suspendedRuns).toContain(ticket);

    // A host that wrongly sends the values here too is refused before anything is stored, and can retry.
    const writes: string[] = [];
    for (const method of ['persistWorkflowSnapshot', 'updateWorkflowState', 'updateWorkflowResults'] as const) {
      const write = (workflows as any)[method].bind(workflows);
      (workflows as any)[method] = (args: unknown) => {
        writes.push(JSON.stringify(args));
        return write(args);
      };
    }
    const refused = await t.resume(runId, { ticket, values }, as('u1')).catch(error => error);
    expect(refused).toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
    expect(`${refused.stack}${JSON.stringify(refused)}`).not.toContain(SECRET);
    expect(writes.join()).not.toContain(SECRET);

    const { chunks, result } = await t.resume(runId, { ticket }, as('u1'));
    expect(writes.join()).toContain('resumeClaimIntent');
    expect(result).toEqual({
      status: 'fulfilled',
      ref: grantId,
      fields: ['username', 'password'],
      hosts: ['api.acme.com'],
    });

    const memory = (await t.storage.getStore('memory'))!;
    const messages = JSON.stringify(await memory.listMessages({ threadId: 't1' }));
    expect(messages).toContain(grantId);
    expect(JSON.stringify(t.prompts)).toContain(grantId);
    for (const seen of [
      suspendedRuns,
      messages,
      JSON.stringify(t.prompts),
      JSON.stringify(chunks),
      JSON.stringify(await workflows.listWorkflowRuns()),
    ])
      expect(seen).not.toContain(SECRET);
  });

  it('does not return a reference when resumed before the user submits', async () => {
    const t = await setup();
    const { runId, suspended } = await t.start(as('u1'));
    const { result } = await t.resume(runId, { ticket: suspended.suspendPayload.ticket }, as('u1'));
    expect(result).toEqual({ status: 'unanswered', message: 'Credential request is unanswered' });
  });

  it('reports a declined request', async () => {
    const t = await setup();
    const { runId, suspended } = await t.start(as('u1'));
    const { ticket } = suspended.suspendPayload;
    expect((await t.resume(runId, { ticket, declined: true }, as('u1'))).result.status).toBe('declined');
  });

  it('refuses a resume by another user', async () => {
    const t = await setup();
    const { runId, suspended } = await t.start(as('u1'));
    const { ticket } = suspended.suspendPayload;
    await t.vault.requests.submit({ ticket, requestContext: as('u1'), values });
    const { result } = await t.resume(runId, { ticket }, as('u2'));
    expect(result).toEqual({ status: 'unavailable', message: 'Credential request not found' });
  });

  it("refuses a fulfilled request from a different tool call, even the same user's", async () => {
    const t = await setup();
    const { runId } = await t.start(as('u1'));
    const other = await t.vault.requests.create(
      { orgId: 'default', principal: { userId: 'u1', agentId: 'helper' } },
      { label: 'Other', hosts: ['other.com'], fields: [{ name: 'key' }], toolCallId: 'call-2' },
    );
    await t.vault.requests.submit({ ticket: other.ticket, requestContext: as('u1'), values: { key: SECRET } });
    const { result } = await t.resume(runId, { ticket: other.ticket }, as('u1'));
    expect(result).toEqual({ status: 'unavailable', message: 'Credential request not found' });
  });

  it('does not suspend without a signed-in user', async () => {
    const t = await setup();
    const { suspended, results } = await t.start(new RequestContext());
    expect(suspended).toBeUndefined();
    expect(results[0]).toMatchObject({ status: 'unavailable' });
  });

  it('fails the tool call when Mastra has no Vault', async () => {
    const t = await setup({ withVault: false });
    const { suspended, results, errors } = await t.start(as('u1'));
    expect(suspended).toBeUndefined();
    expect(results).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0]?.message ?? errors[0])).toContain('request_credential needs a Vault');
  });
});
