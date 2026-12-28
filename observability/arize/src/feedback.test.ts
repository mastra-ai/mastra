import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { Observability, TestExporter } from '@mastra/observability';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ArizeExporter } from './tracing';
import type { ArizeExporterConfig } from './tracing';

const traceId = '0123456789abcdef0123456789abcdef';
const spanId = 'abcdef0123456789';
const feedback = { feedbackType: 'rating', value: 0, comment: 'Wrong answer' };
const requests: unknown[] = [];
const server = createServer(async (req, res) => {
  requests.push({ path: req.url, auth: req.headers.authorization, tenant: req.headers.tenant, body: await json(req) });
  res.end('{"data":[]}');
});
let endpoint: string;

beforeEach(async () => {
  for (const key of [
    'ARIZE_SPACE_ID',
    'ARIZE_API_KEY',
    'PHOENIX_API_KEY',
    'PHOENIX_COLLECTOR_ENDPOINT',
    'PHOENIX_ENDPOINT',
  ]) {
    vi.stubEnv(key, undefined);
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an HTTP port');
  endpoint = `http://127.0.0.1:${address.port}/phoenix/v1/traces`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>(resolve => server.close(() => resolve()));
  requests.length = 0;
});

function observe(config: ArizeExporterConfig, ...mirrors: TestExporter[]) {
  return new Observability({
    configs: { default: { serviceName: 'test', exporters: [new ArizeExporter(config), ...mirrors] } },
  });
}

it('sends late ratings and comments to the Phoenix span without overwriting previous ratings', async () => {
  vi.stubEnv('PHOENIX_COLLECTOR_ENDPOINT', endpoint);
  vi.stubEnv('PHOENIX_API_KEY', 'test-key');
  const mirror = new TestExporter();
  const obs = observe({ headers: { tenant: 'support' } }, mirror);
  await obs.addFeedback({ traceId, spanId, feedback });
  await obs.addFeedback({ traceId, spanId, feedback: { ...feedback, value: 1 } });
  await obs.shutdown();

  const annotations = mirror.getAllFeedback().map(({ value, feedbackId }) => ({
    path: '/phoenix/v1/span_annotations',
    auth: 'Bearer test-key',
    tenant: 'support',
    body: {
      data: [
        {
          span_id: spanId,
          name: 'rating',
          annotator_kind: 'HUMAN',
          identifier: feedbackId,
          result: { score: value, explanation: 'Wrong answer' },
        },
      ],
    },
  }));
  expect(annotations).toHaveLength(2);
  expect(requests).toHaveLength(2);
  expect(requests).toEqual(expect.arrayContaining(annotations));
});

it('uses the trace annotation API for a label without a span ID on an explicit Phoenix endpoint', async () => {
  const obs = observe({ endpoint: endpoint + '/', signals: { feedback: true } });
  await obs.addFeedback({ traceId, feedback: { feedbackType: 'helpfulness', value: 'yes' } });
  await obs.flush();
  await obs.shutdown();
  expect(requests).toMatchObject([
    {
      path: '/phoenix/v1/trace_annotations',
      body: { data: [{ trace_id: traceId, name: 'helpfulness', annotator_kind: 'HUMAN', result: { label: 'yes' } }] },
    },
  ]);
});

it('uses the legacy Phoenix URL when passed explicitly and skips feedback without a target', async () => {
  vi.stubEnv('PHOENIX_ENDPOINT', endpoint);
  const obs = observe({ endpoint });
  await obs.addFeedback({ correlationContext: { sessionId: 'session' }, feedback });
  await obs.addFeedback({ traceId, spanId, feedback });
  await obs.shutdown();
  expect(requests).toMatchObject([{ path: '/phoenix/v1/span_annotations', body: { data: [{ span_id: spanId }] } }]);
});

it('keeps comments out of AX, unrelated collectors and disabled Phoenix exports', async () => {
  vi.stubEnv('PHOENIX_COLLECTOR_ENDPOINT', endpoint);
  for (const config of [
    { endpoint, spaceId: 'ax', apiKey: 'test-key', signals: { feedback: true } },
    { endpoint: endpoint.replace('/phoenix/', '/collector/') },
    { signals: { feedback: false } },
    { signals: { traces: false } },
  ]) {
    const obs = observe(config);
    await obs.addFeedback({ traceId, spanId, feedback });
    await obs.shutdown();
  }
  expect(requests).toEqual([]);
});
