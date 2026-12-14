// SPIKE: core's shared datasets/experiments storage suites through the remote client against the real
// Platform route (localhost:4400). Opt-in: PLATFORM_DATASETS_SUITES=1. Wipes the project's datasets and experiments.
import { existsSync, readFileSync } from 'node:fs';
import { createDatasetFidelityTests } from '@internal/storage-test-utils';
import { MastraCompositeStore } from '@mastra/core/storage';
import { describe } from 'vitest';
import { createDatasetsTests } from '../../../../stores/_test-utils/src/domains/datasets';
import { createExperimentsTests } from '../../../../stores/_test-utils/src/domains/experiments';
import { createRemoteDatasetsStorage } from './remote-storage';

const envFile = '/tmp/platform-datasets-spike.env';
const enabled = process.env.PLATFORM_DATASETS_SUITES === '1' && existsSync(envFile);

const env: Record<string, string> = enabled
  ? Object.fromEntries(
      readFileSync(envFile, 'utf8')
        .split('\n')
        .filter(l => l.includes('='))
        .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
  : {};

const remote = createRemoteDatasetsStorage({
  apiUrl: env.PLATFORM_DATASETS_API_URL ?? 'http://unused',
  projectId: env.PLATFORM_DATASETS_PROJECT_ID ?? 'unused',
  accessToken: env.PLATFORM_DATASETS_TOKEN ?? 'unused',
});

// The Platform never accepts dangerouslyClearAll over the wire: clear through the public operations instead.
async function clearExperiments() {
  for (;;) {
    const { experiments } = await remote.experiments.listExperiments({ pagination: { page: 0, perPage: 100 } });
    if (experiments.length === 0) return;
    for (const experiment of experiments) await remote.experiments.deleteExperiment({ id: experiment.id });
  }
}
async function clearDatasets() {
  for (;;) {
    const { datasets } = await remote.datasets.listDatasets({ pagination: { page: 0, perPage: 100 } });
    if (datasets.length === 0) return;
    for (const dataset of datasets) await remote.datasets.deleteDataset({ id: dataset.id });
  }
}
Object.assign(remote.experiments, { dangerouslyClearAll: clearExperiments });
Object.assign(remote.datasets, { dangerouslyClearAll: async () => (await clearExperiments(), clearDatasets()) });

const storage = new MastraCompositeStore({
  id: 'remote-platform',
  domains: { datasets: remote.datasets, experiments: remote.experiments },
});
if (enabled) await storage.init();

describe.runIf(enabled)('remote datasets storage via Platform route', () => {
  createDatasetsTests({ storage });
  createExperimentsTests({ storage });
  describe('dataset field fidelity', () => {
    createDatasetFidelityTests(() => remote.datasets);
  });
});
