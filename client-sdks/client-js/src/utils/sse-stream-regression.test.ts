import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MastraClient } from '../client';
import type { Agent } from '../resources/agent';
import { processMastraNetworkStream, processMastraStream } from './process-mastra-stream';
import { createSseEventSplitter } from './sse-event-splitter';

const event = (text: string) => ({ type: 'text-delta', payload: { id: '1', text } });
const sse = (text: string) => `data: ${JSON.stringify(event(text))}`;
const bytesStream = (wire: string, size: number) => {
  const bytes = new TextEncoder().encode(wire);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset = Math.min(bytes.length, offset + size);
    },
  });
};

// Measure delimiter searches rather than wall-clock time (#28188). Keep the real
// string operations: only their input lengths are observed, never their results mocked.
const countScannedText = () => {
  let scanned = 0;
  const split = String.prototype.split;
  const indexOf = String.prototype.indexOf;
  const includes = String.prototype.includes;
  const spies = [
    vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, separator, limit) {
      if (separator === '\n\n') scanned += this.length;
      return split.call(this, separator, limit);
    }),
    vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, search, position = 0) {
      const found = indexOf.call(this, search, position);
      if (search === '\n\n') scanned += (found < 0 ? this.length : found + 2) - position;
      return found;
    }),
    vi.spyOn(String.prototype, 'includes').mockImplementation(function (this: string, search, position = 0) {
      if (search === '\n\n') scanned += this.length - position;
      return includes.call(this, search, position);
    }),
  ];
  return {
    get scanned() {
      return scanned;
    },
    restore: () => spies.forEach(spy => spy.mockRestore()),
  };
};

it('keeps consecutive blank lines out of the final event at EOF', () => {
  const split = createSseEventSplitter();
  const frames = [...split('data: first\n\n\n\n\n'), ...split('data: last'), ...split('', true)];
  expect(frames.filter(Boolean)).toEqual(['data: first', 'data: last']);
});

for (const process of [processMastraStream, processMastraNetworkStream]) {
  describe(process.name, () => {
    it.each([1, 4096])('delivers both events across mixed blank lines with %i-byte reads', async size => {
      const chunks: unknown[] = [];
      await process({
        stream: bytesStream('data: {"k":1}\n\r\n\ndata: {"k":2}\n\n', size),
        onChunk: chunk => {
          chunks.push(chunk);
        },
      });
      expect(chunks).toEqual([{ k: 1 }, { k: 2 }]);
    });

    it.each([1, 4096])('reads CRLF and CR frames without splitting a single CRLF with %i-byte reads', async size => {
      const chunks: unknown[] = [];
      const wire = `${sse('first')}\r\n\r\n${sse('second')}\r\r${sse('incomplete')}\r\n`;
      await process({
        stream: bytesStream(wire, size),
        onChunk: chunk => {
          chunks.push(chunk);
        },
      });
      expect(chunks).toEqual([event('first'), event('second')]);
    });

    it('bounds delimiter scans for a large fragmented event (#28188)', async () => {
      const wire = `${sse('x'.repeat(128 * 1024))}\n\ndata: [DONE]\n\n`;
      const counter = countScannedText();
      const chunks: unknown[] = [];
      try {
        await process({
          stream: bytesStream(wire, 128),
          onChunk: chunk => {
            chunks.push(chunk);
          },
        });
      } finally {
        counter.restore();
      }
      expect(chunks).toEqual([event('x'.repeat(128 * 1024))]);
      expect(counter.scanned).toBeLessThanOrEqual(wire.length * 4);
    });

    it.each([1, 3, 4096])('preserves UTF-8, delimiters, DONE and unflushed EOF with %i-byte reads', async size => {
      const chunks: unknown[] = [];
      await process({
        stream: bytesStream(`${sse('hé🙂')}\n\n${sse('next')}\n\ndata: [DONE]\n\n${sse('ignored')}\n\n`, size),
        onChunk: chunk => {
          chunks.push(chunk);
        },
      });
      expect(chunks).toEqual([event('hé🙂'), event('next')]);
      const tail: unknown[] = [];
      await process({
        stream: bytesStream(sse('unterminated'), size),
        onChunk: chunk => {
          tail.push(chunk);
        },
      });
      expect(tail).toEqual([]);
    });

    it('stops delivering events from the same read when onChunk aborts', async () => {
      const abort = new AbortController();
      const wire = `${sse('first')}\n\n${sse('stale')}\n\n`;
      const stream = bytesStream(wire, wire.length);
      const chunks: unknown[] = [];

      await process({
        stream,
        signal: abort.signal,
        onChunk: chunk => {
          chunks.push(chunk);
          abort.abort();
        },
      });

      expect(chunks).toEqual([event('first')]);
      expect(stream.locked).toBe(false);
    });

    it('handles a rejected source cancellation when aborted', async () => {
      const abort = new AbortController();
      const failure = new Error('cancel failed');
      const cancel = vi.fn(() => Promise.reject(failure));
      const stream = new ReadableStream<Uint8Array>({ cancel });
      const unhandled: unknown[] = [];
      const record = (reason: unknown) => void unhandled.push(reason);
      globalThis.process.on('unhandledRejection', record);
      try {
        const reading = process({ stream, signal: abort.signal, onChunk: () => {} });
        abort.abort();
        await reading;
        // Node reports unhandled rejections at the end of the turn.
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(cancel).toHaveBeenCalledOnce();
        expect(unhandled).not.toContain(failure);
        expect(stream.locked).toBe(false);
      } finally {
        globalThis.process.off('unhandledRejection', record);
      }
    });

    it('cancels an unfinished event and releases the reader', async () => {
      const abort = new AbortController();
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {'));
        },
        cancel() {
          cancelled = true;
        },
      });
      const chunks: unknown[] = [];
      const processing = process({
        stream,
        signal: abort.signal,
        onChunk: chunk => {
          chunks.push(chunk);
        },
      });
      abort.abort();
      await processing;
      expect(cancelled).toBe(true);
      expect(stream.locked).toBe(false);
      expect(chunks).toEqual([]);
    });

    it.each([
      ['settles', () => undefined],
      ['throws', () => Promise.reject(new Error('cancel failed'))],
      ['never settles', () => new Promise<void>(() => {})],
    ])('cancels the source when onChunk throws and its cancel %s (#30788)', async (_, onCancel) => {
      const failure = new Error('handler failed');
      const cancel = vi.fn(onCancel);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${sse('first')}\n\n`));
        },
        cancel,
      });
      await expect(
        process({
          stream,
          onChunk: () => {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ cause: failure }));
      expect(stream.locked).toBe(false);
    });
  });
}

describe('MastraClient agent.stream SSE readers', () => {
  let wire = '';
  let onDisconnect = () => {};
  const server = createServer((request, response) => {
    if (request.url?.endsWith('/abort')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ aborted: true }));
      return;
    }
    if (request.url?.includes('/cancel/')) {
      response.on('close', () => onDisconnect());
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`${sse('first')}\n\ndata: {`);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(wire);
  });
  let baseUrl: string;
  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  });

  it('bounds scanning through agent.stream and processDataStream (#28188)', async () => {
    wire = `${sse('x'.repeat(2 * 1024 * 1024))}\n\ndata: [DONE]\n\n`;
    const counter = countScannedText();
    const chunks: unknown[] = [];
    try {
      const result = await new MastraClient({ baseUrl, retries: 0 }).getAgent('a').stream('hi');
      await result.processDataStream({
        onChunk: async chunk => {
          chunks.push(chunk);
        },
      });
    } finally {
      counter.restore();
    }
    expect(chunks).toEqual([event('x'.repeat(2 * 1024 * 1024))]);
    // Three readers consume the wire. Allow constant overhead, never a factor
    // proportional to the number of HTTP reads.
    expect(counter.scanned).toBeLessThanOrEqual(wire.length * 8);
  });

  it('cancels both tee readers while the next event is unfinished', async () => {
    const disconnected = new Promise<void>(resolve => {
      onDisconnect = resolve;
    });
    const result = await new MastraClient({ baseUrl, retries: 0 }).getAgent('cancel').stream('hi');
    if (!result.body) throw new Error('Expected a response body');
    const reader = result.body.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe(`${sse('first')}\n\n`);
      await reader.cancel();
      await disconnected;
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    } finally {
      reader.releaseLock();
    }
  });

  it('delivers CRLF-framed events through agent.stream and processDataStream', async () => {
    wire = `${sse('first')}\r\n\r\n${sse('second')}\r\n\r\ndata: [DONE]\r\n\r\n`;
    const result = await new MastraClient({ baseUrl, retries: 0 }).getAgent('a').stream('hi');
    const chunks: unknown[] = [];
    await result.processDataStream({
      onChunk: async chunk => {
        chunks.push(chunk);
      },
    });
    expect(chunks).toEqual([event('first'), event('second')]);
  });

  it('flushes an unterminated final event on the returned stream and removes DONE', async () => {
    wire = `${sse('hé🙂')}\n\ndata: [DONE]\n\n${sse('final')}`;
    const result = await new MastraClient({ baseUrl, retries: 0 }).getAgent('a').stream('hi');
    const chunks: unknown[] = [];
    await result.processDataStream({
      onChunk: async chunk => {
        chunks.push(chunk);
      },
    });
    expect(chunks).toEqual([event('hé🙂'), event('final')]);
  });

  it.each([
    ['stream', (agent: Agent) => agent.stream('hi')],
    ['network', (agent: Agent) => agent.network('hi', {})],
    ['observe', (agent: Agent) => agent.observe({ runId: 'run-1' })],
    ['recover', (agent: Agent) => agent.recover({ runId: 'run-1' })],
  ])('%s closes the server response when onChunk throws (#30788)', async (_, open) => {
    const disconnected = new Promise<void>(resolve => {
      onDisconnect = resolve;
    });
    const result = await open(new MastraClient({ baseUrl, retries: 0 }).getAgent('cancel'));
    await expect(
      result.processDataStream({
        onChunk: () => {
          throw new Error('handler failed');
        },
      }),
    ).rejects.toThrow('handler failed');
    await disconnected;
  });
});
