import type { Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MastraClient } from '../client';

// COR-1489: a per-call abort must stop execution, not merely drop the HTTP observer.
describe('stream execution cancellation over HTTP', () => {
  let server: Server;
  let baseUrl: string;
  let stream: ServerResponse;
  let runId: string;
  let aborts: string[];
  let acknowledged: boolean;
  let attemptsBeforeAck: number;
  let abortStatus: number;
  let firstChunk: boolean;
  let hangAbort: boolean;
  let starts: number;
  let holdHeaders: boolean;
  let finishedReason: boolean;
  // Abort requests the client has issued. The server's `aborts` can trail this by one request that was
  // already in flight when the client gave up, so "no more retries" is checked on this count.
  let sentAborts: number;

  beforeEach(async () => {
    aborts = [];
    acknowledged = false;
    attemptsBeforeAck = 1;
    abortStatus = 200;
    firstChunk = false;
    hangAbort = false;
    starts = 0;
    holdHeaders = false;
    finishedReason = false;
    sentAborts = 0;
    runId = '';
    server = createServer(async (req, res) => {
      if (req.url?.endsWith('/abort')) {
        aborts.push(decodeURIComponent(req.url.split('/').at(-2)!));
        if (hangAbort) return;
        acknowledged = aborts.length >= attemptsBeforeAck;
        res.writeHead(abortStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(finishedReason ? { aborted: false, reason: 'finished' } : { aborted: acknowledged }));
        return;
      }
      starts++;
      let body = '';
      for await (const chunk of req) body += chunk;
      runId = JSON.parse(body).runId;
      stream = res;
      if (holdHeaders) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      if (firstChunk) res.write(`data: ${JSON.stringify({ type: 'start', runId, from: 'AGENT', payload: {} })}\n\n`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    stream?.end();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const methods = [
    'stream',
    'streamUntilIdle',
    'resumeStream',
    'resumeStreamUntilIdle',
    'approveToolCall',
    'declineToolCall',
  ] as const;
  function start(
    method: (typeof methods)[number],
    signal?: AbortSignal,
    clientSignal?: AbortSignal,
    suppliedRunId?: string,
  ) {
    const agent = new MastraClient({
      baseUrl,
      retries: 0,
      abortSignal: clientSignal,
      fetch: (input, init) => {
        if (String(input).endsWith('/abort')) sentAborts++;
        return fetch(input, init);
      },
    }).getAgent('agent');
    const options = { abortSignal: signal, runId: suppliedRunId ?? 'resume-run', toolCallId: 'tool' };
    switch (method) {
      case 'stream':
        return agent.stream('hello', { abortSignal: signal, runId: suppliedRunId });
      case 'streamUntilIdle':
        return agent.streamUntilIdle('hello', { abortSignal: signal, runId: suppliedRunId });
      case 'resumeStream':
        return agent.resumeStream({}, options);
      case 'resumeStreamUntilIdle':
        return agent.resumeStreamUntilIdle({}, options);
      case 'approveToolCall':
        return agent.approveToolCall(options);
      case 'declineToolCall':
        return agent.declineToolCall(options);
    }
  }

  for (const method of methods) {
    it(`${method} rejects an already-aborted signal without starting execution`, async () => {
      const ac = new AbortController();
      ac.abort();
      await expect(start(method, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(starts).toBe(0);
      expect(aborts).toEqual([]);
    });

    it(`${method} cancels while waiting for response headers`, async () => {
      holdHeaders = true;
      const ac = new AbortController();
      const response = start(method, ac.signal);
      const rejected = expect(response).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => runId).not.toBe('');
      ac.abort();
      await rejected;
      expect(acknowledged).toBe(true);
      expect(aborts).toEqual([runId]);
    });

    it.each([false, true])(`${method} cancels execution with first chunk=%s`, async chunk => {
      firstChunk = chunk;
      const ac = new AbortController();
      const response = await start(method, ac.signal);
      const reader = response.body!.getReader();
      if (chunk) await reader.read();
      ac.abort();
      await expect.poll(() => acknowledged).toBe(true);
      expect(aborts).toEqual([runId]);
      expect(runId).toEqual(expect.any(String));
      await reader.cancel().catch(() => {});
    });
  }

  it.each(methods.flatMap(method => (['call', 'client'] as const).map(kind => ({ method, kind }))))(
    '$method stops buffered callbacks when onChunk aborts the $kind signal',
    async ({ method, kind }) => {
      attemptsBeforeAck = 2;
      const ac = new AbortController();
      const response = await start(
        method,
        kind === 'call' ? ac.signal : undefined,
        kind === 'client' ? ac.signal : undefined,
      );
      const events = ['first', 'stale'].map(text => ({ type: 'text-delta', runId, payload: { id: '1', text } }));
      stream.write(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
      const received: unknown[] = [];
      await expect(
        response.processDataStream({
          onChunk: chunk => {
            received.push(chunk);
            ac.abort();
          },
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(received).toEqual([events[0]]);
      expect(aborts).toEqual(kind === 'call' ? [runId, runId] : []);
    },
  );

  it('stops retrying and cancels the transport promptly once a run reports it finished', async () => {
    // The run is already over: every abort answers `{ aborted: false, reason: 'finished' }`.
    // The client must treat that as terminal after one request instead of retrying for 10 seconds.
    attemptsBeforeAck = Infinity;
    finishedReason = true;
    const ac = new AbortController();
    const response = await start('stream', ac.signal);
    ac.abort();
    await expect(response.body!.getReader().read()).rejects.toMatchObject({ name: 'AbortError' });
    expect(aborts).toEqual([runId]);
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(aborts).toEqual([runId]);
  });

  it('preserves caller run IDs and retries until registration is acknowledged', async () => {
    attemptsBeforeAck = 3;
    const ac = new AbortController();
    const response = await start('stream', ac.signal, undefined, 'caller-run');
    ac.abort();
    await expect.poll(() => acknowledged).toBe(true);
    expect(aborts).toEqual(['caller-run', 'caller-run', 'caller-run']);
    await response.body!.cancel().catch(() => {});
  });

  it.each([404, 501])('falls back to transport cancellation once for unsupported endpoints (%s)', async status => {
    abortStatus = status;
    const ac = new AbortController();
    const response = await start('stream', ac.signal);
    ac.abort();
    await expect.poll(() => aborts.length).toBe(1);
    await expect(response.body!.getReader().read()).rejects.toMatchObject({ name: 'AbortError' });
    expect(aborts).toHaveLength(1);
  });

  it.each(['body', 'client'] as const)('%s cancellation only detaches', async kind => {
    const ac = new AbortController();
    const response = await start('stream', undefined, ac.signal);
    if (kind === 'body') await response.body!.cancel();
    else {
      ac.abort();
      await expect(response.body!.getReader().read()).rejects.toBeDefined();
    }
    expect(aborts).toEqual([]);
  });

  it.each([false, true])(
    'bounds execution cancellation when the endpoint hangs=%s',
    async hangs => {
      hangAbort = hangs;
      attemptsBeforeAck = Infinity;
      const ac = new AbortController();
      const response = await start('stream', ac.signal);
      const reading = response.body!.getReader().read();
      ac.abort();
      await expect(reading).rejects.toBeDefined();
      expect(aborts.length).toBeGreaterThan(0);
      const count = sentAborts;
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(sentAborts).toBe(count);
    },
    13_000,
  );

  it.each([
    ['an error', new Error('handler failed')],
    ['a string', 'handler failed'],
  ])('keeps an unacknowledged caller cancellation retrying when onChunk throws %s', async (_, failure) => {
    attemptsBeforeAck = Infinity;
    firstChunk = true;
    const ac = new AbortController();
    const response = await start('stream', ac.signal);
    await expect(
      response.processDataStream({
        onChunk: () => {
          ac.abort();
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    await expect.poll(() => aborts.length).toBeGreaterThan(0);
    const count = aborts.length;
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(aborts.length).toBeGreaterThan(count);
    attemptsBeforeAck = 0;
    await expect.poll(() => acknowledged).toBe(true);
    expect(new Set(aborts)).toEqual(new Set([runId]));
  });

  it('keeps the cancellation cap when onChunk throws during a caller cancellation', async () => {
    attemptsBeforeAck = Infinity;
    firstChunk = true;
    const ac = new AbortController();
    const response = await start('stream', ac.signal);
    await expect(
      response.processDataStream({
        onChunk: () => {
          ac.abort();
          throw new Error('handler failed');
        },
      }),
    ).rejects.toThrow('handler failed');
    await new Promise(resolve => setTimeout(resolve, 10_500));
    const count = sentAborts;
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(sentAborts).toBe(count);
  }, 13_000);

  it('stops registration retries when the observer is cancelled', async () => {
    attemptsBeforeAck = Infinity;
    const ac = new AbortController();
    const response = await start('stream', ac.signal);
    ac.abort();
    await expect.poll(() => aborts.length).toBeGreaterThan(0);
    await response.body!.cancel().catch(() => {});
    const count = sentAborts;
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(sentAborts).toBe(count);
  });
});
