import { Mastra } from '@mastra/core/mastra';
import { onTestFinished } from 'vitest';
import { IntakeStorage } from '../../storage/domains/intake/base.js';
import { DiscoveryRequests, requestImport } from '../../storage/domains/intake/discovery.js';
import { createSharedFactoryDatabaseForTests } from '../../storage/test-utils.js';
import { discoveryWorkflow } from '../intake-discovery-workflow.js';
import type { DiscoverySource } from '../intake-discovery-workflow.js';

export async function discoveryPair() {
  const dbs = await createSharedFactoryDatabaseForTests();
  const a = dbs.open('a'),
    b = dbs.open('b');
  for (const db of [a, b]) {
    db.registerDomain(new IntakeStorage());
    await db.init();
  }
  const left = new DiscoveryRequests(a.ops),
    right = new DiscoveryRequests(b.ops);
  const source: DiscoverySource = {
    integration: 'github',
    intervals: { issues: 60000 },
    targets: async () => ['bad', 'good'],
    scan: async () => {},
    backlog: async () => {},
  };
  const workflow = discoveryWorkflow(left, new Map([['github', source]]));
  const mastra = new Mastra({ workflows: { [workflow.id]: workflow }, storage: a.getMastraStorage(), logger: false });
  onTestFinished(async () => {
    await mastra.stopWorkers();
  });
  const submit = (id: string) =>
    b.withTransaction(
      ops =>
        requestImport(ops, 'github', 'private-org', {
          id,
          repositoryId: 'private-repo',
          connectionId: 'private-connection',
        }),
      { isolationLevel: 'serializable' },
    );
  const launch = async (periodic: boolean) =>
    (await workflow.createRun()).start({ inputData: { integration: 'github', periodic } });
  return { left, right, submit, source, launch, workflow, mastra };
}
