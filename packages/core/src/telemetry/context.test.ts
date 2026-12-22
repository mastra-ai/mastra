import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerTelemetryContext } from './context';
import { resetTelemetryIdentityForTests } from './identity';
import { hashTelemetryValue } from './posthog';

const platformProjectId = '550e8400-e29b-41d4-a716-446655440000';
const forwardedId = 'mastra-11111111-2222-4333-8444-555555555555';

let home: string;

describe('getServerTelemetryContext', () => {
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'mastra-context-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('MASTRA_PROJECT_ID', '');
    vi.stubEnv('MASTRA_PROJECT_ROOT', '');
    vi.stubEnv('MASTRA_CLI_DISTINCT_ID', '');
    vi.stubEnv('MASTRA_TELEMETRY_COMMAND', '');
    vi.stubEnv('NODE_ENV', '');
    resetTelemetryIdentityForTests();
  });

  afterEach(() => {
    resetTelemetryIdentityForTests();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('derives context from server telemetry environment variables', () => {
    vi.stubEnv('MASTRA_PROJECT_ROOT', '/tmp/mastra-project');
    vi.stubEnv('MASTRA_CLI_DISTINCT_ID', forwardedId);
    vi.stubEnv('MASTRA_TELEMETRY_COMMAND', 'dev');
    vi.stubEnv('NODE_ENV', 'test');

    expect(getServerTelemetryContext()).toEqual({
      projectId: hashTelemetryValue('/tmp/mastra-project').slice(0, 16),
      projectId2: undefined,
      distinctId: forwardedId,
      command: 'dev',
      nodeEnv: 'test',
    });
  });

  it('uses cwd and default runtime values when telemetry environment variables are unset', () => {
    expect(getServerTelemetryContext()).toEqual({
      projectId: hashTelemetryValue(process.cwd()).slice(0, 16),
      projectId2: undefined,
      distinctId: expect.stringMatching(/^mastra-[0-9a-f-]{36}$/),
      command: 'server',
      nodeEnv: 'development',
    });
  });

  it('preserves the trimmed Platform UUID with an mp_ prefix', () => {
    vi.stubEnv('MASTRA_PROJECT_ROOT', '/tmp/mastra-project');
    vi.stubEnv('MASTRA_PROJECT_ID', `  ${platformProjectId}  `);

    const context = getServerTelemetryContext();

    expect(context.projectId2).toBe(`mp_${platformProjectId}`);
    expect(context.projectId).toBe(hashTelemetryValue('/tmp/mastra-project').slice(0, 16));
  });

  it.each(['', '   ', 'customer-project', 'project name', '550e8400-e29b-41d4-a716-not-a-uuid'])(
    'omits the secondary id instead of emitting the non-UUID value %j',
    value => {
      vi.stubEnv('MASTRA_PROJECT_ID', value);
      expect(getServerTelemetryContext().projectId2).toBeUndefined();
    },
  );
});
