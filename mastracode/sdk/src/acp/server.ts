import { Readable, Writable } from 'node:stream';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { MastraCodeAcpAgent } from './agent.js';
import type { AcpSessionFactory } from './agent.js';

/** Run the ACP server over stdio and release its sessions on disconnect. */
export async function runAcpServer(createSession: AcpSessionFactory): Promise<void> {
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  // stdout carries the JSON-RPC frames and nothing else. Protocol output goes through a dedicated
  // stream bound to the real stdout writer, so a later reassignment of `process.stdout.write`
  // cannot swallow the protocol; every other stdout write while the connection is alive is a
  // diagnostic and belongs on stderr.
  const originalStdoutWrite = process.stdout.write;
  const writeToStdout = originalStdoutWrite.bind(process.stdout);
  const output = Writable.toWeb(
    new Writable({
      write(chunk, encoding, callback) {
        writeToStdout(chunk, encoding, callback);
      },
    }),
  ) as WritableStream<Uint8Array>;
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
    // Anything written to stdout while the connection is alive is a diagnostic, not a protocol
    // frame; route it to stderr so a stray console.info or raw write cannot corrupt the stream.
    process.stdout.write = process.stderr.write.bind(process.stderr);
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
      process.stdout.write = originalStdoutWrite;
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      process.off('SIGHUP', handleSignal);
    }
  }
}
