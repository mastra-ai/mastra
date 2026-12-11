import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli, startPlatformApi } from '../platform/__fixtures__/platform-api.js';

let platform: Awaited<ReturnType<typeof startPlatformApi>>;
let cli: Awaited<ReturnType<typeof mastraCli>>;
let projectId: string;

beforeAll(async () => {
  platform = await startPlatformApi();
});
afterAll(() => platform.close());
afterEach(() => cli?.cleanup());

beforeEach(async () => {
  cli = await mastraCli(platform.url);
  projectId = (await cli.json<{ id: string }>(['projects', 'create', 'Research Bot'])).id;
  cli.env.MASTRA_PROJECT_ID = projectId;
}, 60_000);

describe('mastra gateway keys', () => {
  it('creates a capped key, changes it, reads its budget and revokes it', async () => {
    const created = await cli.run([
      'gateway',
      'keys',
      'create',
      'ci',
      '--region',
      'eu',
      '--model',
      'openai/gpt-5-mini',
      '--no-failover',
      '--spend-limit',
      '25',
      '--spend-reset',
      '7day',
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    const keyId = created.stdout.match(/\((gwk_\d+)\)/)![1]!;
    expect(created.stdout).toContain(`MASTRA_GATEWAY_API_KEY=mgk_live_secret_${keyId}`);
    expect(platform.gatewayKeys.get(keyId)).toMatchObject({
      projectId,
      label: 'ci',
      region: 'eu',
      allowedModels: ['openai/gpt-5-mini'],
      disableFailover: true,
      spendLimit: { limitUsd: '25', reset: { every: 7, unit: 'day' } },
    });
    expect(platform.gatewayKeys.get(keyId)).not.toHaveProperty('zeroDataRetention', true);

    const budget = await cli.json<{ remainingUsd: string }>(['gateway', 'keys', 'budget', keyId]);
    expect(budget.remainingUsd).toBe('23.75');

    const updated = await cli.json<{ label: string }>(['gateway', 'keys', 'update', keyId, '--label', 'ci-2']);
    expect(updated.label).toBe('ci-2');
    await cli.json(['gateway', 'keys', 'update', keyId, '--no-spend-limit']);
    expect(platform.gatewayKeys.get(keyId)).not.toHaveProperty('spendLimit');
    expect(await cli.json(['gateway', 'keys', 'budget', keyId])).toBeNull();

    await cli.json(['gateway', 'keys', 'revoke', keyId]);
    const keys = await cli.json<{ keyId: string; revoked: boolean }[]>(['gateway', 'keys', 'list']);
    expect(keys).toEqual([expect.objectContaining({ keyId, label: 'ci-2', revoked: true })]);
  }, 120_000);

  it('refuses a change to a key that moved on since the given revision', async () => {
    const { keyId } = await cli.json<{ keyId: string }>(['gateway', 'keys', 'create', 'ci']);
    const result = await cli.run([
      'gateway',
      'keys',
      'update',
      keyId,
      '--label',
      'x',
      '--expected-revision',
      'rev_old',
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Key changed since it was read');
    expect(platform.gatewayKeys.get(keyId)?.label).toBe('ci');
  }, 60_000);

  it('rejects a malformed spend cap before calling the Platform', async () => {
    const result = await cli.run(['gateway', 'keys', 'create', 'ci', '--spend-limit', '$25']);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('--spend-limit must be an amount in USD');
    expect([...platform.gatewayKeys.values()].filter(k => k.projectId === projectId)).toEqual([]);
  }, 60_000);
});

describe('mastra gateway models and usage', () => {
  it('lists models, optionally by region', async () => {
    const all = await cli.json<{ id: string }[]>(['gateway', 'models']);
    const eu = await cli.json<{ id: string }[]>(['gateway', 'models', '--region', 'eu']);
    expect(all.map(m => m.id)).toEqual(['openai/gpt-5-mini', 'anthropic/claude-sonnet-4-5']);
    expect(eu.map(m => m.id)).toEqual(['openai/gpt-5-mini']);
  }, 60_000);

  it("reports only this project's usage, by model, key, and attempts", async () => {
    const at = new Date().toISOString();
    platform.gatewayCalls.push(
      { projectId, keyId: 'gwk_a', model: 'openai/gpt-5-mini', at, tokens: 10 },
      { projectId, keyId: 'gwk_b', model: 'openai/gpt-5-mini', at, tokens: 20 },
      { projectId, keyId: 'gwk_a', model: 'anthropic/claude-sonnet-4-5', at, tokens: 5 },
      { projectId: 'proj_other', keyId: 'gwk_z', model: 'openai/gpt-5-mini', at, tokens: 99 },
    );

    const total = await cli.json<{ requests: number }[]>(['gateway', 'usage']);
    expect(total).toEqual([expect.objectContaining({ dimension: null, requests: 3 })]);

    const byModel = await cli.json<{ dimension: string; requests: number }[]>([
      'gateway',
      'usage',
      '--group-by',
      'model',
    ]);
    expect(Object.fromEntries(byModel.map(row => [row.dimension, row.requests]))).toEqual({
      'openai/gpt-5-mini': 2,
      'anthropic/claude-sonnet-4-5': 1,
    });

    const byKey = await cli.json<{ requests: number }[]>(['gateway', 'usage', '--key', 'gwk_a']);
    expect(byKey[0]?.requests).toBe(2);

    const attempts = await cli.json<{ inputTokens: { sum: number } }[]>([
      'gateway',
      'usage',
      '--attempts',
      '--model',
      'openai/gpt-5-mini',
    ]);
    expect(attempts[0]?.inputTokens.sum).toBe(30);

    const old = await cli.json<unknown[]>(['gateway', 'usage', '--from', '2020-01-01', '--to', '2020-01-02']);
    expect(old).toEqual([]);
  }, 120_000);
});
