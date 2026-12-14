// SPIKE (Q7): open the Platform-stored experiments from a second instance with a fresh local DB.
// Usage: pnpm exec tsx src/datasets/remote-storage.q7.ts <experimentIdA> <experimentIdB> [existingLocalDbFile]
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { createRemoteDatasetsStorage } from './remote-storage';

const [a, b, localDb] = process.argv.slice(2);
const env = Object.fromEntries(
  readFileSync('/tmp/platform-datasets-spike.env', 'utf8')
    .split('\n')
    .filter(l => l.includes('='))
    .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const remote = createRemoteDatasetsStorage({
  apiUrl: env.PLATFORM_DATASETS_API_URL,
  projectId: env.PLATFORM_DATASETS_PROJECT_ID,
  accessToken: env.PLATFORM_DATASETS_TOKEN,
});
const url = `file:${localDb ?? join(mkdtempSync(join(tmpdir(), 'q7-')), 'fresh.db')}`;
const mastra = new Mastra({
  logger: false,
  storage: new MastraCompositeStore({
    id: 'q7',
    default: new LibSQLStore({ id: 'q7-local', url }),
    domains: { datasets: remote.datasets, experiments: remote.experiments },
  }),
});

const experiment = await mastra.datasets.getExperiment({ experimentId: a! });
const scores = await (await mastra.getStorage()!.getStore('scores'))!.listScoresByRunId({
  runId: a!,
  pagination: { page: 0, perPage: 100 },
});
const comparison = (await mastra.datasets.compareExperiments({ experimentIds: [a!, b!] })) as {
  items: { results: Record<string, { scores: Record<string, number | null> } | null> }[];
};
console.info(
  JSON.stringify(
    {
      localDb: url,
      experiment: { id: experiment?.id, status: experiment?.status, succeeded: experiment?.succeededCount },
      localScoresForA: scores.scores.length,
      compareItems: comparison.items.length,
      compareFirstItemScores: Object.fromEntries(
        Object.entries(comparison.items[0]?.results ?? {}).map(([id, r]) => [id, r?.scores]),
      ),
    },
    null,
    2,
  ),
);
process.exit(0);
