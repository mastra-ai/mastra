import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { expect, it, onTestFinished } from 'vitest';

import { FactoryTelemetryStorage } from './telemetry.js';

it('shares the anonymous installation identity across concurrent workers and restarts, but not across databases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-telemetry-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const connect = (name: string) => {
    const backend = new LibSQLFactoryStorage({ id: 'telemetry-test', url: pathToFileURL(join(directory, name)).href });
    onTestFinished(() => backend.close());
    return backend.registerDomain(new FactoryTelemetryStorage());
  };
  const first = connect('shared.db');
  const second = connect('shared.db');
  const [firstId, secondId] = await Promise.all([first.getInstallId(), second.getInstallId()]);
  expect(firstId).toMatch(/^[\da-f-]{36}$/);
  expect(secondId).toBe(firstId);
  expect(await connect('shared.db').getInstallId()).toBe(firstId);
  expect(await connect('other.db').getInstallId()).not.toBe(firstId);
});

it('claims each PR milestone once across concurrent storage handles', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-telemetry-claims-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const connect = () => {
    const backend = new LibSQLFactoryStorage({
      id: 'telemetry-test',
      url: pathToFileURL(join(directory, 'claims.db')).href,
    });
    onTestFinished(() => backend.close());
    return backend.registerDomain(new FactoryTelemetryStorage());
  };
  const first = connect();
  const second = connect();
  const claims = await Promise.all(
    [first, second].map(store => store.claimPullRequestLifecycleTelemetry('project:a', 42, 3, 'opened')),
  );
  expect(claims.sort()).toEqual([false, true]);
  expect(await connect().claimPullRequestLifecycleTelemetry('project:a', 42, 3, 'opened')).toBe(false);
  expect(await second.claimPullRequestLifecycleTelemetry('project:a', 42, 3, 'merged')).toBe(true);
  expect(await second.claimPullRequestLifecycleTelemetry('project:a', 42, 4, 'opened')).toBe(true);
  expect(await second.claimPullRequestLifecycleTelemetry('project:a', 43, 3, 'opened')).toBe(true);
  expect(await second.claimPullRequestLifecycleTelemetry('project:b', 42, 3, 'opened')).toBe(true);
});
