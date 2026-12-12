/**
 * The way in to one MicroVM's sandboxd: its endpoint, through the Lambda MicroVMs proxy, which admits a request with a
 * CreateMicrovmAuthToken token for this VM and port (X-aws-proxy-auth, X-aws-proxy-port).
 *
 * The proxy's own refusals carry no sandboxd error code, which tells them apart from sandboxd's answers: a 403 gets a
 * fresh token and a 429 a pause, then the request is sent again. On a 502 (or 503), AWS's state for the VM decides:
 * SUSPENDED, it is resumed and the request sent again (a repeat on the same VM runs once, by its request id); TERMINATED,
 * the request fails as for a VM that ended and is retried on a new one; RUNNING, sandboxd may have taken it, so it fails
 * as maybe delivered. A VM AWS reports RUNNING that answers nothing for `unresponsiveTimeoutMs` is ended the same way.
 */
import { randomUUID } from 'node:crypto';
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  ResumeMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';
import type { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { SandboxError } from '@mastra/core/workspace';

/** The port sandboxd's API listens on (server/sandboxd.mjs `PORTS.api`). */
export const API_PORT = 8080;
/**
 * Auth tokens: CreateMicrovmAuthToken allows up to 60 minutes. One is reused until 10 minutes before it lapses, so a
 * long poll or upload that starts on it never outlives it; one the endpoint refuses anyway (403) is replaced at once.
 */
const TOKEN_MINUTES = 60;
const TOKEN_REUSE_MS = (TOKEN_MINUTES - 10) * 60_000;
/** How long to wait for a resumed VM to report RUNNING: resume restores a snapshot in seconds, so a minute is slack. */
const RESUME_WAIT_MS = 60_000;
/** How long after its first attempt a change may be sent again: well inside sandboxd's ten minutes of request ids. */
const REPLAY_WINDOW_MS = 5 * 60_000;
/** How long a VM may stay SUSPENDED after a ResumeMicrovm before it is sent again (an outside suspend can undo one). */
const RESUME_RESEND_MS = 3_000;
/** A request's own timeout, unless the caller sets one: over sandboxd's longest long-poll (LIMITS.maxWaitMs, 25 s). */
export const DEFAULT_REQUEST_MS = 60_000;
/** Pauses before sending again after the endpoint's 429, as AWS asks ("Retry with exponential backoff"). */
const THROTTLE_BACKOFF_MS = [500, 1_000, 2_000, 4_000];

/**
 * How long a VM that AWS reports RUNNING may answer no request before it is ended as unreachable: 5 minutes, five times
 * a request's own timeout (DEFAULT_REQUEST_MS, over sandboxd's 25 s long-poll cap) and over twice the longest a new VM
 * gets to answer (the sandbox's READY_WAIT_MS, 2 minutes). A sandboxd that runs answers every request within its
 * long-poll cap, so only a VM that can't be reached goes that long; ending it sooner would cut work on a VM that a
 * passing network fault hid. A VM whose network connector is deleted while it runs, for example, stays RUNNING, but no
 * request reaches it again before its lifetime ends.
 */
export const DEFAULT_UNRESPONSIVE_MS = 300_000;

/**
 * When each VM in this process last went from answering to not (its first request in a row that got no answer from
 * sandboxd), by VM id: kept across the Endpoints made for the same VM (a sandbox adopts it again after a failed start).
 */
const silentSince = new Map<string, Silence>();
/**
 * `since`: the first unanswered request. `runningAt`: when a check first found the VM RUNNING after `since`. Silence
 * before that may span a suspend and a resume this process never saw (another host's): AWS gives no resume time, so
 * the VM is ended only once it has also stayed silent for the whole limit after `runningAt`.
 */
interface Silence {
  since: number;
  runningAt?: number;
}

/** The sandbox's way to end a VM that answers nothing (UnresponsiveHandling). */
export interface UnresponsiveHandling {
  /** How long without an answer, while AWS says RUNNING, before `end` is called. */
  afterMs: number;
  /** End the VM (TerminateMicrovm) and whatever reads from it. */
  end(silentMs: number): Promise<void>;
}

/** States in which the VM still exists (GetMicrovm). Any other state means it ended. */
const LIVE_STATES = new Set(['PENDING', 'RUNNING', 'SUSPENDING', 'SUSPENDED']);

/** AWS reports the VM ended (or no longer knows it). `stateReason` is AWS's own account of why, when it gives one. */
export class MicrovmGoneError extends SandboxError {
  constructor(
    readonly microvmId: string,
    readonly state: string,
    readonly stateReason?: string,
  ) {
    super(`MicroVM ${microvmId} is ${state.toLowerCase()}${stateReason ? ` (${stateReason})` : ''}`, 'MICROVM_GONE', {
      microvmId,
      state,
      stateReason,
    });
    this.name = 'MicrovmGoneError';
  }

  /**
   * Set when the VM was found ended after a request to it was cut mid-flight: sandboxd may have acted on that request
   * before the VM ended, so a request that must not run twice (an append, a spawn) is not sent to the next VM.
   */
  requestMaybeDelivered = false;
}

/**
 * sandboxd (or the proxy in front of it) answered with an error status. `code` is sandboxd's errno-style code (such as
 * `ENOENT`), or `SANDBOXD_ERROR` when the answer carried none.
 */
export class SandboxdError extends SandboxError {
  constructor(
    readonly status: number,
    message: string,
    code?: string,
  ) {
    super(message, code ?? 'SANDBOXD_ERROR', { status });
    this.name = 'SandboxdError';
  }
}

export interface EndpointTarget {
  microvmId: string;
  endpoint: string;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  query?: Record<string, string | number | undefined>;
  /** JSON body; or raw bytes with `raw`. */
  json?: unknown;
  raw?: Uint8Array | string;
  /** The longest the whole request may take, its answer's body included. */
  timeoutMs?: number;
  /**
   * Instead of `timeoutMs` for the body: once the answer's headers are in (within `timeoutMs`), the body may take as
   * long as it needs, as long as no more than this passes without a byte. For downloads of unknown size.
   */
  bodyIdleTimeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Bring a suspended VM back to answer this request (the default). A process reader passes false: it must never wake a
   * VM that its owner suspended, so it waits on AWS's state instead (LambdaMicrovmProcessHandle).
   */
  resume?: boolean;
}

/** `e`, marked as following a request that may have reached sandboxd when it says the VM ended. */
function maybeDelivered(e: unknown): unknown {
  if (e instanceof MicrovmGoneError) e.requestMaybeDelivered = true;
  return e;
}

const errorName = (e: unknown): string | undefined => (e as { name?: string } | undefined)?.name;

/**
 * Resumes in flight, by VM id, in this process: every caller that finds a VM suspended at once (parallel tool calls,
 * two sandboxes on one id) shares one ResumeMicrovm and its wait.
 */
const resuming = new Map<string, Promise<boolean>>();

export class Endpoint {
  #token?: { value: string; until: number };

  /**
   * `onGone` is called once AWS reports the VM ended (terminated at its maximum duration, after its suspended time ran
   * out, or by anyone), before the MicrovmGoneError is thrown: the sandbox forgets it, so its next call starts a new one.
   * `onResumed` runs after a request found the VM suspended and resumed it, before the request is sent again: the
   * sandbox checks its volumes there, as at a start. `unresponsive` ends a VM that AWS reports RUNNING but that has
   * answered no request for its `afterMs`; the request then fails with a MicrovmGoneError, after `onGone`.
   */
  constructor(
    private readonly client: LambdaMicrovmsClient,
    readonly target: EndpointTarget,
    private readonly onGone?: (e: MicrovmGoneError) => void,
    private readonly onResumed?: () => Promise<void>,
    private readonly unresponsive?: UnresponsiveHandling,
  ) {}

  /**
   * A request got no answer from sandboxd (`e`): the VM is ended once it has answered nothing for `unresponsive.afterMs`
   * while AWS reports it RUNNING. Returns what the request throws: `e`, or the MicrovmGoneError of the ended VM.
   */
  private async unanswered(e: unknown): Promise<unknown> {
    if (!this.unresponsive) return e;
    const id = this.target.microvmId;
    const now = Date.now();
    const silence = silentSince.get(id);
    // The first silence starts the clock without asking AWS (a paused process reader calls nothing). A resume this
    // process makes clears it (#resume), so time suspended before the resume never counts.
    if (silence === undefined) {
      silentSince.set(id, { since: now });
      return e;
    }
    const runningAt = silence.runningAt;
    if (now - (runningAt ?? silence.since) < this.unresponsive.afterMs) return e;
    let state: string;
    try {
      state = await this.state();
    } catch (err) {
      return err instanceof MicrovmGoneError ? err : e;
    }
    // Suspended or starting: not answering is what it should do; the caller resumes it or waits for it. Only time the
    // VM runs counts, so the silence starts again at the next request that finds it running and gets no answer.
    if (state !== 'RUNNING') {
      if (silentSince.get(id) === silence) silentSince.delete(id);
      return e;
    }
    // An answer came while GetMicrovm was in flight: that silence is over, so it ends nothing. Nor does a check that
    // another request's check overtook (it started the running interval meanwhile): that interval has just begun.
    if (silentSince.get(id) !== silence || silence.runningAt !== runningAt) return e;
    // Seen running for the first time in this silence: it must now stay silent for the whole limit again.
    if (silence.runningAt === undefined) {
      // From when AWS said RUNNING, not from before GetMicrovm was sent.
      silence.runningAt = Date.now();
      return e;
    }
    const since = silence.since;
    try {
      await this.unresponsive.end(now - since);
    } catch {
      // Not ended: the next request that gets no answer tries again.
      return e;
    }
    silentSince.delete(id);
    // It was RUNNING, so sandboxd may have taken the request before it stopped answering.
    return maybeDelivered(
      this.gone('TERMINATED', `it answered no request for ${Math.round((now - since) / 1000)} s while running`),
    );
  }

  private gone(state: string, stateReason?: string): MicrovmGoneError {
    const e = new MicrovmGoneError(this.target.microvmId, state, stateReason);
    silentSince.delete(this.target.microvmId);
    this.onGone?.(e);
    return e;
  }

  private async token(force = false): Promise<string> {
    if (!force && this.#token && this.#token.until > Date.now()) return this.#token.value;
    const r = await this.client
      .send(
        new CreateMicrovmAuthTokenCommand({
          microvmIdentifier: this.target.microvmId,
          expirationInMinutes: TOKEN_MINUTES,
          allowedPorts: [{ port: API_PORT }],
        }),
      )
      .catch((e: unknown) => {
        throw errorName(e) === 'ResourceNotFoundException' ? this.gone('TERMINATED') : e;
      });
    const value = r.authToken?.['X-aws-proxy-auth'];
    if (!value) throw new Error(`CreateMicrovmAuthToken gave no token for ${this.target.microvmId}`);
    this.#token = { value, until: Date.now() + TOKEN_REUSE_MS };
    return value;
  }

  /** AWS's state for the VM. Throws MicrovmGoneError (and tells the sandbox) once it has ended. */
  async state(): Promise<string> {
    const r = await this.client
      .send(new GetMicrovmCommand({ microvmIdentifier: this.target.microvmId }))
      .catch((e: unknown) => {
        throw errorName(e) === 'ResourceNotFoundException' ? this.gone('TERMINATED') : e;
      });
    const state = r.state ?? 'UNKNOWN';
    if (!LIVE_STATES.has(state)) throw this.gone(state, r.stateReason);
    return state;
  }

  /**
   * Resume the VM when AWS says it is suspended; wait for RUNNING. Returns whether it was suspended (and so resumed).
   * One resume per VM at a time in this process; another process resuming it too (ResumeMicrovm's ConflictException)
   * is waited out the same way.
   */
  async resumeIfSuspended(signal?: AbortSignal): Promise<boolean> {
    // A caller that already gave up starts no resume nobody would wait for.
    signal?.throwIfAborted();
    const id = this.target.microvmId;
    let shared = resuming.get(id);
    if (!shared) {
      shared = this.#resume().finally(() => resuming.delete(id));
      // Every caller that joins sees its failure; this keeps one whose callers all gave up from going unhandled.
      shared.catch(() => {});
      resuming.set(id, shared);
    }
    return abortable(shared, signal);
  }

  async #resume(): Promise<boolean> {
    const deadline = Date.now() + RESUME_WAIT_MS;
    let resumed = false;
    let sentAt = 0;
    for (;;) {
      const state = await this.state();
      if (state === 'RUNNING') {
        // Silence before the resume says nothing about the VM now.
        if (resumed) silentSince.delete(this.target.microvmId);
        return resumed;
      }
      if (state === 'SUSPENDING') {
        // Resumed once it is suspended.
        resumed = false;
      } else if (state === 'SUSPENDED' && (!resumed || Date.now() - sentAt >= RESUME_RESEND_MS)) {
        // Sent again while the VM stays SUSPENDED: a SuspendMicrovm from outside that lands just after an accepted
        // resume leaves it suspended, and AWS shows no SUSPENDING in between.
        sentAt = Date.now();
        try {
          await this.client.send(new ResumeMicrovmCommand({ microvmIdentifier: this.target.microvmId }));
        } catch (e) {
          // Already being resumed (by another process), or still suspending: the state says which on the next turn.
          if (errorName(e) !== 'ConflictException') throw e;
        }
        resumed = true;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `MicroVM ${this.target.microvmId} did not come back from ${state.toLowerCase()} within ${RESUME_WAIT_MS / 1000} s`,
        );
      }
      await sleep(250);
    }
  }

  private url(path: string, query?: RequestOptions['query']): string {
    const base = /^https?:\/\//.test(this.target.endpoint) ? this.target.endpoint : `https://${this.target.endpoint}`;
    const u = new URL(path, base);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  /** One request; the Response is returned unread (the caller reads JSON or bytes). Non-2xx becomes SandboxdError. */
  async fetch(path: string, opts: RequestOptions = {}): Promise<Response> {
    const method = opts.method ?? (opts.json !== undefined || opts.raw !== undefined ? 'POST' : 'GET');
    let resumed = false;
    let freshToken = false;
    let throttled = 0;
    // One id for every attempt of this request: sandboxd answers a repeat with the first attempt's answer, so a request
    // sent again after a cut connection (a spawn, an append, a stdin write, a move) never runs twice on this VM.
    const requestId = method === 'GET' ? undefined : randomUUID();
    const firstSentAt = Date.now();
    // Set once a connection was cut with the request in flight: sandboxd may have taken it, so a VM found ended from
    // then on (renewing the token, or in the checks after the resume) may have run it.
    let cut = false;
    const afterCut = <T>(p: Promise<T>): Promise<T> => (cut ? p.catch(e => Promise.reject(maybeDelivered(e))) : p);
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        'X-aws-proxy-auth': await afterCut(this.token(freshToken)),
        'X-aws-proxy-port': String(API_PORT),
        ...(requestId ? { 'x-mastra-request-id': requestId } : {}),
      };
      // Every resend (after a resume, a fresh token or a throttle), with the token in hand: right before it goes.
      if (attempt > 0) this.#replayable(requestId, firstSentAt);
      let body: RequestInit['body'];
      if (opts.json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(opts.json);
      } else if (opts.raw !== undefined) {
        headers['content-type'] = 'application/octet-stream';
        body = opts.raw as RequestInit['body'];
      }
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new DOMException('The request timed out', 'TimeoutError')),
        opts.timeoutMs ?? DEFAULT_REQUEST_MS,
      );
      timer.unref?.();
      const signal = opts.signal ? AbortSignal.any([deadline.signal, opts.signal]) : deadline.signal;
      let res: Response;
      try {
        res = await fetch(this.url(path, opts.query), { method, headers, body, signal });
      } catch (e) {
        clearTimeout(timer);
        // The caller gave up: that says nothing about the VM.
        if (opts.signal?.aborted) throw e;
        if (errorName(e) === 'TimeoutError' || resumed || opts.resume === false) {
          throw maybeDelivered(await this.unanswered(e));
        }
        // Sent again only when the VM is found suspended. A suspend can also cut a request sandboxd already took: the
        // request id makes sandboxd answer the repeat from the first attempt instead of running it again.
        resumed = true;
        cut = true;
        if (await afterCut(this.resumeIfSuspended(opts.signal))) {
          await afterCut(Promise.resolve(this.onResumed?.()));
          continue;
        }
        throw maybeDelivered(await this.unanswered(e));
      }
      const fromSandboxd = await isSandboxdAnswer(res);
      if (fromSandboxd) silentSince.delete(this.target.microvmId);
      if ((res.status === 502 || res.status === 503) && !fromSandboxd && !resumed && opts.resume !== false) {
        clearTimeout(timer);
        await res.body?.cancel().catch(() => {});
        resumed = true;
        if (await this.resumeIfSuspended(opts.signal)) {
          await this.onResumed?.();
          continue;
        }
        // Not suspended, and not ended either (resumeIfSuspended throws MicrovmGoneError then, which is retried on a new
        // VM): the VM is RUNNING, and on AWS a 502 then can follow a request sandboxd took.
        throw maybeDelivered(
          await this.unanswered(new SandboxdError(res.status, `MicroVM endpoint answered ${res.status}`)),
        );
      }
      if (res.status === 403 && !fromSandboxd) {
        clearTimeout(timer);
        // The endpoint's: the token is missing, expired or invalid (or names another port). One fresh token.
        await res.body?.cancel().catch(() => {});
        if (!freshToken) {
          freshToken = true;
          continue;
        }
        throw new SandboxdError(403, `MicroVM endpoint refused a fresh auth token for ${this.target.microvmId} (403)`);
      }
      if (res.status === 429 && !fromSandboxd && throttled < THROTTLE_BACKOFF_MS.length) {
        clearTimeout(timer);
        await res.body?.cancel().catch(() => {});
        await abortable(sleep(THROTTLE_BACKOFF_MS[throttled++]!), opts.signal);
        continue;
      }
      if (!res.ok) {
        // The deadline still holds while the error's body is read: a proxy can send headers and then stall.
        const j = (await res
          .json()
          .catch(() => ({}))
          .finally(() => clearTimeout(timer))) as { error?: string; code?: string };
        const err = new SandboxdError(res.status, j.error ?? `sandboxd answered ${res.status}`, j.code);
        // The endpoint's own 502/503: the VM behind it did not answer.
        throw !fromSandboxd && (res.status === 502 || res.status === 503) ? await this.unanswered(err) : err;
      }
      if (opts.bodyIdleTimeoutMs === undefined || !res.body) return res;
      clearTimeout(timer);
      return withIdleTimeout(res, opts.bodyIdleTimeoutMs, deadline);
    }
  }

  /**
   * A change is sent again only while sandboxd still knows its request id (kept ID_KEPT_MS after an attempt ends): past
   * REPLAY_WINDOW_MS from the first attempt, counting the checks after a resume, it may have run and can't be asked.
   */
  #replayable(requestId: string | undefined, firstSentAt: number): void {
    if (requestId && Date.now() - firstSentAt > REPLAY_WINDOW_MS) {
      throw new SandboxdError(
        409,
        `not sent again ${Math.round((Date.now() - firstSentAt) / 1000)} s after its first attempt: it may have run, and sandboxd may no longer know it`,
        'EUNKNOWN',
      );
    }
  }

  async json<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return (await (await this.fetch(path, opts)).json()) as T;
  }
}

/** sandboxd marks its answers (x-mastra-sandboxd), and its errors carry a JSON code; the endpoint's refusals have neither. */
async function isSandboxdAnswer(res: Response): Promise<boolean> {
  if (res.ok || res.headers.get('x-mastra-sandboxd') === '1') return true;
  // A sandboxd from before that header: its errors carry an errno-style code.
  try {
    return (
      (res.headers.get('content-type') ?? '').includes('application/json') &&
      typeof ((await res.clone().json()) as { code?: unknown }).code === 'string'
    );
  } catch {
    return false;
  }
}

/** The response with its body read through a timer that aborts the request after `idleMs` without a byte. */
function withIdleTimeout(res: Response, idleMs: number, controller: AbortController): Response {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new DOMException(`No data for ${idleMs / 1000} s`, 'TimeoutError')),
      idleMs,
    );
    timer.unref?.();
  };
  arm();
  const body = res.body!.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        arm();
        c.enqueue(chunk);
      },
      flush() {
        clearTimeout(timer);
      },
    }),
  );
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** `p`, or a rejection with the signal's reason once it aborts (the work itself goes on for whoever else awaits it). */
export function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      v => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
