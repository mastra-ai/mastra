import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TurbopufferVector } from './index';

describe('TurbopufferVector baseUrl (#33652)', () => {
  const env = { region: process.env.TURBOPUFFER_REGION, baseURL: process.env.TURBOPUFFER_BASE_URL };
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ namespaces: [] }));
  });
  let url: string;

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  afterEach(() => {
    paths.length = 0;
    for (const [key, value] of [
      ['TURBOPUFFER_REGION', env.region],
      ['TURBOPUFFER_BASE_URL', env.baseURL],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('sends requests to a fixed baseUrl when no region is set', async () => {
    delete process.env.TURBOPUFFER_REGION;
    delete process.env.TURBOPUFFER_BASE_URL;

    const vector = new TurbopufferVector({ id: 'tp', apiKey: 'dummy', baseUrl: url });
    await vector.listIndexes();

    expect(paths).toHaveLength(1);
  });

  it('prefers a fixed baseUrl over TURBOPUFFER_REGION', async () => {
    process.env.TURBOPUFFER_REGION = 'aws-us-east-1';
    delete process.env.TURBOPUFFER_BASE_URL;

    const vector = new TurbopufferVector({ id: 'tp', apiKey: 'dummy', baseUrl: url });
    await vector.listIndexes();

    expect(paths).toHaveLength(1);
  });

  it('keeps the SDK region default when baseUrl is omitted', () => {
    process.env.TURBOPUFFER_REGION = 'aws-us-west-2';
    delete process.env.TURBOPUFFER_BASE_URL;

    const vector = new TurbopufferVector({ id: 'tp', apiKey: 'dummy' });

    expect((vector as unknown as { client: { baseURL: string } }).client.baseURL).toBe(
      'https://aws-us-west-2.turbopuffer.com',
    );
  });
});
