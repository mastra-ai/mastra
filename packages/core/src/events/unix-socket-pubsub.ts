import { createHash } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import net from 'node:net';
import { basename, dirname, join, sep } from 'node:path';

import { decode, encode } from './codec';
import { PublisherQueueLimitError } from './publisher-queue-limit-error';
import { PubSub } from './pubsub';
import type { LeaseProvider, PubSubDeliveryMode } from './pubsub';
import type { Event, EventCallback, SubscribeOptions } from './types';

type ClientFrame =
  | { type: 'subscribe'; topic: string; group?: string }
  | { type: 'unsubscribe'; topic: string; group?: string }
  | { type: 'publish'; topic: string; event: Omit<Event, 'id' | 'createdAt'>; localOnly?: boolean }
  | { type: 'ack'; id?: string }
  | { type: 'nack'; id?: string };

type ServerFrame =
  | { type: 'event'; topic: string; event: Event; group?: string }
  | { type: 'subscribed'; topic: string; group?: string }
  | { type: 'unsubscribed'; topic: string; group?: string };

type LocalSubscription = {
  callback: EventCallback;
  group?: string;
};

type UnixSocketPubSubOptions = {
  maxRemoteClientQueuedBytes?: number;
  /** Maximum outstanding client-to-broker frame bytes, including a single frame. */
  maxPublisherQueuedBytes?: number;
  /**
   * Maximum size in bytes of a single inbound newline-delimited frame,
   * including a partial frame that has not been terminated yet. A peer that
   * exceeds it has its socket destroyed so one connection cannot grow process
   * memory without bound.
   */
  maxInboundFrameBytes?: number;
  /**
   * How long (ms) a client waits for the broker to acknowledge a
   * subscribe/unsubscribe frame before proceeding best-effort. Brokers running
   * an older protocol version never send `subscribed`/`unsubscribed` acks, so
   * an unbounded wait would deadlock startup of any newer client that connects
   * to them. On timeout the membership change is assumed applied — old brokers
   * do honor the frames, they just never acknowledge them.
   */
  membershipAckTimeoutMs?: number;
  /**
   * How often (ms) a broker checks that its socket path still leads to its own
   * socket. If the file was deleted or replaced, the broker hands over and
   * rejoins through normal election. Otherwise it would keep serving clients
   * that nobody new can reach.
   */
  brokerPathCheckIntervalMs?: number;
};

type FileIdentity = { dev: number; ino: number };

type BrokerClient = {
  socket: net.Socket;
  subscriptions: Set<string>;
  writeChain: Promise<void>;
  queuedBytes: number;
};

type MembershipWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
};

const DEFAULT_MAX_REMOTE_CLIENT_QUEUED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_PUBLISHER_QUEUED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_INBOUND_FRAME_BYTES = 64 * 1024 * 1024;
const DEFAULT_MEMBERSHIP_ACK_TIMEOUT_MS = 5_000;
const DEFAULT_BROKER_PATH_CHECK_INTERVAL_MS = 2_000;
// A live broker on a loaded host can refuse connects for a moment (full
// accept backlog). Retry before treating its socket file as dead.
const CONNECT_RETRY_DELAYS_MS = [50, 100, 200];
/** Longest bindable socket path in bytes (sun_path size). */
const MAX_SOCKET_PATH_BYTES = process.platform === 'linux' ? 108 : 104;
const NEWLINE_BYTE = 0x0a;
const LEASE_LOCK_RETRY_MS = 10;
// How long close() keeps waiting for a release that started before it. Mutation
// locks are held for milliseconds; past this, a held lock must not hang close().
const LEASE_RELEASE_CLOSE_GRACE_MS = 1_000;
const PROCESS_NONCE_KEY = Symbol.for('@mastra/core/unix-socket-pubsub/process-nonce');
const LEASE_RECOVERY_OWNERS_KEY = Symbol.for('@mastra/core/unix-socket-pubsub/lease-recovery-owners');
const processGlobals = globalThis as typeof globalThis & {
  [PROCESS_NONCE_KEY]?: string;
  [LEASE_RECOVERY_OWNERS_KEY]?: Set<string>;
};
const PROCESS_NONCE = (processGlobals[PROCESS_NONCE_KEY] ??= globalThis.crypto.randomUUID());
const LIVE_LEASE_RECOVERY_OWNERS = (processGlobals[LEASE_RECOVERY_OWNERS_KEY] ??= new Set());

type FileLeaseRecord = {
  owner: string;
  expiresAt: number;
  pid: number;
  processNonce: string;
};

type FileLeaseProcessMarker = {
  pid: number;
  processNonce: string;
};

type FileLeaseMutationLock = FileLeaseProcessMarker & {
  token?: string;
};

type FileLeaseRecoveryOwner = FileLeaseProcessMarker & {
  token: string;
};

function leaseFileName(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Returns the file identity at `path`, or undefined if nothing is there. */
async function fileIdentity(path: string): Promise<FileIdentity | undefined> {
  try {
    const { dev, ino } = await stat(path);
    return { dev, ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function sameIdentity(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

/**
 * Max number of times a local subscriber callback may be redelivered after a
 * nack. The first delivery plus these MUST cover the deliveries the workflow
 * engine asks its subscription for (`WorkflowEventProcessor.subscriptionDeliveryCap`:
 * its default budget, since this transport reports no `maxDeliveryAttempts`,
 * plus the retries of publishing `workflow.fail`) — otherwise the transport
 * gives up before the consumer can surface the terminal failure, which would
 * leave the run silently hung.
 *
 * An invariant test in
 * `packages/core/src/events/unix-socket-pubsub-redelivery-budget.test.ts`
 * pins this ordering against the consumer constant so the two constants stay
 * in sync as the consumer budget changes.
 */
export const MAX_LOCAL_REDELIVERIES = 6;
const REDELIVERY_DELAY_MS = 100;

function serializeFrame(frame: ClientFrame | ServerFrame): string {
  // Encode through the codec so non-JSON-safe values (Date, Error, Map, Set,
  // RegExp, URL, BigInt, undefined, registered classes) survive the wire
  // round-trip via tagged envelopes.
  return `${JSON.stringify(encode(frame))}\n`;
}

function writeSerializedFrame(socket: net.Socket, serializedFrame: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let writeCompleted = false;
    let drainCompleted = true;
    let settled = false;

    const cleanup = () => {
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('drain', onDrain);
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
        return;
      }
      resolve();
    };
    const maybeResolve = () => {
      if (writeCompleted && drainCompleted) {
        settle();
      }
    };
    const onError = (error: Error) => settle(error);
    // NOTE: keep this exact message in sync with isBrokerConnectionError.
    const onClose = () => settle(new Error('UnixSocketPubSub socket closed before write completed'));
    const onDrain = () => {
      drainCompleted = true;
      maybeResolve();
    };

    socket.once('error', onError);
    socket.once('close', onClose);
    let drained: boolean;
    try {
      drained = socket.write(serializedFrame, error => {
        if (error) {
          settle(error);
          return;
        }
        writeCompleted = true;
        maybeResolve();
      });
    } catch (error) {
      settle(error as Error);
      return;
    }
    if (!drained) {
      drainCompleted = false;
      socket.once('drain', onDrain);
    }
  });
}

function writeFrame(socket: net.Socket, frame: ClientFrame | ServerFrame): Promise<void> {
  return writeSerializedFrame(socket, serializeFrame(frame));
}

/**
 * Errors that mean the client's broker connection is gone. The string checks
 * cover internal errors thrown from this file without an errno `code` — keep
 * them in lockstep with those throw sites:
 *   - "socket closed before write completed" (writeSerializedFrame)
 *   - "broker connection closed" (#connectClient close handler)
 *   - "not connected to a broker" (#sendToActiveBroker)
 */
function isBrokerConnectionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ENOTCONN' || code === 'ERR_STREAM_DESTROYED') {
    return true;
  }
  const message = (error as Error)?.message;
  return (
    typeof message === 'string' &&
    (message.includes('socket closed before write completed') ||
      message.includes('broker connection closed') ||
      message.includes('not connected to a broker'))
  );
}

function closedError(cause?: unknown): Error {
  return new Error('UnixSocketPubSub is closed', cause === undefined ? undefined : { cause });
}

function membershipKey(topic: string, group?: string): string {
  return JSON.stringify([topic, group ?? null]);
}

function readFrames(socket: net.Socket, onFrame: (frame: any) => void, maxFrameBytes: number) {
  // Accumulate raw bytes and only decode complete lines so byte accounting is
  // exact and multi-byte UTF-8 sequences split across chunks stay intact.
  //
  // Partial frames are copied into a single growable buffer rather than kept as
  // a list of chunk slices: each retained slice pins its whole underlying slab
  // plus per-object overhead, so a peer sending an unterminated frame in many
  // tiny writes could otherwise consume far more memory than `maxFrameBytes`.
  let pending: Buffer | null = null;
  let pendingBytes = 0;

  const appendPending = (bytes: Buffer) => {
    const needed = pendingBytes + bytes.length;
    if (!pending || pending.length < needed) {
      const capacity = Math.min(maxFrameBytes, Math.max(needed, pending ? pending.length * 2 : 4096));
      const grown = Buffer.allocUnsafe(capacity);
      if (pending) pending.copy(grown, 0, 0, pendingBytes);
      pending = grown;
    }
    bytes.copy(pending, pendingBytes);
    pendingBytes = needed;
  };

  socket.on('data', (chunk: Buffer) => {
    if (socket.destroyed) return;

    let offset = 0;
    while (offset < chunk.length) {
      // Only scan the newly received bytes; earlier chunks were already scanned.
      const newlineIndex = chunk.indexOf(NEWLINE_BYTE, offset);
      if (newlineIndex === -1) {
        const rest = chunk.subarray(offset);
        if (pendingBytes + rest.length > maxFrameBytes) {
          pending = null;
          pendingBytes = 0;
          socket.destroy();
          return;
        }
        appendPending(rest);
        return;
      }

      const tail = chunk.subarray(offset, newlineIndex);
      offset = newlineIndex + 1;
      const lineBytes = pendingBytes + tail.length;
      if (lineBytes > maxFrameBytes) {
        pending = null;
        pendingBytes = 0;
        socket.destroy();
        return;
      }

      const line = pending ? Buffer.concat([pending.subarray(0, pendingBytes), tail], lineBytes) : tail;
      pending = null;
      pendingBytes = 0;

      const text = line.toString('utf8');
      if (!text.trim()) continue;
      try {
        onFrame(decode(JSON.parse(text)));
      } catch {
        // Ignore malformed frames. The transport is local IPC and callers can retry.
      }
      if (socket.destroyed) return;
    }
  });
}

/**
 * Delivers events between processes on one host over a Unix domain socket. One
 * process is elected broker and the others connect to it; when the broker
 * exits, the rest elect a new one. Leases are files next to the socket.
 *
 * It carries streams, signals and thread leases between local processes, such
 * as several Mastra Code sessions on one machine.
 *
 * It is not a transport for evented workflows or evented agents spread over
 * several processes. The broker is one of those processes and keeps no list of
 * the events each consumer holds, so the step a stopped process was running is
 * never handed to another one. Use a pubsub that redelivers unacknowledged
 * events for that.
 */
export class UnixSocketPubSub extends PubSub implements LeaseProvider {
  readonly socketPath: string;
  readonly #leaseDirectory: string;
  readonly #leaseMutationDirectory: string;
  readonly #leaseProcessDirectory: string;
  readonly #leaseRecoveryOwnerToken = globalThis.crypto.randomUUID();
  #server?: net.Server;
  /** File identity of the socket this broker bound, so it never removes or trusts a file it didn't create. */
  #serverIdentity?: FileIdentity;
  #brokerPathCheckTimer?: ReturnType<typeof setInterval>;
  #brokerPathCheckIntervalMs: number;
  #relinquishing?: Promise<void>;
  #clientSocket?: net.Socket;
  #isBroker = false;
  #closed = false;
  #closedAt = 0;
  #starting?: Promise<void>;
  #subscriptions = new Map<string, Map<EventCallback, LocalSubscription>>();
  // Subscriptions whose unsubscribe is in flight. A reconnect must not
  // re-register them with the broker, or the membership outlives local cleanup.
  #leavingSubscriptions = new Set<LocalSubscription>();
  #localGroupCursors = new Map<string, number>();
  #brokerGroupCursors = new Map<string, number>();
  #subscribeWaiters = new Map<string, MembershipWaiter[]>();
  #unsubscribeWaiters = new Map<string, MembershipWaiter[]>();
  #brokerClients = new Map<net.Socket, BrokerClient>();
  #pendingWrites = new Set<Promise<void>>();
  #recovering?: Promise<void>;
  #maxRemoteClientQueuedBytes: number;
  #maxPublisherQueuedBytes: number;
  #publisherQueuedBytes = 0;
  #publisherCapacityWaiters = new Set<() => void>();
  #maxInboundFrameBytes: number;
  #membershipAckTimeoutMs: number;
  #leaseDirectoriesReady?: Promise<void>;
  #pendingLeaseOperations = new Set<Promise<unknown>>();

  constructor(socketPath: string, options: UnixSocketPubSubOptions = {}) {
    super();
    this.socketPath = socketPath;
    this.#leaseDirectory = join(dirname(socketPath), 'leases');
    this.#leaseMutationDirectory = join(this.#leaseDirectory, 'mutations');
    this.#leaseProcessDirectory = join(this.#leaseDirectory, 'processes');
    LIVE_LEASE_RECOVERY_OWNERS.add(this.#leaseRecoveryOwnerToken);
    this.#maxRemoteClientQueuedBytes = options.maxRemoteClientQueuedBytes ?? DEFAULT_MAX_REMOTE_CLIENT_QUEUED_BYTES;
    const maxPublisherQueuedBytes = options.maxPublisherQueuedBytes ?? DEFAULT_MAX_PUBLISHER_QUEUED_BYTES;
    if (!Number.isFinite(maxPublisherQueuedBytes) || maxPublisherQueuedBytes <= 0) {
      throw new Error('UnixSocketPubSub maxPublisherQueuedBytes must be a positive finite number');
    }
    this.#maxPublisherQueuedBytes = maxPublisherQueuedBytes;

    const maxInboundFrameBytes = options.maxInboundFrameBytes ?? DEFAULT_MAX_INBOUND_FRAME_BYTES;
    if (!Number.isFinite(maxInboundFrameBytes) || maxInboundFrameBytes <= 0) {
      throw new Error('UnixSocketPubSub maxInboundFrameBytes must be a positive finite number');
    }
    this.#maxInboundFrameBytes = maxInboundFrameBytes;

    const membershipAckTimeoutMs = options.membershipAckTimeoutMs ?? DEFAULT_MEMBERSHIP_ACK_TIMEOUT_MS;
    if (!Number.isFinite(membershipAckTimeoutMs) || membershipAckTimeoutMs <= 0) {
      throw new Error('UnixSocketPubSub membershipAckTimeoutMs must be a positive finite number');
    }
    this.#membershipAckTimeoutMs = membershipAckTimeoutMs;

    const brokerPathCheckIntervalMs = options.brokerPathCheckIntervalMs ?? DEFAULT_BROKER_PATH_CHECK_INTERVAL_MS;
    if (!Number.isFinite(brokerPathCheckIntervalMs) || brokerPathCheckIntervalMs <= 0) {
      throw new Error('UnixSocketPubSub brokerPathCheckIntervalMs must be a positive finite number');
    }
    this.#brokerPathCheckIntervalMs = brokerPathCheckIntervalMs;
  }

  override get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return ['push'];
  }

  /**
   * A nack redelivers only to the subscriber that nacked. The broker keeps no
   * pending list across processes, so a message a dead process held is lost.
   */
  override get redeliversUnacked(): boolean {
    return false;
  }

  get isBroker(): boolean {
    return this.#isBroker;
  }

  /** Number of remote clients currently connected to this broker. Always 0 for non-broker instances. */
  get remoteClientCount(): number {
    return this.#isBroker ? this.#brokerClients.size : 0;
  }

  /**
   * Atomically acquires or renews a filesystem-backed lease shared by every
   * UnixSocketPubSub instance in this socket directory.
   */
  async acquireLease(key: string, owner: string, ttlMs: number): Promise<{ acquired: boolean; owner?: string }> {
    this.#throwIfClosed();
    this.#validateLeaseTtl(ttlMs);
    return this.#trackLeaseOperation(
      this.#withLeaseMutation(key, async leasePath => {
        const existing = await this.#readLease(leasePath);
        if (existing && (await this.#isLeaseRecordLive(existing)) && existing.owner !== owner) {
          return { acquired: false, owner: existing.owner };
        }
        await this.#writeLease(leasePath, owner, ttlMs);
        return { acquired: true, owner };
      }),
    );
  }

  /** Reads the current lease owner, reclaiming an expired or dead-process record. */
  async getLeaseOwner(key: string): Promise<string | undefined> {
    this.#throwIfClosed();
    return this.#trackLeaseOperation(
      this.#withLeaseMutation(key, async leasePath => {
        const existing = await this.#readLease(leasePath);
        if (!existing) return undefined;
        if (!(await this.#isLeaseRecordLive(existing))) {
          await unlink(leasePath).catch(() => {});
          return undefined;
        }
        return existing.owner;
      }),
    );
  }

  /**
   * Releases the lease only when `owner` still matches the stored owner. A
   * release that started before close() runs to completion (close() awaits it):
   * shutdown fires releases and closes right after, and an aborted release
   * leaves the lease file behind until another process notices the holder died.
   */
  async releaseLease(key: string, owner: string): Promise<void> {
    this.#throwIfClosed();
    await this.#trackLeaseOperation(
      this.#withLeaseMutation(
        key,
        async leasePath => {
          const existing = await this.#readLease(leasePath);
          if (existing?.owner === owner) {
            await unlink(leasePath).catch(() => {});
          }
        },
        { finishAfterClose: true },
      ),
    );
  }

  /** Renews the lease only when it remains live and owned by `owner`. */
  async renewLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
    this.#throwIfClosed();
    this.#validateLeaseTtl(ttlMs);
    return this.#trackLeaseOperation(
      this.#withLeaseMutation(key, async leasePath => {
        const existing = await this.#readLease(leasePath);
        if (!existing || !(await this.#isLeaseRecordLive(existing)) || existing.owner !== owner) return false;
        await this.#writeLease(leasePath, owner, ttlMs);
        return true;
      }),
    );
  }

  /**
   * Transfers a live lease without leaving the key unowned. The owner check and
   * replacement are serialized by the same per-key filesystem mutation lock.
   */
  async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number): Promise<boolean> {
    this.#throwIfClosed();
    this.#validateLeaseTtl(ttlMs);
    return this.#trackLeaseOperation(
      this.#withLeaseMutation(key, async leasePath => {
        const existing = await this.#readLease(leasePath);
        if (!existing || !(await this.#isLeaseRecordLive(existing)) || existing.owner !== fromOwner) return false;
        await this.#writeLease(leasePath, toOwner, ttlMs);
        return true;
      }),
    );
  }

  async publish(
    topic: string,
    event: Omit<Event, 'id' | 'createdAt'>,
    options?: { localOnly?: boolean },
  ): Promise<void> {
    await this.#ensureStarted();

    // `localOnly` events stay entirely within the publishing process. They are
    // never serialized over a unix socket, so live methods on payload values
    // (e.g. `MastraModelOutput.getFullOutput`, `step.condition` functions on
    // serialized step graphs) survive intact. This is the semantic the agent's
    // execution-workflow relies on: the run result is delivered via
    // `workflows-finish` and includes the `MastraModelOutput` instance —
    // round-tripping it through the broker would strip its methods.
    if (options?.localOnly) {
      const localEvent: Event = {
        ...event,
        id: globalThis.crypto.randomUUID(),
        createdAt: new Date(),
        deliveryAttempt: 1,
      };
      this.#deliverLocal(topic, localEvent);
      return;
    }

    if (this.#isBroker) {
      await this.#publishFromBroker(topic, event, undefined, options?.localOnly);
      return;
    }

    const socket = this.#clientSocket;
    if (!socket || socket.destroyed) {
      await this.#ensureStarted(true);
    }
    await this.#sendToBroker({ type: 'publish', topic, event, localOnly: options?.localOnly });
  }

  async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
    const subscriptions = this.#subscriptions.get(topic) ?? new Map<EventCallback, LocalSubscription>();
    const existing = subscriptions.get(cb);
    if (existing && existing.group === options?.group) {
      await this.#ensureStarted();
      if (!this.#isBroker) {
        await this.#waitForPendingMembershipAcknowledgement(
          this.#subscribeWaiters,
          membershipKey(topic, existing.group),
        );
      }
      return;
    }
    if (existing) {
      await this.unsubscribe(topic, cb);
    }

    const group = options?.group;
    // A subscription that is mid-unsubscribe no longer holds the broker
    // membership, so it must not stop this one from subscribing.
    const hadMembership = [...subscriptions.values()].some(
      s => s.group === group && !this.#leavingSubscriptions.has(s),
    );
    const wasConnected = Boolean(this.#clientSocket && !this.#clientSocket.destroyed);
    subscriptions.set(cb, { callback: cb, group });
    this.#subscriptions.set(topic, subscriptions);

    try {
      await this.#ensureStarted();
      if (!this.#isBroker && wasConnected) {
        if (hadMembership) {
          await this.#waitForPendingMembershipAcknowledgement(this.#subscribeWaiters, membershipKey(topic, group));
        } else {
          await this.#sendSubscribeToBroker(topic, group);
        }
      }
    } catch (error) {
      subscriptions.delete(cb);
      if (subscriptions.size === 0) {
        this.#subscriptions.delete(topic);
      }
      throw error;
    }
  }

  async unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    const subscriptions = this.#subscriptions.get(topic);
    const subscription = subscriptions?.get(cb);
    if (!subscriptions || !subscription) return;

    const membershipWillEnd = ![...subscriptions.values()].some(
      candidate => candidate.callback !== cb && candidate.group === subscription.group,
    );
    if (membershipWillEnd && !this.#isBroker && this.#clientSocket && !this.#clientSocket.destroyed) {
      this.#leavingSubscriptions.add(subscription);
      try {
        await this.#sendUnsubscribeToBroker(topic, subscription.group);
        const membershipReplaced = [...subscriptions.values()].some(
          candidate => candidate.callback !== cb && candidate.group === subscription.group,
        );
        if (membershipReplaced) {
          await this.#sendSubscribeToBroker(topic, subscription.group);
        }
      } catch (error) {
        // A broker that is gone (or a pubsub that is closing) holds no
        // membership to remove, and reconnecting re-sends only the
        // subscriptions still registered locally. Finish the local cleanup
        // instead of failing teardown.
        if (!this.#closed && !isBrokerConnectionError(error)) throw error;
      } finally {
        this.#leavingSubscriptions.delete(subscription);
      }
    }

    subscriptions.delete(cb);
    if (subscriptions.size === 0) {
      this.#subscriptions.delete(topic);
    }
    if (membershipWillEnd && subscription.group !== undefined) {
      this.#localGroupCursors.delete(membershipKey(topic, subscription.group));
      this.#evictBrokerGroupCursor(topic, subscription.group);
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.#pendingWrites]);
  }

  /** Tracks filesystem mutations so close waits for their temporary files and locks to be removed. */
  #trackLeaseOperation<T>(operation: Promise<T>): Promise<T> {
    this.#pendingLeaseOperations.add(operation);
    operation.then(
      () => this.#pendingLeaseOperations.delete(operation),
      () => this.#pendingLeaseOperations.delete(operation),
    );
    return operation;
  }

  /** Rejects lease TTLs that cannot produce a finite future expiry. */
  #validateLeaseTtl(ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('UnixSocketPubSub lease ttlMs must be a positive finite number');
    }
  }

  /**
   * Creates the shared lease directories and records this process incarnation.
   * The marker is rewritten whenever it has gone missing: temp-directory cleaners
   * (macOS deletes `/tmp` files left unmodified for days) remove it under a
   * long-lived process, and without it every process, this one included, reads
   * this process's leases and mutation locks as abandoned.
   */
  async #ensureLeaseDirectories(): Promise<void> {
    await this.#ensureLeaseDirectoriesOnce();
    const marker = await this.#readJson<FileLeaseProcessMarker>(
      join(this.#leaseProcessDirectory, `${process.pid}.json`),
    );
    if (marker?.processNonce === PROCESS_NONCE) return;
    this.#leaseDirectoriesReady = undefined;
    await this.#ensureLeaseDirectoriesOnce();
  }

  async #ensureLeaseDirectoriesOnce(): Promise<void> {
    if (!this.#leaseDirectoriesReady) {
      this.#leaseDirectoriesReady = (async () => {
        await Promise.all([
          mkdir(this.#leaseDirectory, { recursive: true }),
          mkdir(this.#leaseMutationDirectory, { recursive: true }),
          mkdir(this.#leaseProcessDirectory, { recursive: true }),
        ]);
        const markerPath = join(this.#leaseProcessDirectory, `${process.pid}.json`);
        await this.#writeJsonAtomically(markerPath, { pid: process.pid, processNonce: PROCESS_NONCE });
      })().catch(error => {
        this.#leaseDirectoriesReady = undefined;
        throw error;
      });
    }
    await this.#leaseDirectoriesReady;
  }

  /**
   * Serializes one lease key's read-modify-write operation across processes.
   * Waiting for the mutation lock stops once the pubsub closes, unless
   * `finishAfterClose` is set, in which case it continues for up to
   * LEASE_RELEASE_CLOSE_GRACE_MS after close.
   */
  async #withLeaseMutation<T>(
    key: string,
    mutate: (leasePath: string) => Promise<T>,
    { finishAfterClose = false }: { finishAfterClose?: boolean } = {},
  ): Promise<T> {
    const throwIfAborted = () => {
      if (!finishAfterClose || Date.now() - this.#closedAt > LEASE_RELEASE_CLOSE_GRACE_MS) this.#throwIfClosed();
    };
    await this.#ensureLeaseDirectories();
    const fileName = leaseFileName(key);
    const leasePath = join(this.#leaseDirectory, `${fileName}.json`);
    const lockPath = join(this.#leaseMutationDirectory, `${fileName}.lock`);
    const lockRecord: FileLeaseMutationLock = {
      pid: process.pid,
      processNonce: PROCESS_NONCE,
      token: globalThis.crypto.randomUUID(),
    };

    while (true) {
      throwIfAborted();
      await this.#completeLeaseMutationRecoveries(lockPath, throwIfAborted);
      throwIfAborted();
      const candidatePath = `${lockPath}.${process.pid}.${globalThis.crypto.randomUUID()}.tmp`;
      await writeFile(candidatePath, JSON.stringify(lockRecord), { flag: 'wx' });
      let installed = false;
      try {
        await link(candidatePath, lockPath);
        installed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existingLock = await this.#readJson<FileLeaseMutationLock>(lockPath);
        if (!existingLock) {
          await delay(LEASE_LOCK_RETRY_MS);
          continue;
        }
        if (await this.#isLeaseMutationLockStale(existingLock)) {
          await this.#startLeaseMutationRecovery(lockPath, existingLock, throwIfAborted);
        } else {
          await delay(LEASE_LOCK_RETRY_MS);
        }
      } finally {
        await unlink(candidatePath).catch(() => {});
      }

      if (!installed) continue;
      let currentLock: FileLeaseMutationLock | undefined;
      try {
        await this.#completeLeaseMutationRecoveries(lockPath, throwIfAborted);
        throwIfAborted();
        currentLock = await this.#readJson<FileLeaseMutationLock>(lockPath);
      } catch (error) {
        const heldLock = await this.#readJson<FileLeaseMutationLock>(lockPath).catch(() => undefined);
        if (this.#sameLeaseMutationLock(heldLock, lockRecord)) {
          await unlink(lockPath).catch(() => {});
        }
        throw error;
      }
      if (this.#sameLeaseMutationLock(currentLock, lockRecord)) break;
    }

    try {
      return await mutate(leasePath);
    } finally {
      await this.#releaseLeaseMutationLock(lockPath, lockRecord);
    }
  }

  /** Returns the generation markers that block acquisition while stale-lock recovery is in progress. */
  async #leaseMutationRecoveryPaths(lockPath: string): Promise<string[]> {
    const recoveryDirectory = `${lockPath}.recoveries`;
    const names = await readdir(recoveryDirectory).catch(() => [] as string[]);
    return names.filter(name => name.endsWith('.marker')).map(name => join(recoveryDirectory, name));
  }

  /** Completes any in-progress recovery before acquisition or release touches the canonical lock path. */
  async #completeLeaseMutationRecoveries(
    lockPath: string,
    throwIfAborted = () => this.#throwIfClosed(),
  ): Promise<void> {
    while (true) {
      throwIfAborted();
      const recoveryPaths = await this.#leaseMutationRecoveryPaths(lockPath);
      if (recoveryPaths.length === 0) return;
      for (const recoveryPath of recoveryPaths) {
        await this.#completeLeaseMutationRecovery(lockPath, recoveryPath, throwIfAborted);
      }
      if ((await this.#leaseMutationRecoveryPaths(lockPath)).length > 0) {
        await delay(LEASE_LOCK_RETRY_MS);
      }
    }
  }

  /** Returns a stable generation name for both current and pre-token mutation-lock records. */
  async #leaseMutationLockGeneration(lock: FileLeaseMutationLock): Promise<string> {
    if (typeof lock.token === 'string') return lock.token;
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(lock)));
    return Buffer.from(digest).toString('hex');
  }

  #leaseMutationRecoveryOwner(): FileLeaseRecoveryOwner {
    return {
      pid: process.pid,
      processNonce: PROCESS_NONCE,
      token: this.#leaseRecoveryOwnerToken,
    };
  }

  async #isLeaseRecoveryOwnerLive(owner: FileLeaseRecoveryOwner): Promise<boolean> {
    if (!Number.isInteger(owner.pid) || typeof owner.processNonce !== 'string' || typeof owner.token !== 'string') {
      return false;
    }
    if (owner.pid === process.pid && owner.processNonce === PROCESS_NONCE) {
      return LIVE_LEASE_RECOVERY_OWNERS.has(owner.token);
    }
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false;
      if (code !== 'EPERM') throw error;
    }
    const marker = await this.#readJson<FileLeaseProcessMarker>(join(this.#leaseProcessDirectory, `${owner.pid}.json`));
    return marker?.processNonce === owner.processNonce;
  }

  async #publishLeaseRecoveryOwner(ownerPath: string, owner: FileLeaseRecoveryOwner): Promise<boolean> {
    const candidatePath = `${ownerPath}.${process.pid}.${globalThis.crypto.randomUUID()}.tmp`;
    try {
      await writeFile(candidatePath, JSON.stringify(owner), { flag: 'wx' });
      await link(candidatePath, ownerPath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOENT') return false;
      throw error;
    } finally {
      await unlink(candidatePath).catch(() => {});
    }
  }

  /** Elects one immutable owner generation to finish a stale-lock recovery. */
  async #ownsLeaseMutationRecovery(recoveryPath: string, throwIfAborted: () => void): Promise<boolean> {
    const ownerDirectory = `${recoveryPath}.owners`;
    const self = this.#leaseMutationRecoveryOwner();
    const recoveryStillExists = async () => {
      try {
        await stat(recoveryPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    };
    if (!(await recoveryStillExists())) return false;
    await mkdir(ownerDirectory, { recursive: true });

    while (true) {
      throwIfAborted();
      if (!(await recoveryStillExists())) {
        await this.#removeLeaseRecoveryOwners(ownerDirectory);
        return false;
      }
      let ownerNames: string[];
      try {
        ownerNames = (await readdir(ownerDirectory))
          .filter(name => /^\d+\.json$/.test(name))
          .sort((first, second) => Number(first.slice(0, -5)) - Number(second.slice(0, -5)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      const latestName = ownerNames.at(-1);
      if (latestName) {
        const latestOwner = await this.#readJson<FileLeaseRecoveryOwner>(join(ownerDirectory, latestName));
        if (latestOwner && (await this.#isLeaseRecoveryOwnerLive(latestOwner))) {
          return (
            latestOwner.token === self.token &&
            latestOwner.processNonce === self.processNonce &&
            latestOwner.pid === self.pid
          );
        }
      }

      if (!(await recoveryStillExists())) {
        await this.#removeLeaseRecoveryOwners(ownerDirectory);
        return false;
      }
      const nextGeneration = latestName ? Number(latestName.slice(0, -5)) + 1 : 0;
      if (await this.#publishLeaseRecoveryOwner(join(ownerDirectory, `${nextGeneration}.json`), self)) {
        return true;
      }
    }
  }

  /** Creates the immutable recovery marker before electing the generation's recovery owner. */
  async #startLeaseMutationRecovery(
    lockPath: string,
    expected: FileLeaseMutationLock,
    throwIfAborted: () => void,
  ): Promise<void> {
    const recoveryDirectory = `${lockPath}.recoveries`;
    const recoveryPath = join(recoveryDirectory, `${await this.#leaseMutationLockGeneration(expected)}.marker`);
    await mkdir(recoveryDirectory, { recursive: true });

    const current = await this.#readJson<FileLeaseMutationLock>(lockPath);
    if (!this.#sameLeaseMutationLock(current, expected)) return;
    try {
      await link(lockPath, recoveryPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code !== 'EEXIST') throw error;
    }
    await this.#completeLeaseMutationRecovery(lockPath, recoveryPath, throwIfAborted);
  }

  /** Removes one stale generation; every other contender waits while its marker remains. */
  async #completeLeaseMutationRecovery(
    lockPath: string,
    recoveryPath: string,
    throwIfAborted: () => void,
  ): Promise<void> {
    if (!(await this.#ownsLeaseMutationRecovery(recoveryPath, throwIfAborted))) return;
    const expectedGeneration = basename(recoveryPath, '.marker');
    const expected = await this.#readJson<FileLeaseMutationLock>(recoveryPath);
    if (
      !expected ||
      (await this.#leaseMutationLockGeneration(expected)) !== expectedGeneration ||
      !(await this.#isLeaseMutationLockStale(expected))
    ) {
      await this.#removeLeaseMutationRecovery(recoveryPath);
      return;
    }

    const current = await this.#readJson<FileLeaseMutationLock>(lockPath);
    if (!this.#sameLeaseMutationLock(current, expected)) {
      await this.#removeLeaseMutationRecovery(recoveryPath);
      return;
    }

    const isolatedPath = `${recoveryPath}.${this.#leaseRecoveryOwnerToken}.isolated`;
    try {
      await rename(lockPath, isolatedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const isolated = await this.#readJson<FileLeaseMutationLock>(isolatedPath);
    if (isolated && !this.#sameLeaseMutationLock(isolated, expected)) {
      await link(isolatedPath, lockPath).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
      throw new Error('UnixSocketPubSub lease recovery isolated an unexpected mutation lock');
    }
    await unlink(isolatedPath).catch(() => {});
    await this.#removeLeaseMutationRecovery(recoveryPath);
  }

  async #removeLeaseMutationRecovery(recoveryPath: string): Promise<void> {
    await unlink(recoveryPath).catch(() => {});
    await this.#removeLeaseRecoveryOwners(`${recoveryPath}.owners`);
  }

  /**
   * A contender that saw the marker before it was unlinked can still be writing an owner candidate here.
   * Leave the directory to it: its next marker check fails and it removes the directory itself.
   */
  async #removeLeaseRecoveryOwners(ownerDirectory: string): Promise<void> {
    await rm(ownerDirectory, { recursive: true, force: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
    });
  }

  /** Releases this holder's immutable lock generation after any earlier recovery has completed. */
  async #releaseLeaseMutationLock(lockPath: string, expected: FileLeaseMutationLock): Promise<void> {
    if (!this.#closed) await this.#completeLeaseMutationRecoveries(lockPath);
    const current = await this.#readJson<FileLeaseMutationLock>(lockPath);
    if (this.#sameLeaseMutationLock(current, expected)) {
      await unlink(lockPath).catch(() => {});
    }
  }

  /** Compares mutation-lock identities without relying on a reusable pathname. */
  #sameLeaseMutationLock(first: FileLeaseMutationLock | undefined, second: FileLeaseMutationLock | undefined): boolean {
    return (
      first !== undefined &&
      second !== undefined &&
      first.pid === second.pid &&
      first.processNonce === second.processNonce &&
      first.token === second.token
    );
  }

  /** Detects abandoned mutation locks using both PID liveness and process incarnation. */
  async #isLeaseMutationLockStale(lock: FileLeaseMutationLock): Promise<boolean> {
    if (!Number.isInteger(lock.pid) || typeof lock.processNonce !== 'string') return true;
    try {
      process.kill(lock.pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return true;
      if (code !== 'EPERM') throw error;
    }
    const marker = await this.#readJson<FileLeaseProcessMarker>(join(this.#leaseProcessDirectory, `${lock.pid}.json`));
    return marker?.processNonce !== lock.processNonce;
  }

  /** Reads and validates a persisted lease record. */
  async #readLease(leasePath: string): Promise<FileLeaseRecord | undefined> {
    const record = await this.#readJson<FileLeaseRecord>(leasePath);
    if (
      !record ||
      typeof record.owner !== 'string' ||
      !Number.isFinite(record.expiresAt) ||
      !Number.isInteger(record.pid) ||
      typeof record.processNonce !== 'string'
    ) {
      return undefined;
    }
    return record;
  }

  /** Verifies that a lease is unexpired and still belongs to the recorded process incarnation. */
  async #isLeaseRecordLive(record: FileLeaseRecord): Promise<boolean> {
    if (record.expiresAt <= Date.now()) return false;
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false;
      if (code !== 'EPERM') throw error;
    }
    const marker = await this.#readJson<FileLeaseProcessMarker>(
      join(this.#leaseProcessDirectory, `${record.pid}.json`),
    );
    return marker?.processNonce === record.processNonce;
  }

  /** Persists a lease for this process incarnation with a refreshed expiry. */
  async #writeLease(leasePath: string, owner: string, ttlMs: number): Promise<void> {
    await this.#writeJsonAtomically(leasePath, {
      owner,
      expiresAt: Date.now() + ttlMs,
      pid: process.pid,
      processNonce: PROCESS_NONCE,
    } satisfies FileLeaseRecord);
  }

  /** Reads JSON while treating missing or partially written files as absent. */
  async #readJson<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  /** Replaces a JSON file atomically so readers never observe partial contents. */
  async #writeJsonAtomically(path: string, value: unknown): Promise<void> {
    const tempPath = `${path}.${process.pid}.${globalThis.crypto.randomUUID()}.tmp`;
    await writeFile(tempPath, JSON.stringify(value), { flag: 'wx' });
    try {
      await rename(tempPath, path);
    } finally {
      await unlink(tempPath).catch(() => {});
    }
  }

  #hasLocalMembership(topic: string, group?: string): boolean {
    return [...(this.#subscriptions.get(topic)?.values() ?? [])].some(subscription => subscription.group === group);
  }

  #localGroups(topic: string): string[] {
    return [
      ...new Set(
        [...(this.#subscriptions.get(topic)?.values() ?? [])]
          .map(subscription => subscription.group)
          .filter((group): group is string => group !== undefined),
      ),
    ];
  }

  async close(): Promise<void> {
    if (!this.#closed) this.#closedAt = Date.now();
    this.#closed = true;
    this.#subscriptions.clear();
    this.#localGroupCursors.clear();
    this.#brokerGroupCursors.clear();

    this.#clientSocket?.destroy();
    this.#clientSocket = undefined;
    this.#rejectMembershipWaiters(new Error('UnixSocketPubSub is closed'));
    this.#stopBrokerPathCheck();

    // Remove the socket path while the server is still listening: nothing
    // treats a live socket as dead, so if the path still has our identity
    // here it is ours. If it doesn't, another broker replaced it.
    if (this.#isBroker) {
      await this.#removeSocketPathIf(this.#serverIdentity);
    }

    const clientClosures = [...this.#brokerClients.values()].map(
      client =>
        new Promise<void>(resolve => {
          if (client.socket.destroyed) {
            this.#removeBrokerClient(client);
            resolve();
            return;
          }
          client.socket.once('close', resolve);
          this.#removeBrokerClient(client);
        }),
    );
    await Promise.allSettled(clientClosures);

    if (this.#server) {
      // The server is bound to a private path, so libuv's unlink-on-close
      // removes only that name, never whatever now sits at socketPath.
      await closeServer(this.#server);
      this.#server = undefined;
    }
    this.#serverIdentity = undefined;

    await Promise.allSettled([...this.#pendingLeaseOperations]);
    LIVE_LEASE_RECOVERY_OWNERS.delete(this.#leaseRecoveryOwnerToken);

    this.#isBroker = false;
  }

  /** Removes socketPath only if it still has `identity`, so nobody deletes a socket file they did not prove is theirs or dead. */
  async #removeSocketPathIf(identity: FileIdentity | undefined): Promise<void> {
    const current = await fileIdentity(this.socketPath).catch(() => undefined);
    if (sameIdentity(current, identity)) {
      await unlink(this.socketPath).catch(() => {});
    }
  }

  async #ensureStarted(forceReconnect = false): Promise<void> {
    if (this.#closed) {
      throw new Error('UnixSocketPubSub is closed');
    }
    // A forced reconnect replaces a client connection. It must never demote a
    // live broker, which would then connect to its own server as a client.
    if (this.#isBroker || (!forceReconnect && this.#clientSocket && !this.#clientSocket.destroyed)) {
      return;
    }
    if (this.#starting) {
      return this.#starting;
    }

    this.#starting = this.#start(forceReconnect).finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #start(forceReconnect: boolean): Promise<void> {
    if (forceReconnect) {
      this.#clientSocket?.destroy();
      this.#clientSocket = undefined;
      this.#isBroker = false;
    }

    this.#throwIfClosed();
    await mkdir(dirname(this.socketPath), { recursive: true });

    let retries = 0;
    for (;;) {
      this.#throwIfClosed();
      let code: string | undefined;
      try {
        await this.#connectClient();
        this.#throwIfClosed();
        return;
      } catch (error) {
        if (this.#closed) {
          await this.close();
          throw new Error('UnixSocketPubSub is closed');
        }
        code = (error as NodeJS.ErrnoException).code;
        // EAGAIN (Linux) means the broker's accept backlog is full, and a
        // connection that drops while resubscribing reached a broker that was
        // closing. Neither proves the socket dead: retry, never elect.
        if (code === 'EAGAIN' || isBrokerConnectionError(error)) {
          if (retries >= CONNECT_RETRY_DELAYS_MS.length) throw error;
          await delay(CONNECT_RETRY_DELAYS_MS[retries++]!);
          continue;
        }
        if (code !== 'ENOENT' && code !== 'ECONNREFUSED' && code !== 'ENOTSOCK') throw error;
      }

      if (code === 'ENOENT') {
        // Nothing at the path: publish our own socket there unless another
        // instance gets there first, in which case connect to it.
        if (await this.#bindIfAbsent()) return;
        continue;
      }
      if (retries < CONNECT_RETRY_DELAYS_MS.length && code !== 'ENOTSOCK') {
        await delay(CONNECT_RETRY_DELAYS_MS[retries++]!);
        continue;
      }
      await this.#electBroker();
      return;
    }
  }

  #throwIfClosed() {
    if (this.#closed) {
      throw new Error('UnixSocketPubSub is closed');
    }
  }

  /**
   * Becomes the broker only if nothing is at socketPath. The socket is bound
   * at a private name and hard-linked into place: link() fails with EEXIST
   * rather than replacing, so this never takes over another broker's path.
   * The private name also matters on close, because libuv unlinks a pipe
   * server's bound path by name, which would otherwise delete whichever
   * broker's file is at socketPath by then.
   */
  async #bindIfAbsent(): Promise<boolean> {
    const { server, privatePath } = await this.#listenAtPrivatePath();
    let published = false;
    try {
      const identity = await fileIdentity(privatePath);
      try {
        await link(privatePath, this.socketPath);
        published = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
      this.#server = server;
      this.#serverIdentity = identity;
      this.#isBroker = true;
      this.#startBrokerPathCheck();
    } finally {
      await unlink(privatePath).catch(() => {});
      if (!published) await closeServer(server);
    }
    if (this.#closed) {
      await this.close();
      throw new Error('UnixSocketPubSub is closed');
    }
    return true;
  }

  /**
   * The socket path limit applies to the whole path, so the private name is
   * shortened when the directory leaves less than 13 bytes, but never below
   * the shared basename: wherever the shared path binds, the private path
   * does too. Short names can collide with another candidate or a leftover
   * file, so a taken name is retried.
   */
  async #listenAtPrivatePath(): Promise<{ server: net.Server; privatePath: string }> {
    const sharedName = basename(this.socketPath);
    const sharedNameLength = Buffer.byteLength(sharedName);
    const room = MAX_SOCKET_PATH_BYTES - (Buffer.byteLength(this.socketPath) - sharedNameLength);
    const nameLength = Math.min(13, Math.max(sharedNameLength, room));
    for (let attempt = 1; ; attempt++) {
      const hex = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(6))).toString('hex');
      const name = nameLength > 1 ? `.${hex.slice(0, nameLength - 1)}` : hex.slice(0, 1);
      if (name === sharedName) continue;
      // join() normalizes `.`-equivalent directories away, and listen() reads
      // a bare numeric-looking name such as `.28381e422682` as a TCP port.
      const joined = join(dirname(this.socketPath), name);
      const privatePath = joined.includes(sep) ? joined : `.${sep}${joined}`;
      try {
        return { server: await this.#listen(privatePath), privatePath };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 5) throw error;
      }
    }
  }

  #listen(path: string): Promise<net.Server> {
    return new Promise((resolve, reject) => {
      const server = net.createServer(socket => this.#handleBrokerClient(socket));
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(server);
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(path);
    });
  }

  #startBrokerPathCheck() {
    this.#stopBrokerPathCheck();
    this.#brokerPathCheckTimer = setInterval(() => void this.#checkBrokerPath(), this.#brokerPathCheckIntervalMs);
    this.#brokerPathCheckTimer.unref?.();
  }

  #stopBrokerPathCheck() {
    if (this.#brokerPathCheckTimer) clearInterval(this.#brokerPathCheckTimer);
    this.#brokerPathCheckTimer = undefined;
  }

  /**
   * Hands over if socketPath no longer leads to this broker. A broker whose
   * file was deleted or replaced still serves its connected clients, but no
   * new instance can reach it, so they form a separate group that never
   * hears the others' events.
   */
  async #checkBrokerPath(): Promise<void> {
    if (!this.#isBroker || this.#closed || this.#relinquishing) return;
    const identity = this.#serverIdentity;
    let current: FileIdentity | undefined;
    try {
      current = await fileIdentity(this.socketPath);
    } catch {
      return;
    }
    if (!this.#isBroker || this.#closed || this.#serverIdentity !== identity || sameIdentity(current, identity)) return;
    this.#relinquishing = this.#relinquishBroker().finally(() => {
      this.#relinquishing = undefined;
    });
    await this.#relinquishing;
  }

  /** Stops serving and rejoins through normal election; dropped clients do the same. */
  async #relinquishBroker(): Promise<void> {
    const server = this.#server;
    this.#stopBrokerPathCheck();
    this.#isBroker = false;
    this.#server = undefined;
    this.#serverIdentity = undefined;
    this.#brokerGroupCursors.clear();
    for (const client of [...this.#brokerClients.values()]) this.#removeBrokerClient(client);
    if (server) await closeServer(server);
    if (!this.#closed) await this.#recoverClientConnection();
  }

  #connectClient(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const onError = (error: Error) => {
        socket.off('connect', onConnect);
        reject(error);
      };
      const onConnect = () => {
        socket.off('error', onError);
        this.#clientSocket = socket;
        this.#isBroker = false;
        readFrames(socket, frame => this.#handleServerFrame(socket, frame), this.#maxInboundFrameBytes);
        // NOTE: keep this exact message in sync with isBrokerConnectionError.
        socket.on('close', () =>
          this.#handleClientDisconnect(socket, new Error('UnixSocketPubSub broker connection closed')),
        );
        socket.on('error', error => this.#handleClientDisconnect(socket, error));
        void this.#resubscribeClient(socket).then(resolve, reject);
      };

      socket.once('error', onError);
      socket.once('connect', onConnect);
    });
  }

  /**
   * Re-registers memberships on a connection that `#start` is still setting
   * up. Frames go straight to `socket`: the usual reconnect-and-retry path
   * would wait on the in-flight start, which is waiting on this, and hang
   * forever if the broker drops the connection mid-resubscribe.
   */
  async #resubscribeClient(socket: net.Socket) {
    for (const [topic, subscriptions] of this.#subscriptions) {
      const groups = new Set(
        [...subscriptions.values()]
          .filter(subscription => !this.#leavingSubscriptions.has(subscription))
          .map(subscription => subscription.group),
      );
      for (const group of groups) {
        await this.#sendMembershipFrameToBroker({ type: 'subscribe', topic, group }, this.#subscribeWaiters, socket);
      }
    }
  }

  #handleClientDisconnect(socket: net.Socket, error: Error) {
    if (this.#clientSocket !== socket) return;
    this.#clientSocket = undefined;
    this.#rejectMembershipWaiters(error);
    if (!this.#closed) {
      void this.#recoverClientConnection();
    }
  }

  async #recoverClientConnection(): Promise<void> {
    if (this.#recovering) return this.#recovering;
    this.#recovering = this.#recoverClientConnectionLoop().finally(() => {
      this.#recovering = undefined;
    });
    return this.#recovering;
  }

  async #recoverClientConnectionLoop(): Promise<void> {
    while (!this.#closed && !this.#isBroker && !(this.#clientSocket && !this.#clientSocket.destroyed)) {
      try {
        await this.#ensureStarted(true);
        return;
      } catch {
        if (this.#closed) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  }

  /**
   * Serializes broker election across processes using an exclusive lock file.
   * This is the only place a socket file is removed by anyone but its own
   * broker: the lock winner removes it only after a connect under the lock is
   * refused and the file is still the one it probed. Losers wait, then
   * connect as clients to the newly elected broker.
   */
  async #electBroker(): Promise<void> {
    const lockPath = this.socketPath + '.elect';
    let lockFd: FileHandle | undefined;
    try {
      lockFd = await open(lockPath, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        if (await this.#isElectionLockStale(lockPath)) {
          await unlink(lockPath).catch(() => {});
          throw new Error('Stale broker election lock removed');
        }
        await new Promise(resolve => setTimeout(resolve, 150));
        try {
          await this.#connectClient();
          this.#throwIfClosed();
          return;
        } catch {
          throw new Error('Broker election in progress by another process');
        }
      }
      throw e;
    }

    const lockIdentity = await lockFd
      .stat()
      .then(({ dev, ino }) => ({ dev, ino }))
      .catch(() => undefined);
    try {
      const probed = await fileIdentity(this.socketPath);
      // Re-check: a previous election round may have installed a broker
      // between our initial connectClient() and acquiring this lock.
      try {
        await this.#connectClient();
        this.#throwIfClosed();
        return;
      } catch (error) {
        this.#throwIfClosed();
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ECONNREFUSED' && code !== 'ENOENT' && code !== 'ENOTSOCK') throw error;
      }
      if (probed) await this.#removeSocketPathIf(probed);
      if (await this.#bindIfAbsent()) return;
      // Another instance published its socket after the removal.
      await this.#connectClient();
      this.#throwIfClosed();
    } finally {
      await lockFd.close().catch(() => {});
      // Only remove the lock if it is still ours; a waiter may have replaced a lock it judged stale.
      const currentLock = await fileIdentity(lockPath).catch(() => undefined);
      if (sameIdentity(currentLock, lockIdentity)) await unlink(lockPath).catch(() => {});
    }
  }

  async #isElectionLockStale(lockPath: string): Promise<boolean> {
    try {
      const lockStat = await stat(lockPath);
      return Date.now() - lockStat.mtimeMs > 2000;
    } catch {
      return true;
    }
  }

  async #sendSubscribeToBroker(topic: string, group?: string): Promise<void> {
    await this.#sendMembershipFrameToBroker({ type: 'subscribe', topic, group }, this.#subscribeWaiters);
  }

  async #sendUnsubscribeToBroker(topic: string, group?: string): Promise<void> {
    await this.#sendMembershipFrameToBroker({ type: 'unsubscribe', topic, group }, this.#unsubscribeWaiters);
  }

  async #sendMembershipFrameToBroker(
    frame: Extract<ClientFrame, { type: 'subscribe' | 'unsubscribe' }>,
    waiterMap: Map<string, MembershipWaiter[]>,
    socket?: net.Socket,
  ): Promise<void> {
    const key = membershipKey(frame.topic, frame.group);
    let waiter: MembershipWaiter | undefined;
    let acknowledged!: Promise<void>;
    // Register a fresh waiter before every send attempt. A failed write tears
    // down the connection, which rejects all waiters with that write error; a
    // retry against a re-elected broker must not inherit the stale rejection.
    const registerWaiter = () => {
      if (waiter) {
        const waiters = waiterMap.get(key);
        const index = waiters?.indexOf(waiter) ?? -1;
        if (index !== -1) waiters!.splice(index, 1);
        if (waiters?.length === 0) waiterMap.delete(key);
      }
      acknowledged = new Promise<void>((resolve, reject) => {
        waiter = { resolve, reject };
        const waiters = waiterMap.get(key) ?? [];
        waiters.push(waiter);
        waiterMap.set(key, waiters);
      });
      // The waiter can be rejected by a disconnect while the send is still in
      // flight, before `await acknowledged` below attaches a handler. Observe
      // it now so that rejection is never reported as unhandled.
      acknowledged.catch(() => {});
    };
    try {
      if (socket) {
        registerWaiter();
        await this.#writePublisherFrame(socket, frame);
      } else {
        await this.#sendToBroker(frame, registerWaiter);
      }
    } catch (error) {
      this.#settleMembershipWaiters(waiterMap, key, error instanceof Error ? error : new Error(String(error)));
    }
    // Brokers on an older protocol version accept subscribe/unsubscribe frames
    // but never acknowledge them. Waiting unboundedly would deadlock every
    // newer client that connects to such a broker, so after the timeout we
    // resolve best-effort: the membership change was applied broker-side, only
    // the ack is missing. Settling clears the waiter map, so a late ack (or
    // this timer firing after a real ack) is a no-op.
    const ackTimeout = setTimeout(() => {
      this.#settleMembershipWaiters(waiterMap, key);
    }, this.#membershipAckTimeoutMs);
    ackTimeout.unref?.();
    try {
      await acknowledged;
    } finally {
      clearTimeout(ackTimeout);
    }
  }

  #waitForPendingMembershipAcknowledgement(waiterMap: Map<string, MembershipWaiter[]>, key: string): Promise<void> {
    const waiters = waiterMap.get(key);
    if (!waiters) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  }

  #settleMembershipWaiters(waiterMap: Map<string, MembershipWaiter[]>, key: string, error?: Error) {
    const waiters = waiterMap.get(key);
    waiterMap.delete(key);
    if (error) {
      waiters?.forEach(waiter => waiter.reject(error));
      return;
    }
    waiters?.forEach(waiter => waiter.resolve());
  }

  #rejectMembershipWaiters(error: Error) {
    for (const waiterMap of [this.#subscribeWaiters, this.#unsubscribeWaiters]) {
      for (const key of waiterMap.keys()) {
        this.#settleMembershipWaiters(waiterMap, key, error);
      }
    }
  }

  #handleBrokerClient(socket: net.Socket) {
    // A connection accepted while closing would keep server.close() waiting forever.
    if (this.#closed) {
      socket.destroy();
      return;
    }
    const client: BrokerClient = {
      socket,
      subscriptions: new Set(),
      writeChain: Promise.resolve(),
      queuedBytes: 0,
    };
    this.#brokerClients.set(socket, client);
    readFrames(
      socket,
      frame => {
        const clientFrame = frame as ClientFrame;
        if (clientFrame.type === 'subscribe') {
          client.subscriptions.add(membershipKey(clientFrame.topic, clientFrame.group));
          this.#enqueueBrokerClientWrite(client, {
            type: 'subscribed',
            topic: clientFrame.topic,
            ...(clientFrame.group !== undefined ? { group: clientFrame.group } : {}),
          });
        } else if (clientFrame.type === 'unsubscribe') {
          client.subscriptions.delete(membershipKey(clientFrame.topic, clientFrame.group));
          if (clientFrame.group !== undefined) {
            this.#evictBrokerGroupCursor(clientFrame.topic, clientFrame.group);
          }
          this.#enqueueBrokerClientWrite(client, {
            type: 'unsubscribed',
            topic: clientFrame.topic,
            ...(clientFrame.group !== undefined ? { group: clientFrame.group } : {}),
          });
        } else if (clientFrame.type === 'publish') {
          void this.#publishFromBroker(clientFrame.topic, clientFrame.event, client, clientFrame.localOnly);
        }
      },
      this.#maxInboundFrameBytes,
    );
    socket.on('close', () => this.#removeBrokerClient(client));
    socket.on('error', () => this.#removeBrokerClient(client));
  }

  #enqueueBrokerClientWrite(client: BrokerClient, frame: ServerFrame) {
    if (this.#brokerClients.get(client.socket) !== client || client.socket.destroyed) return;

    const serializedFrame = serializeFrame(frame);
    const queuedBytes = Buffer.byteLength(serializedFrame);
    if (client.queuedBytes + queuedBytes > this.#maxRemoteClientQueuedBytes) {
      this.#removeBrokerClient(client);
      return;
    }

    client.queuedBytes += queuedBytes;

    const write = client.writeChain
      .catch(() => {})
      .then(async () => {
        if (this.#brokerClients.get(client.socket) !== client || client.socket.destroyed) return;
        await writeSerializedFrame(client.socket, serializedFrame);
      })
      .catch(() => {
        this.#removeBrokerClient(client);
      })
      .finally(() => {
        client.queuedBytes = Math.max(0, client.queuedBytes - queuedBytes);
      });

    client.writeChain = write;
    this.#pendingWrites.add(write);
    void write.finally(() => this.#pendingWrites.delete(write));
  }

  #evictBrokerGroupCursor(topic: string, group: string) {
    const key = membershipKey(topic, group);
    if (this.#hasLocalMembership(topic, group)) return;
    if ([...this.#brokerClients.values()].some(client => client.subscriptions.has(key))) return;
    this.#brokerGroupCursors.delete(key);
  }

  #removeBrokerClient(client: BrokerClient) {
    if (this.#brokerClients.get(client.socket) !== client) return;
    const subscriptions = [...client.subscriptions];
    this.#brokerClients.delete(client.socket);
    client.subscriptions.clear();
    for (const subscription of subscriptions) {
      const [topic, group] = JSON.parse(subscription) as [string, string | null];
      if (group !== null) this.#evictBrokerGroupCursor(topic, group);
    }
    client.queuedBytes = 0;
    client.writeChain = Promise.resolve();
    if (!client.socket.destroyed) {
      client.socket.destroy();
    }
  }

  #handleServerFrame(socket: net.Socket, frame: ServerFrame) {
    // Membership acks are only meaningful from the current connection. A late
    // ack from a replaced socket must not settle a waiter for a retried frame.
    if ((frame.type === 'subscribed' || frame.type === 'unsubscribed') && socket !== this.#clientSocket) return;
    if (frame.type === 'subscribed') {
      this.#settleMembershipWaiters(this.#subscribeWaiters, membershipKey(frame.topic, frame.group));
      return;
    }
    if (frame.type === 'unsubscribed') {
      this.#settleMembershipWaiters(this.#unsubscribeWaiters, membershipKey(frame.topic, frame.group));
      return;
    }
    if (frame.type !== 'event') return;
    // `createdAt` is already a Date — the codec rehydrates it during JSON.parse
    // in `readFrames`. No ad-hoc conversion needed.
    if (frame.group !== undefined) {
      this.#deliverLocalGroup(frame.topic, frame.group, frame.event);
    } else {
      this.#deliverLocalFanout(frame.topic, frame.event);
    }
  }

  async #publishFromBroker(
    topic: string,
    event: Omit<Event, 'id' | 'createdAt'>,
    sourceClient?: BrokerClient,
    localOnly?: boolean,
  ) {
    const brokerEvent: Event = {
      ...event,
      id: globalThis.crypto.randomUUID(),
      createdAt: new Date(),
      deliveryAttempt: 1,
    };

    this.#deliverLocalFanout(topic, brokerEvent);

    // `localOnly` events are scoped to the publishing instance. Client-side
    // localOnly publishes bypass the broker entirely, so this branch only
    // protects compatibility with older clients that may still send the flag.
    if (localOnly) {
      if (sourceClient && sourceClient.subscriptions.has(membershipKey(topic)) && !sourceClient.socket.destroyed) {
        this.#enqueueBrokerClientWrite(sourceClient, { type: 'event', topic, event: brokerEvent });
      }
      return;
    }

    const fanoutFrame: ServerFrame = { type: 'event', topic, event: brokerEvent };
    for (const client of this.#brokerClients.values()) {
      if (!client.subscriptions.has(membershipKey(topic)) || client.socket.destroyed) continue;
      this.#enqueueBrokerClientWrite(client, fanoutFrame);
    }

    const groups = new Set(this.#localGroups(topic));
    for (const client of this.#brokerClients.values()) {
      for (const subscription of client.subscriptions) {
        const [subscriptionTopic, group] = JSON.parse(subscription) as [string, string | null];
        if (subscriptionTopic === topic && group !== null) groups.add(group);
      }
    }

    for (const group of groups) {
      const members: Array<'local' | BrokerClient> = [];
      if (this.#hasLocalMembership(topic, group)) members.push('local');
      for (const client of this.#brokerClients.values()) {
        if (client.subscriptions.has(membershipKey(topic, group)) && !client.socket.destroyed) members.push(client);
      }
      if (members.length === 0) continue;
      const key = membershipKey(topic, group);
      const cursor = this.#brokerGroupCursors.get(key) ?? 0;
      const member = members[cursor % members.length]!;
      this.#brokerGroupCursors.set(key, (cursor + 1) % members.length);
      if (member === 'local') {
        this.#deliverLocalGroup(topic, group, brokerEvent);
      } else {
        this.#enqueueBrokerClientWrite(member, { type: 'event', topic, event: brokerEvent, group });
      }
    }
  }

  #deliverLocal(topic: string, event: Event) {
    this.#deliverLocalFanout(topic, event);
    for (const group of this.#localGroups(topic)) {
      this.#deliverLocalGroup(topic, group, event);
    }
  }

  #deliverLocalFanout(topic: string, event: Event) {
    for (const subscription of this.#subscriptions.get(topic)?.values() ?? []) {
      if (subscription.group !== undefined) continue;
      this.#invokeLocalCallback(topic, event, subscription.callback, subscription.group, 0);
    }
  }

  #deliverLocalGroup(topic: string, group: string, event: Event) {
    const members = [...(this.#subscriptions.get(topic)?.values() ?? [])].filter(
      subscription => subscription.group === group,
    );
    if (members.length === 0) return;
    const key = membershipKey(topic, group);
    const cursor = this.#localGroupCursors.get(key) ?? 0;
    const member = members[cursor % members.length]!;
    this.#localGroupCursors.set(key, (cursor + 1) % members.length);
    this.#invokeLocalCallback(topic, event, member.callback, group, 0);
  }

  #invokeLocalCallback(topic: string, event: Event, cb: EventCallback, group: string | undefined, attempt: number) {
    let nacked = false;
    const nack = async () => {
      if (nacked || this.#closed) return;
      nacked = true;
      if (attempt >= MAX_LOCAL_REDELIVERIES) return;
      const currentSubscription = this.#subscriptions.get(topic)?.get(cb);
      if (!currentSubscription || currentSubscription.group !== group) return;
      const timer = setTimeout(
        () => {
          if (this.#closed) return;
          const currentSubscription = this.#subscriptions.get(topic)?.get(cb);
          if (!currentSubscription || currentSubscription.group !== group) return;
          const redeliveredEvent: Event = {
            ...event,
            deliveryAttempt: (event.deliveryAttempt ?? 1) + 1,
          };
          this.#invokeLocalCallback(topic, redeliveredEvent, cb, group, attempt + 1);
        },
        REDELIVERY_DELAY_MS * (attempt + 1),
      );
      // Unrefed so a queued redelivery never holds the event loop open at
      // shutdown. The trade-off: an in-flight redelivery during process exit
      // is silently dropped. That's acceptable because the consumer (WEP)
      // is itself shutting down and the workflow will be re-driven from
      // durable state on the next start.
      timer.unref?.();
    };
    try {
      const result = (cb as (event: Event, ack: () => Promise<void>, nack: () => Promise<void>) => unknown)(
        event,
        async () => {},
        nack,
      );
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {});
      }
    } catch {
      // Ignore subscriber failures so one callback cannot poison topic delivery.
    }
  }

  async #sendToBroker(frame: ClientFrame, beforeAttempt?: () => void) {
    // If the broker died mid-write (EPIPE) or while election is rotating, we
    // reconnect and retry. The first attempt is the normal path. Each retry
    // forces a fresh broker resolution. Retry budget is bounded so a truly
    // unreachable broker still errors instead of looping forever. Once the
    // pubsub is closed, failures surface as a closed-transport error rather
    // than the raw socket error.
    const maxRetries = 3;
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (attempt === 0) {
          beforeAttempt?.();
          await this.#sendToActiveBroker(frame);
        } else {
          if (this.#closed) throw closedError(lastError);
          const failedSocket = this.#clientSocket;
          this.#clientSocket = undefined;
          failedSocket?.destroy();
          beforeAttempt?.();
          await this.#ensureStarted(true);
          await this.#sendToActiveBroker(frame);
        }
        return;
      } catch (error) {
        lastError = error;
        if (this.#closed) {
          if (error instanceof Error && error.message === 'UnixSocketPubSub is closed') throw error;
          throw closedError(error);
        }
        // The broker died mid-write — retry against a fresh broker. Anything
        // else (e.g. validation error) is not safe to retry blindly.
        if (!isBrokerConnectionError(error) || attempt === maxRetries) throw error;
        // Tiny backoff so concurrent senders don't dogpile re-election.
        await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
  }

  async #sendToActiveBroker(frame: ClientFrame) {
    const socket = this.#clientSocket;
    if (!socket || socket.destroyed) {
      await this.#ensureStarted(true);
    }
    if (this.#isBroker) {
      await this.#handlePromotedBrokerFrame(frame);
      return;
    }
    const activeSocket = this.#clientSocket;
    if (!activeSocket || activeSocket.destroyed) {
      // NOTE: keep this exact message in sync with isBrokerConnectionError.
      throw new Error('UnixSocketPubSub is not connected to a broker');
    }
    await this.#writePublisherFrame(activeSocket, frame);
  }

  async #writePublisherFrame(socket: net.Socket, frame: ClientFrame) {
    const serialized = serializeFrame(frame);
    const bytes = Buffer.byteLength(serialized);
    if (this.#publisherQueuedBytes + bytes > this.#maxPublisherQueuedBytes) {
      const waitForCapacity =
        bytes <= this.#maxPublisherQueuedBytes
          ? () =>
              this.#publisherQueuedBytes + bytes <= this.#maxPublisherQueuedBytes
                ? Promise.resolve()
                : new Promise<void>(resolve => this.#publisherCapacityWaiters.add(resolve))
          : undefined;
      throw new PublisherQueueLimitError('UnixSocketPubSub publisher queue limit exceeded', waitForCapacity);
    }
    this.#publisherQueuedBytes += bytes;
    try {
      await writeSerializedFrame(socket, serialized);
    } finally {
      this.#publisherQueuedBytes -= bytes;
      for (const resolve of this.#publisherCapacityWaiters) resolve();
      this.#publisherCapacityWaiters.clear();
    }
  }

  async #handlePromotedBrokerFrame(frame: ClientFrame) {
    if (frame.type === 'subscribe') {
      this.#settleMembershipWaiters(this.#subscribeWaiters, membershipKey(frame.topic, frame.group));
    } else if (frame.type === 'unsubscribe') {
      this.#settleMembershipWaiters(this.#unsubscribeWaiters, membershipKey(frame.topic, frame.group));
    } else if (frame.type === 'publish') {
      await this.#publishFromBroker(frame.topic, frame.event);
    }
  }
}
