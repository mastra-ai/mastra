import { Console } from 'node:console';
import { Readable } from 'node:stream';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { MastraCodeAcpAgent } from './agent.js';
import type { AcpSessionFactory } from './agent.js';

/** Run the ACP server over stdio and release its sessions on disconnect. */
export async function runAcpServer(createSession: AcpSessionFactory): Promise<void> {
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  // stdout carries only JSON-RPC frames: the transport keeps the real write, and
  // everything else written to stdout (console.log/info, raw writes) goes to stderr.
  const originalStdoutWrite = process.stdout.write;
  const writeFrame = originalStdoutWrite.bind(process.stdout);
  const output = new WritableStream<Uint8Array>({
    write: chunk =>
      new Promise<void>((resolve, reject) => writeFrame(chunk, error => (error ? reject(error) : resolve()))),
  });
  // Redirected writes keep stdout's contract: if stderr is backed up, stdout emits 'drain' once stderr does.
  process.stdout.write = ((...args: Parameters<typeof process.stderr.write>) => {
    const ok = process.stderr.write(...args);
    if (!ok) process.stderr.once('drain', () => process.stdout.emit('drain'));
    return ok;
  }) as typeof process.stdout.write;
  /* eslint-disable no-console */
  const { log: originalLog, info: originalInfo } = console;
  const stderrConsole = new Console({ stdout: process.stderr, stderr: process.stderr });
  console.log = stderrConsole.log.bind(stderrConsole);
  console.info = stderrConsole.info.bind(stderrConsole);
  /* eslint-enable no-console */
  let agent: MastraCodeAcpAgent | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  const dispose = () => (cleanupPromise ??= Promise.resolve().then(() => agent?.dispose()));
  const handleSignal = () => {
    shutdownPromise ??= dispose().then(
      () => process.exit(0),
      error => {
        process.stderr.write(`[acp] Shutdown failed: ${error}\n`);
        process.exit(1);
      },
    );
  };
  // MCP clients leave signals to the host here, so cover SIGHUP too or a closed terminal skips MCP disconnect.
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  process.on('SIGHUP', handleSignal);
  try {
    const connection = new AgentSideConnection(
      conn => {
        agent = new MastraCodeAcpAgent(conn, createSession);
        return agent;
      },
      ndJsonStream(output, input),
    );
    await connection.closed;
  } finally {
    try {
      await dispose();
    } finally {
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      process.off('SIGHUP', handleSignal);
      process.stdout.write = originalStdoutWrite;
      /* eslint-disable no-console */
      console.log = originalLog;
      console.info = originalInfo;
      /* eslint-enable no-console */
    }
  }
}
