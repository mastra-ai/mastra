import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAcpServer } from './server.js';

const state = vi.hoisted(() => ({
  dispose: vi.fn(),
  closed: Promise.resolve(),
  onConstruct: () => {},
  output: undefined as WritableStream<Uint8Array> | undefined,
}));
vi.mock('./agent.js', () => ({
  MastraCodeAcpAgent: class {
    dispose = state.dispose;
  },
}));
vi.mock('@agentclientprotocol/sdk', () => ({
  ndJsonStream: vi.fn((output: WritableStream<Uint8Array>) => ({ output })),
  AgentSideConnection: class {
    closed = state.closed;
    constructor(factory: (connection: unknown) => unknown, stream: { output: WritableStream<Uint8Array> }) {
      state.output = stream.output;
      state.onConstruct();
      factory({});
    }
  },
}));

beforeEach(() => {
  state.dispose.mockReset();
  state.onConstruct = () => {};
  vi.spyOn(Readable, 'toWeb').mockReturnValue(new ReadableStream());
  vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe('ACP server shutdown', () => {
  it('waits for cleanup once when multiple signals arrive', async () => {
    const closed = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    state.closed = closed.promise;
    state.dispose.mockReturnValue(cleanup.promise);
    const server = runAcpServer(vi.fn());
    try {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGTERM', 'SIGTERM');
      await Promise.resolve();
      expect(state.dispose).toHaveBeenCalledTimes(1);
      expect(process.exit).not.toHaveBeenCalled();
      cleanup.resolve();
      await vi.waitFor(() => expect(process.exit).toHaveBeenCalledExactlyOnceWith(0));
    } finally {
      cleanup.resolve();
      closed.resolve();
      await server;
    }
  });

  it('keeps signal handling installed while EOF cleanup is pending', async () => {
    const closed = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    state.closed = closed.promise;
    state.dispose.mockReturnValue(cleanup.promise);
    const initialListeners = process.listenerCount('SIGTERM');
    const server = runAcpServer(vi.fn());
    try {
      closed.resolve();
      await vi.waitFor(() => expect(state.dispose).toHaveBeenCalledOnce());
      expect(process.listenerCount('SIGTERM')).toBe(initialListeners + 1);
      process.emit('SIGTERM', 'SIGTERM');
      expect(process.exit).not.toHaveBeenCalled();
      cleanup.resolve();
      await server;
      await vi.waitFor(() => expect(process.exit).toHaveBeenCalledExactlyOnceWith(0));
      expect(process.listenerCount('SIGTERM')).toBe(initialListeners);
    } finally {
      cleanup.resolve();
      await server;
    }
  });

  it('disposes sessions before exiting on SIGHUP and removes its listener afterward', async () => {
    const closed = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    state.closed = closed.promise;
    state.dispose.mockReturnValue(cleanup.promise);
    const initialListeners = process.listenerCount('SIGHUP');
    const server = runAcpServer(vi.fn());
    try {
      expect(process.listenerCount('SIGHUP')).toBe(initialListeners + 1);
      process.emit('SIGHUP', 'SIGHUP');
      await Promise.resolve();
      expect(state.dispose).toHaveBeenCalledOnce();
      expect(process.exit).not.toHaveBeenCalled();
      cleanup.resolve();
      await vi.waitFor(() => expect(process.exit).toHaveBeenCalledExactlyOnceWith(0));
    } finally {
      cleanup.resolve();
      closed.resolve();
      await server;
    }
    expect(process.listenerCount('SIGHUP')).toBe(initialListeners);
  });

  it('exits when a signal arrives before the agent is assigned', async () => {
    state.closed = Promise.resolve();
    state.dispose.mockResolvedValue(undefined);
    state.onConstruct = () => {
      process.emit('SIGTERM', 'SIGTERM');
    };
    await runAcpServer(vi.fn());
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));
  });
});

describe('ACP server stdout', () => {
  it('keeps stdout for JSON-RPC frames and sends other output to stderr (#33366)', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: unknown, cb?: () => void) => {
      cb?.();
      return true;
    }) as typeof process.stdout.write);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const closed = Promise.withResolvers<void>();
    state.closed = closed.promise;
    const server = runAcpServer(vi.fn());
    try {
      // eslint-disable-next-line no-console
      console.info('AI SDK Warning System');
      process.stdout.write('raw\n');
      const writer = state.output!.getWriter();
      await writer.write(new TextEncoder().encode('{"jsonrpc":"2.0"}\n'));
      writer.releaseLock();

      const written = (spy: typeof stdout | typeof stderr) =>
        spy.mock.calls.map(([chunk]) => (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())).join('');
      expect(written(stdout)).toBe('{"jsonrpc":"2.0"}\n');
      expect(written(stderr)).toContain('AI SDK Warning System');
      expect(written(stderr)).toContain('raw');
    } finally {
      closed.resolve();
      await server;
    }
    expect(process.stdout.write).toBe(stdout);
  });

  it('logs null-prototype objects and forwards stderr drain to stdout writers (#33366)', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => false);
    const closed = Promise.withResolvers<void>();
    state.closed = closed.promise;
    const server = runAcpServer(vi.fn());
    try {
      // eslint-disable-next-line no-console
      expect(() => console.info('diag', Object.create(null))).not.toThrow();
      expect(stderr.mock.calls.map(([c]) => String(c)).join('')).toContain('diag');
      const drained = vi.fn();
      process.stdout.once('drain', drained);
      expect(process.stdout.write('backed up\n')).toBe(false);
      process.stderr.emit('drain');
      expect(drained).toHaveBeenCalledOnce();
    } finally {
      closed.resolve();
      await server;
    }
  });
});
