// SPIKE: check whether timed-out batchInsertItems calls committed on the Platform.
import { readFileSync } from 'node:fs';
import { createRemoteDatasetsStorage } from './remote-storage';

const env = Object.fromEntries(
  readFileSync('/tmp/platform-datasets-spike.env', 'utf8')
    .split('\n')
    .filter(l => l.includes('='))
    .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const { datasets } = createRemoteDatasetsStorage({
  apiUrl: env.PLATFORM_DATASETS_API_URL,
  projectId: env.PLATFORM_DATASETS_PROJECT_ID,
  accessToken: env.PLATFORM_DATASETS_TOKEN,
});
const { datasets: list } = await datasets.listDatasets({ pagination: { page: 0, perPage: 100 } });
for (const ds of list.filter(d => d.name.startsWith(process.argv[2] ?? 'spike-latency-platform'))) {
  const { pagination } = await datasets.listItems({ datasetId: ds.id, pagination: { page: 0, perPage: 1 } });
  console.info(ds.name, ds.id, 'version', ds.version, 'items', pagination.total);
}
