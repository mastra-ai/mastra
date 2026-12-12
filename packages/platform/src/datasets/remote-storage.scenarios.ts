// SPIKE: scratch-app scenarios + latency runs for the remote datasets storage.
// Usage:
//   pnpm exec tsx src/datasets/remote-storage.scenarios.ts --target standin|platform [--items 50] [--only latency]
//     [--collector <url>]   forward captured exporter requests to a real collector
// Platform target reads /tmp/platform-datasets-spike.env.
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createScorer } from '@mastra/core/evals';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore, MastraCompositeStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { MastraPlatformExporter, Observability } from '@mastra/observability';
import { createRemoteDatasetsStorage, resetTrace, traceSummary } from './remote-storage';
import { startStandin } from './remote-storage.standin';

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const target = (flag('--target') ?? 'standin') as 'standin' | 'platform';
const only = flag('--only');
const latencySizes = (flag('--items') ?? '50,500,1000').split(',').map(Number);
const collector = flag('--collector');
const insertChunk = Number(flag('--insert-chunk') ?? 500);
const outDir = `/tmp/platform-datasets-spike/${target}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// Remote storage target
// ---------------------------------------------------------------------------

let apiUrl: string;
let projectId: string;
let accessToken: string;
let closeStandin: (() => Promise<void>) | undefined;
if (target === 'platform') {
  const env = Object.fromEntries(
    readFileSync('/tmp/platform-datasets-spike.env', 'utf8')
      .split('\n')
      .filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  apiUrl = env.PLATFORM_DATASETS_API_URL!;
  projectId = env.PLATFORM_DATASETS_PROJECT_ID!;
  accessToken = env.PLATFORM_DATASETS_TOKEN!;
} else {
  const backing = new InMemoryStore();
  await backing.init();
  const standin = await startStandin({ storage: backing, logFile: `${outDir}/standin.jsonl` });
  apiUrl = standin.url;
  projectId = '00000000-0000-4000-8000-000000000001';
  accessToken = 'standin';
  closeStandin = standin.close;
}

// ---------------------------------------------------------------------------
// Exporter capture: a local HTTP sink that records every publish request.
// ---------------------------------------------------------------------------

const exporterLog = `${outDir}/exporter.jsonl`;
const sink = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks).toString('utf8');
    let parsed: unknown = body;
    try {
      parsed = JSON.parse(body);
    } catch {
      // keep raw
    }
    appendFileSync(exporterLog, `${JSON.stringify({ ts: new Date().toISOString(), path: req.url, body: parsed })}\n`);
    if (collector) {
      const forwarded = await fetch(`${collector.replace(/\/$/, '')}${req.url}`, {
        method: req.method,
        headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' },
        body,
      }).catch(error => ({ status: 599, text: async () => String(error) }));
      const text = await forwarded.text();
      appendFileSync(
        exporterLog,
        `${JSON.stringify({ forwardedStatus: forwarded.status, response: text.slice(0, 500) })}\n`,
      );
      res.writeHead(forwarded.status).end(text);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise<void>(resolve => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

// ---------------------------------------------------------------------------
// App: stub-model `support` agent, one code scorer, composite storage.
// ---------------------------------------------------------------------------

const agentDelayMs = Number(flag('--agent-delay') ?? 0);
function supportModel() {
  const reply = async (prompt: unknown) => {
    if (agentDelayMs) await new Promise(r => setTimeout(r, agentDelayMs));
    const text = JSON.stringify(prompt);
    return text.includes('refund') ? 'Refunds take 5 days.' : 'Please contact support.';
  };
  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop' as const,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      content: [{ type: 'text' as const, text: await reply(prompt) }],
      warnings: [],
    }),
    doStream: async ({ prompt }) => {
      const text = await reply(prompt);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: convertArrayToReadableStream([
          { type: 'text-start' as const, id: 't1' },
          { type: 'text-delta' as const, id: 't1', delta: text },
          { type: 'text-end' as const, id: 't1' },
          {
            type: 'finish' as const,
            finishReason: 'stop' as const,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
        warnings: [],
      };
    },
  });
}

const exactMatch = createScorer({ id: 'exact-match', description: 'Output equals groundTruth' }).generateScore(
  ({ run }) => {
    const output = (run.output as { text?: string } | string | undefined) ?? '';
    const text = typeof output === 'string' ? output : JSON.stringify(output);
    return text.includes(String(run.groundTruth ?? '')) ? 1 : 0;
  },
);

const remote = createRemoteDatasetsStorage({ apiUrl, projectId, accessToken });
const localDbDir = `${outDir}/local`;
mkdirSync(localDbDir, { recursive: true });
const storage = new MastraCompositeStore({
  id: 'scratch',
  default: new LibSQLStore({ id: 'scratch-local', url: `file:${localDbDir}/mastra.db` }),
  domains: { datasets: remote.datasets, experiments: remote.experiments },
});

const mastra = new Mastra({
  agents: {
    support: new Agent({
      id: 'support',
      name: 'support',
      instructions: 'Answer support questions.',
      model: supportModel(),
    }),
  },
  scorers: { 'exact-match': exactMatch },
  storage,
  pubsub: new EventEmitterPubSub(),
  logger: false,
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'platform-datasets-spike',
        // A project JWT must use the non-project collector paths ({endpoint}/ai/*/publish).
        exporters: [
          new MastraPlatformExporter({
            accessToken,
            projectId: collector ? undefined : projectId,
            endpoint: sinkUrl,
            resolveFromEnv: false,
          }),
        ],
      },
    },
  }),
});
await mastra.startWorkers();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const report: Record<string, unknown> = { target, apiUrl, projectId, outDir };
async function scenario<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
  if (only && !only.split(',').some(o => name.startsWith(o))) return undefined;
  process.env.MASTRA_DATASETS_STORAGE_TRACE = `${outDir}/${name}.trace.jsonl`;
  resetTrace();
  const started = performance.now();
  try {
    const value = await run();
    const ms = Math.round(performance.now() - started);
    const ops = traceSummary();
    report[name] = { ok: true, ms, calls: ops.reduce((n, o) => n + o.count, 0), value, ops };
    console.info(`\n== ${name}: ok in ${ms}ms, ${ops.reduce((n, o) => n + o.count, 0)} calls`);
    console.table(ops);
    return value;
  } catch (error) {
    report[name] = { ok: false, error: String((error as Error)?.stack ?? error) };
    console.error(`\n== ${name}: FAILED`, error);
    return undefined;
  } finally {
    delete process.env.MASTRA_DATASETS_STORAGE_TRACE;
  }
}

const questions = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    i % 2 === 0
      ? { input: `How long does a refund take? #${i}`, groundTruth: 'Refunds take 5 days.' }
      : { input: `My order #${i} is late`, groundTruth: 'Track your order.' },
  );

async function waitForExperiment(dataset: { getExperiment(a: { experimentId: string }): Promise<any> }, id: string) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const experiment = await dataset.getExperiment({ experimentId: id });
    if (experiment?.status === 'completed' || experiment?.status === 'failed') return experiment;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`experiment ${id} did not finish`);
}

const summarize = (e: any) => ({
  id: e.id,
  status: e.status,
  totalItems: e.totalItems,
  succeededCount: e.succeededCount,
  failedCount: e.failedCount,
  skippedCount: e.skippedCount,
});

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

const stamp = Date.now();
const dataset = await scenario('1-dataset-crud', async () => {
  const ds = await mastra.datasets.create({ name: `spike-scenarios-${target}-${stamp}`, description: 'spike' });
  const items = await ds.addItems({ items: questions(6) });
  await ds.updateItem({ itemId: items[1]!.id, groundTruth: 'Please contact support.' });
  const details = await ds.getDetails();
  const history = await ds.getItemHistory({ itemId: items[1]!.id });
  const versions = await ds.listVersions();
  return {
    datasetId: ds.id,
    version: details.version,
    historyRows: history.length,
    versions: versions.versions.length,
  };
});
const ds = dataset ? await mastra.datasets.get({ id: (dataset as { datasetId: string }).datasetId }) : undefined;

const programmatic = ds
  ? await scenario('2-programmatic', async () => {
      const result = await ds.startExperiment({
        targetType: 'agent',
        targetId: 'support',
        scorers: ['exact-match'],
        maxConcurrency: 5,
      });
      const stored = await ds.getExperiment({ experimentId: result.experimentId });
      const { results } = await ds.listExperimentResults({ experimentId: result.experimentId });
      return {
        ...summarize(stored),
        resultCount: results.length,
        resultTraceIds: results.slice(0, 2).map(r => r.traceId),
      };
    })
  : undefined;

const durable = ds
  ? await scenario('3-durable', async () => {
      const started = await ds.startExperimentAsync({
        targetType: 'agent',
        targetId: 'support',
        scorers: ['exact-match'],
        maxConcurrency: 5,
        durable: true,
      });
      const finished = await waitForExperiment(ds, started.experimentId);
      const { results } = await ds.listExperimentResults({ experimentId: started.experimentId });
      return { ...summarize(finished), resultCount: results.length };
    })
  : undefined;

if (ds) {
  await scenario('4-caller-driven', async () => {
    const created = await ds.createExperiment({ name: 'external-runner' });
    const { items } = (await ds.listItems({ perPage: 100 })) as {
      items: { id: string; input: unknown; groundTruth: unknown }[];
    };
    const failures: unknown[] = [];
    for (const item of items) {
      const output = String(item.input).includes('refund') ? 'Refunds take 5 days.' : 'Ask again later.';
      const submitted = await ds.submitExperimentResult({
        experimentId: created.experimentId,
        itemId: item.id,
        input: item.input,
        output,
        groundTruth: item.groundTruth,
        startedAt: new Date(),
        completedAt: new Date(),
        scores: [
          { scorerId: 'external-exact', scorerName: 'External exact', score: output === item.groundTruth ? 1 : 0 },
        ],
      });
      failures.push(...submitted.scoreFailures);
    }
    const finalized = await ds.finalizeExperiment({ experimentId: created.experimentId });
    return { ...summarize(finalized), scoreFailures: failures };
  });

  const ids = [programmatic, durable].map(v => (v as { id?: string } | undefined)?.id).filter(Boolean) as string[];
  if (ids.length === 2) {
    await scenario('5-compare', async () => {
      const comparison = (await mastra.datasets.compareExperiments({ experimentIds: ids })) as any;
      return {
        items: comparison.items?.length,
        scorerKeys: Object.keys(comparison.scorers ?? comparison.summary ?? {}),
        sample: JSON.stringify(comparison).slice(0, 600),
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Latency (Q3)
// ---------------------------------------------------------------------------

for (const size of latencySizes) {
  await scenario(`latency-${size}`, async () => {
    const lds = await mastra.datasets.create({ name: `spike-latency-${target}-${size}-${stamp}` });
    const items = questions(size);
    const tInsert = performance.now();
    for (let i = 0; i < items.length; i += insertChunk) await lds.addItems({ items: items.slice(i, i + insertChunk) });
    const insertMs = Math.round(performance.now() - tInsert);
    const tRun = performance.now();
    const result = await lds.startExperiment({
      targetType: 'agent',
      targetId: 'support',
      scorers: ['exact-match'],
      maxConcurrency: 5,
    });
    const runMs = Math.round(performance.now() - tRun);
    return { insertMs, runMs, status: result.status, succeeded: result.succeededCount, failed: result.failedCount };
  });
}

writeReport();
await mastra.stopWorkers();
await new Promise(r => setTimeout(r, 1500)); // let the exporter flush
await mastra.shutdown?.();
sink.close();
await closeStandin?.();
console.info(`\nreport: ${outDir}/report.json`);
process.exit(0);

function writeReport() {
  appendFileSync(`${outDir}/report.json`, JSON.stringify(report, null, 2));
}
