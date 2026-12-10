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
