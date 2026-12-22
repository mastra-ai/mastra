import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTelemetryDistinctId, isValidTelemetryDistinctId, resetTelemetryIdentityForTests } from './identity';

const run = promisify(execFile);
const packageRoot = path.resolve(import.meta.dirname, '../..');
const tsxBin = path.join(packageRoot, 'node_modules/.bin/tsx');

const validId = 'mastra-11111111-2222-4333-8444-555555555555';
const legacyId = 'mastra-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

let home: string;

function canonicalPath(): string {
  return path.join(home, '.mastra', 'analytics.json');
}

function legacyPath(): string {
  return path.join(home, '.mastracode', 'analytics.json');
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'mastra-identity-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('MASTRA_CLI_DISTINCT_ID', '');
  resetTelemetryIdentityForTests();
});

afterEach(() => {
  resetTelemetryIdentityForTests();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('getTelemetryDistinctId', () => {
  it('creates and persists a random anonymous id with owner-only permissions', () => {
    const distinctId = getTelemetryDistinctId();

    expect(isValidTelemetryDistinctId(distinctId)).toBe(true);
    const record = JSON.parse(readFileSync(canonicalPath(), 'utf-8'));
    expect(record).toEqual({ distinctId });
    expect(statSync(canonicalPath()).mode & 0o777).toBe(0o600);
    expect(getTelemetryDistinctId()).toBe(distinctId);
  });

  it('reuses a UUID-shaped id forwarded by the CLI to child processes without touching disk', () => {
    vi.stubEnv('MASTRA_CLI_DISTINCT_ID', `  ${validId}  `);

    expect(getTelemetryDistinctId()).toBe(validId);
    expect(existsSync(canonicalPath())).toBe(false);
  });

  it('ignores hostname-shaped forwarded ids', () => {
    vi.stubEnv('MASTRA_CLI_DISTINCT_ID', `mastra-${os.hostname()}`);

    const distinctId = getTelemetryDistinctId();
    expect(distinctId).not.toBe(`mastra-${os.hostname()}`);
    expect(isValidTelemetryDistinctId(distinctId)).toBe(true);
  });

  it('reuses a valid id already in the canonical file and preserves other keys', () => {
    writeJson(canonicalPath(), { distinctId: validId, sessionId: 'session-1' });

    expect(getTelemetryDistinctId()).toBe(validId);
    expect(JSON.parse(readFileSync(canonicalPath(), 'utf-8'))).toEqual({
      distinctId: validId,
      sessionId: 'session-1',
    });
  });

  it('migrates a legacy Mastra Code id into the canonical file and preserves existing keys', () => {
    writeJson(legacyPath(), { distinctId: legacyId });
    writeJson(canonicalPath(), { sessionId: 'session-1', distinctId: `mastra-${os.hostname()}` });

    expect(getTelemetryDistinctId()).toBe(legacyId);
    expect(JSON.parse(readFileSync(canonicalPath(), 'utf-8'))).toEqual({
      distinctId: legacyId,
      sessionId: 'session-1',
    });
  });

  it('replaces a corrupt or hostname-derived canonical id but keeps session keys', () => {
    writeJson(canonicalPath(), { distinctId: `mastra-${os.hostname()}`, sessionId: 'session-1' });

    const distinctId = getTelemetryDistinctId();
    expect(distinctId).not.toBe(`mastra-${os.hostname()}`);
    expect(isValidTelemetryDistinctId(distinctId)).toBe(true);
    expect(JSON.parse(readFileSync(canonicalPath(), 'utf-8'))).toEqual({
      distinctId,
      sessionId: 'session-1',
    });
  });

  it('falls back to an in-process id when home is not writable', () => {
    const readOnlyHome = path.join(home, 'read-only');
    mkdirSync(readOnlyHome, { mode: 0o500 });
    vi.stubEnv('HOME', readOnlyHome);

    const distinctId = getTelemetryDistinctId();
    expect(isValidTelemetryDistinctId(distinctId)).toBe(true);
    expect(getTelemetryDistinctId()).toBe(distinctId);
  });

  it('repairs an unparseable canonical file so later processes reuse the id', () => {
    mkdirSync(path.dirname(canonicalPath()), { recursive: true });
    writeFileSync(canonicalPath(), '{broken');

    const distinctId = getTelemetryDistinctId();

    expect(isValidTelemetryDistinctId(distinctId)).toBe(true);
    expect(JSON.parse(readFileSync(canonicalPath(), 'utf-8'))).toEqual({ distinctId });
    resetTelemetryIdentityForTests();
    expect(getTelemetryDistinctId()).toBe(distinctId);
  });

  it.each([
    ['no file', false],
    ['an unparseable file', true],
  ])(
    'resolves one shared id when two processes start at once from %s',
    async (_label, corrupt) => {
      if (corrupt) {
        mkdirSync(path.dirname(canonicalPath()), { recursive: true });
        writeFileSync(canonicalPath(), '{broken');
      }
      const script =
        "import { getTelemetryDistinctId } from './src/telemetry/identity.ts'; process.stdout.write(getTelemetryDistinctId())";
      const options = {
        cwd: packageRoot,
        env: { ...process.env, HOME: home, MASTRA_CLI_DISTINCT_ID: '' },
      };

      const results = await Promise.all([run(tsxBin, ['-e', script], options), run(tsxBin, ['-e', script], options)]);

      const ids = results.map(result => result.stdout.trim());
      expect(ids[0]).toBe(ids[1]);
      expect(isValidTelemetryDistinctId(ids[0])).toBe(true);
      expect(JSON.parse(readFileSync(canonicalPath(), 'utf-8')).distinctId).toBe(ids[0]);
    },
    20_000,
  );
});
