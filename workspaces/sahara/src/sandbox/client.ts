// The calls of a Sahara install that the adapter makes, as an interface: the
// `Client` of `@sahara-sh/client` has every one, and the unit tests
// give a fake install in its place.
import type {
  Command,
  Commands,
  Create,
  Created,
  FileDeleted,
  FileList,
  InputWritten,
  MountRequest,
  Mounted,
  OutputStream,
  Recorded,
  RunCommand,
  Sandbox,
  SignalName,
  Snapshot,
} from '@sahara-sh/client';

/**
 * One read of a command's output, as `SaharaClient.output` returns it: bytes
 * in order from an offset until the command has ended.
 */
export interface SaharaOutputRead {
  /** The offset after the last byte this read has returned. */
  at: number;
  /** How the read ended, once it has. `complete` says the command ended and every byte was read. */
  ended: { complete: boolean } | undefined;
  /** The next bytes, or undefined once the read has ended. A read that is cut throws. */
  next(): Promise<Uint8Array | undefined>;
  /** Stop reading and let go of the connection. */
  cancel(): Promise<void>;
}

/**
 * The calls of a Sahara install that the adapter makes. The `Client` of
 * `@sahara-sh/client` has them all.
 */
export interface SaharaClient {
  /** How long one call has, in milliseconds, before it ends as one with no answer. Zero is no bound. */
  readonly patienceMs: number;
  sandbox(id: string, options?: { readyWithinMs?: number }): Promise<Sandbox>;
  sandboxes(select?: { labels?: Record<string, string> }): AsyncIterable<Sandbox>;
  sandboxId(key?: string): string;
  create(id: string, create?: Create): Promise<Created>;
  close(id: string): Promise<unknown>;
  pause(id: string): Promise<Recorded>;
  heartbeat(id: string): Promise<unknown>;
  startCommand(sandbox: string, command: string, run: RunCommand): Promise<Command>;
  command(sandbox: string, command: string): Promise<Command>;
  commands(sandbox: string): Promise<Commands>;
  wait(sandbox: string, command: string, withinMs: number): Promise<Command>;
  output(
    sandbox: string,
    command: string,
    stream: OutputStream,
    options?: { offset?: number; follow?: boolean },
  ): Promise<SaharaOutputRead>;
  signal(sandbox: string, command: string, signal: SignalName, killAfterMs?: number): Promise<Command>;
  input(sandbox: string, command: string, offset: number, data: Uint8Array, close: boolean): Promise<InputWritten>;
  readFile(sandbox: string, path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array>;
  writeFile(
    sandbox: string,
    path: string,
    bytes: Uint8Array,
    options?: { mode?: number; replaces?: string },
  ): Promise<unknown>;
  listFiles(
    sandbox: string,
    path: string,
    options?: { depth?: number; limit?: number; cursor?: string },
  ): Promise<FileList>;
  deleteFile(sandbox: string, path: string, options?: { recursive?: boolean }): Promise<FileDeleted>;
  mount(sandbox: string, mount: MountRequest): Promise<Mounted>;
  unmount(sandbox: string, path: string): Promise<unknown>;
  openPort(id: string, port: number, options?: { from?: string[] }): Promise<{ url: string }>;
  takeSnapshot(sandbox: string, id: string, options?: { labels?: Record<string, string> }): Promise<unknown>;
  snapshot(id: string, options?: { withinMs?: number }): Promise<Snapshot>;
  snapshots(select?: { labels?: Record<string, string> }): AsyncIterable<Snapshot>;
  deleteSnapshot(id: string): Promise<unknown>;
}
