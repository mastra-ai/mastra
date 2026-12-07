/**
 * A fake Lambda MicroVMs control plane for tests: each VM it "launches" is a real sandboxd (server/sandboxd.mjs) run
 * locally as a child process, and RunMicrovm delivers the run hook the way the service does. Commands and files in such
 * a VM are the host's own, so tests point them at a temporary directory.
 *
 * Each VM's endpoint is a small gateway that behaves as the Lambda MicroVMs endpoint does where the provider depends on
 * it: it answers 403 for a token it never issued or one that expired, 429 when told to throttle, and 502 while the VM
 * is not RUNNING (the VM is frozen, so nothing reaches sandboxd; requests in flight at a suspend are cut). Suspend and
 * resume pass through SUSPENDING and a SUSPENDED that lasts while the resume hook runs, and a transition asked for in
 * the wrong state fails with ConflictException, as the service's do.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { sessionMembers as sandboxdSessionMembers } from '../../server/sandboxd.mjs';

export const SANDBOXD = fileURLToPath(new URL('../../server/sandboxd.mjs', import.meta.url));
/** The members of a session, read from /proc (none where there is no /proc). */
const sessionMembers = sandboxdSessionMembers as (sid: number) => number[];
const HOOKS = '/aws/lambda-microvms/runtime/v1/';
export const FAKE_IMAGE_ARN = 'arn:aws:lambda:us-east-1:111122223333:microvm-image:img';

export const freePort = () =>
  new Promise<number>(resolve => {
    const s = net.createServer().listen(0, () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

export interface LocalSandboxd {
  child: ChildProcess;
  api: number;
  hooks: number;
}

/** Start one sandboxd on free ports and wait for both its listeners. */
export async function launchSandboxd(
  env: Record<string, string> = {},
  { logs = 'ignore' }: { /** 'pipe' to read sandboxd's log lines on `child.stdout`. */ logs?: 'ignore' | 'pipe' } = {},
): Promise<LocalSandboxd> {
  const api = await freePort();
  const hooks = await freePort();
  const child = spawn(process.execPath, [SANDBOXD], {
    env: { ...process.env, ...env, SANDBOXD_API_PORT: String(api), SANDBOXD_HOOK_PORT: String(hooks) },
    stdio: ['ignore', logs, 'ignore'],
  });
  let exited: string | undefined;
  child.once('exit', (code, signal) => (exited = `exited (${code ?? signal})`));
  const answers = (url: string, init?: RequestInit) =>
    fetch(url, init).then(
      r => r.ok,
      () => false,
    );
  for (let i = 0; i < 100 && !exited; i++) {
    const up =
      (await answers(`http://127.0.0.1:${hooks}${HOOKS}ready`, { method: 'POST' })) &&
      (await answers(`http://127.0.0.1:${api}/v1/status`));
    if (up) return { child, api, hooks };
    await new Promise(r => setTimeout(r, 50));
  }
  // Never ready: fail here, with what is known, rather than at a test's first call.
  child.kill('SIGKILL');
  throw new Error(
    `sandboxd did not start: ${exited ?? 'its listeners did not answer within 5 s'} (API port ${api}, hooks port ${hooks})`,
  );
}

/**
 * Stop a sandboxd and, first, every command session it started: those are detached (each in a session of its own), so
 * killing sandboxd alone would leave them running on this host. A command whose output has closed can still have left
 * work in its session (`cmd >file &`), which sandboxd no longer signals: on Linux every member of each command's
 * session is killed from here (sandboxd's own sessionMembers, over /proc). The sessions are those sandboxd lists, and on
 * Linux also its children that lead a session, so a sandboxd that doesn't answer still has its sessions found. Resolves
 * once sandboxd has exited, or after 2 s; throws when its sessions could not be listed either way, rather than report a
 * teardown that may have left them running.
 */
export function stopSandboxd(d: LocalSandboxd, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  // Once per sandboxd: a later call (the test's close() after a TerminateMicrovm) gets the first one's outcome, rather
  // than find a sandboxd that is already going and can no longer list its sessions.
  let stopping = stops.get(d);
  if (!stopping) {
    stopping = stop(d, signal);
    stops.set(d, stopping);
  }
  return stopping;
}
const stops = new WeakMap<LocalSandboxd, Promise<void>>();

async function stop(d: LocalSandboxd, signal: NodeJS.Signals): Promise<void> {
  const base = `http://127.0.0.1:${d.api}/v1/processes`;
  const wasRunning = d.child.exitCode === null && d.child.signalCode === null;
  // Read before sandboxd is stopped: once it exits, its sessions are no longer its children.
  const leaders = d.child.pid === undefined ? undefined : sessionLeadersUnder(d.child.pid);
  let listed: number[] | undefined;
  try {
    const list = (await (await fetch(base, { signal: AbortSignal.timeout(2_000) })).json()) as {
      id: string;
      pid: string;
      running: boolean;
    }[];
    await Promise.all(
      list
        .filter(p => p.running)
        .map(p =>
          fetch(`${base}/${p.id}/kill`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ signal: 'SIGKILL' }),
            signal: AbortSignal.timeout(2_000),
          }).catch(() => {}),
        ),
    );
    // A finished command's session can still hold a job that redirected its output away (`cmd >/dev/null &`), so it is
    // taken too, unless its pid now leads someone else's session: Linux reuses a pid only once no process has it as
    // its session id, so a session whose leader is gone (or is still sandboxd's child) is the command's own.
    listed = list
      .filter(p => {
        if (p.running) return true;
        const parent = parentOf(Number(p.pid));
        return parent === undefined || parent === d.child.pid;
      })
      .map(p => Number(p.pid));
  } catch {
    // sandboxd already gone, or not answering: its sessions are those found in /proc.
  }
  for (const sid of new Set([...(listed ?? []), ...(leaders ?? [])])) {
    for (const member of sessionMembers(sid)) {
      try {
        process.kill(member, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  const unlisted = wasRunning && listed === undefined && leaders === undefined;
  const gone = () => d.child.exitCode !== null || d.child.signalCode !== null;
  const unseen = () => {
    if (unlisted) {
      throw new Error(
        `sandboxd (pid ${d.child.pid}) stopped, but its command sessions could not be listed: any it started may still be running on this host`,
      );
    }
  };
  if (gone()) return unseen();
  const exited = new Promise<boolean>(resolve => d.child.once('exit', () => resolve(true)));
  const within = (ms: number) =>
    Promise.race([exited, new Promise<boolean>(resolve => setTimeout(resolve, ms, false))]);
  d.child.kill(signal);
  if (await within(2_000)) return unseen();
  // Still there: SIGKILL, and fail the teardown if even that is not confirmed, rather than leave it running unseen.
  d.child.kill('SIGKILL');
  if (!(await within(2_000)) && !gone()) {
    throw new Error(`sandboxd (pid ${d.child.pid}) did not exit after SIGKILL`);
  }
  unseen();
}

/** A process's parent pid, from /proc; `undefined` when it is gone (or there is no /proc). */
function parentOf(pid: number, procDir = '/proc'): number | undefined {
  try {
    const stat = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  } catch {
    return undefined;
  }
}

/**
 * The processes `parent` started that lead a session of their own (sandboxd's command sessions), read from /proc;
 * `undefined` where there is no /proc to read.
 */
function sessionLeadersUnder(parent: number, procDir = '/proc'): number[] | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(procDir);
  } catch {
    return undefined;
  }
  const out: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(path.join(procDir, name, 'stat'), 'utf8');
    } catch {
      continue; // ended meanwhile
    }
    // "pid (comm) state ppid pgrp session ...": comm may hold spaces and parentheses, so the fields count from the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(fields[1]) === parent && Number(fields[3]) === Number(name)) out.push(Number(name));
  }
  return out;
}

export const hookUrl = (port: number, hook: string) => `http://127.0.0.1:${port}${HOOKS}${hook}`;
const callHook = (port: number, hook: string, body?: unknown) =>
  fetch(hookUrl(port, hook), { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }).catch(
    () => undefined,
  );

export interface FakeVm extends LocalSandboxd {
  state: string;
  imageArn: string;
  imageVersion?: string;
  /** A ResumeMicrovm is under way (the VM stays SUSPENDED while its resume hook runs). */
  resuming: boolean;
  /** GetMicrovm calls left that still say RUNNING after an accepted SuspendMicrovm (see `staleReadsAfterSuspend`). */
  staleReads: number;
  servers: http.Server[];
  /** Requests the gateway is forwarding: cut when the VM suspends or ends. */
  inFlight: Set<http.ServerResponse>;
  /** The VM can't be reached though AWS says it runs (stopAnswering): the gateway drops every request unanswered. */
  unreachable?: boolean;
}

/**
 * An HTTP proxy in front of one sandboxd that puts every absolute path the provider sends under `root` and takes `root`
 * off every path sandboxd answers with: a test that uses the VM's absolute paths ("/fs-test-...") then works in a
 * temporary directory on the host instead of the host's own root.
 */
async function rootingProxy(apiPort: number, root: string): Promise<{ server: http.Server; port: number }> {
  const inward = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string')
      return key && ['path', 'src', 'dest', 'ignoreRoot'].includes(key) && v.startsWith('/') ? root + v : v;
    if (Array.isArray(v)) return v.map(x => inward(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inward(x, k)]));
    return v;
  };
  const outward = (v: unknown): unknown => {
    if (typeof v === 'string') return v.startsWith(root) ? v.slice(root.length) || '/' : v.replaceAll(root, '');
    if (Array.isArray(v)) return v.map(outward);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, outward(x)]));
    return v;
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://sandbox');
    const p = url.searchParams.get('path');
    if (p?.startsWith('/')) url.searchParams.set('path', root + p);
    const json = (req.headers['content-type'] ?? '').includes('application/json');
    const upstream = http.request(
      { host: '127.0.0.1', port: apiPort, method: req.method, path: url.pathname + url.search, headers: req.headers },
      up => {
        if (!(up.headers['content-type'] ?? '').includes('application/json')) {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        up.on('data', (c: Buffer) => chunks.push(c));
        up.on('end', () => {
          const body = JSON.stringify(outward(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          res.writeHead(up.statusCode ?? 502, { 'content-type': 'application/json' });
          res.end(body);
        });
      },
    );
    upstream.on('error', () => res.destroy());
    if (!json) {
      req.pipe(upstream);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.stringify(inward(JSON.parse(raw))) : '';
      upstream.setHeader('content-length', Buffer.byteLength(body));
      upstream.end(body);
    });
  });
  const port = await freePort();
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  return { server, port };
}

export interface FakeLambdaMicrovms {
  client: LambdaMicrovmsClient;
  /** Control-plane calls in order, by command name without "Command". */
  calls: string[];
  /** RunMicrovm inputs in order. */
  runInputs: Record<string, unknown>[];
  /** Every ConflictException the fake threw, as `operation:state`. */
  conflicts: string[];
  vms: Map<string, FakeVm>;
  vm(id: unknown): FakeVm;
  /** What AWS does at a VM's maximum duration: it ends, whatever is running in it. */
  endOnItsOwn(id: string): void;
  /** What the idle policy does (or another process's SuspendMicrovm): the VM is suspended from outside. */
  suspendFromOutside(id: string): Promise<void>;
  /** The VM's network goes (a network fault, say): AWS still says RUNNING, and no request is answered. */
  stopAnswering(id: string): void;
  /** Make every token issued so far invalid, as when they expire: the endpoint answers 403 until a new one is used. */
  expireTokens(): void;
  /** The endpoint answers 429 to the next `n` requests. */
  throttle(n: number): void;
  /** The next call of `command` (e.g. 'ResumeMicrovm') fails with this error instead of running. */
  failNext(command: string, error: Error): void;
  /** Rewrite /v1/status answers (to play an image with another sandboxd). */
  rewriteStatus?: (status: Record<string, unknown>) => Record<string, unknown>;
  /** Answer /v1/status in sandboxd's place whenever this returns an answer (to play a sandboxd that refuses the caller). */
  replaceStatus?: () => { status: number; body: unknown } | undefined;
  /** Ends every VM: its command sessions, then its sandboxd. Rejects when a sandboxd could not be confirmed gone. */
  close(): Promise<void>;
}

export interface FakeLambdaMicrovmsOptions {
  /** Put the VMs' absolute paths under this host directory (see rootingProxy). Commands are not rooted. */
  root?: string;
  /** How long SUSPENDING and a resume's SUSPENDED last, in ms. */
  transitionMs?: number;
  /** Environment for each VM's sandboxd and so for its commands (a PATH with stand-in tools, say). */
  env?: Record<string, string>;
  /**
   * AWS accepts SuspendMicrovm before GetMicrovm shows it: this many GetMicrovm calls after each accepted suspend still
   * say RUNNING (briefly, on the real service).
   */
  staleReadsAfterSuspend?: number;
}

export const awsError = (name: string, message = name) => Object.assign(new Error(message), { name });

export function createFakeLambdaMicrovms(options: FakeLambdaMicrovmsOptions = {}): FakeLambdaMicrovms {
  const calls: string[] = [];
  const runInputs: Record<string, unknown>[] = [];
  const vms = new Map<string, FakeVm>();
  const validTokens = new Set<string>();
  const failures = new Map<string, Error[]>();
  const conflicts: string[] = [];
  const transitionMs = options.transitionMs ?? 50;
  let launched = 0;
  let tokens = 0;
  let throttled = 0;

  const vm = (id: unknown): FakeVm => {
    const v = vms.get(String(id));
    if (!v) throw awsError('ResourceNotFoundException', 'not found');
    return v;
  };
  const cut = (v: FakeVm) => {
    for (const res of v.inFlight) res.destroy();
    v.inFlight.clear();
  };
  const closeServers = (v: FakeVm) => {
    for (const s of v.servers) {
      s.close();
      s.closeAllConnections();
    }
  };
  const conflict = (v: FakeVm, op: string) => {
    conflicts.push(`${op}:${v.state}${v.resuming ? ':resuming' : ''}`);
    return awsError(
      'ConflictException',
      `Cannot ${op} a MicroVM in state ${v.state}${v.resuming ? ' (resuming)' : ''}`,
    );
  };

  /** The endpoint in front of one VM (see the header). */
  async function gateway(v: FakeVm, upstreamPort: number): Promise<number> {
    const server = http.createServer((req, res) => {
      const refuse = (status: number, text: string) => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(text);
      };
      if (!validTokens.has(String(req.headers['x-aws-proxy-auth']))) return refuse(403, 'Forbidden');
      if (throttled > 0) {
        throttled--;
        return refuse(429, 'Too Many Requests');
      }
      if (v.state !== 'RUNNING') return refuse(502, 'Bad Gateway');
      // No answer: the connection drops (a request that would only time out takes the provider's full 60 s).
      if (v.unreachable) return res.destroy();
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([k]) => !k.toLowerCase().startsWith('x-aws-proxy-')),
      );
      const isStatus = new URL(req.url ?? '/', 'http://x').pathname === '/v1/status';
      const replaced = isStatus ? fake.replaceStatus?.() : undefined;
      if (replaced) {
        res.writeHead(replaced.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(replaced.body));
      }
      v.inFlight.add(res);
      res.on('close', () => v.inFlight.delete(res));
      const status = isStatus && fake.rewriteStatus;
      const upstream = http.request(
        { host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers },
        up => {
          if (status && up.statusCode === 200) {
            const chunks: Buffer[] = [];
            up.on('data', (c: Buffer) => chunks.push(c));
            up.on('end', () => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(status(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
            });
            return;
          }
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    const port = await freePort();
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    v.servers.push(server);
    return port;
  }

  const suspend = async (v: FakeVm) => {
    v.state = 'SUSPENDING';
    cut(v);
    await callHook(v.hooks, 'suspend');
    setTimeout(() => {
      if (v.state === 'SUSPENDING') v.state = 'SUSPENDED';
    }, transitionMs);
  };

  const client = {
    config: { region: async () => 'us-east-1' },
    async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = cmd.constructor.name.replace(/Command$/, '');
      calls.push(name);
      const failure = failures.get(name)?.shift();
      if (failure) throw failure;
      switch (name) {
        case 'RunMicrovm': {
          const id = `mvm-${++launched}`;
          runInputs.push(cmd.input);
          const image = String(cmd.input.imageIdentifier);
          const v: FakeVm = {
            ...(await launchSandboxd(options.env)),
            state: 'PENDING',
            imageArn: image.startsWith('arn:') ? image : FAKE_IMAGE_ARN,
            imageVersion: (cmd.input.imageVersion as string | undefined) ?? '1',
            resuming: false,
            staleReads: 0,
            servers: [],
            inFlight: new Set(),
          };
          vms.set(id, v);
          // The service calls the run hook with the payload before the VM is RUNNING.
          await callHook(v.hooks, 'run', { microvmId: id, runHookPayload: cmd.input.runHookPayload });
          let upstream = v.api;
          if (options.root) {
            const proxy = await rootingProxy(v.api, options.root);
            v.servers.push(proxy.server);
            upstream = proxy.port;
          }
          const port = await gateway(v, upstream);
          v.state = 'RUNNING';
          return { microvmId: id, endpoint: `http://127.0.0.1:${port}`, state: 'PENDING' };
        }
        case 'GetMicrovm': {
          const v = vm(cmd.input.microvmIdentifier);
          const stale = v.staleReads > 0 && (v.state === 'SUSPENDING' || v.state === 'SUSPENDED');
          if (stale) v.staleReads--;
          return { state: stale ? 'RUNNING' : v.state, imageArn: v.imageArn, imageVersion: v.imageVersion };
        }
        case 'CreateMicrovmAuthToken': {
          vm(cmd.input.microvmIdentifier);
          const token = `token-${++tokens}`;
          validTokens.add(token);
          return { authToken: { 'X-aws-proxy-auth': token } };
        }
        case 'SuspendMicrovm': {
          const v = vm(cmd.input.microvmIdentifier);
          if (v.state !== 'RUNNING') throw conflict(v, 'suspend');
          await suspend(v);
          v.staleReads = options.staleReadsAfterSuspend ?? 0;
          return {};
        }
        case 'ResumeMicrovm': {
          const v = vm(cmd.input.microvmIdentifier);
          if (v.state !== 'SUSPENDED' || v.resuming) throw conflict(v, 'resume');
          v.resuming = true;
          await callHook(v.hooks, 'resume');
          // It stays SUSPENDED while the resume hook runs, then RUNNING.
          setTimeout(() => {
            v.resuming = false;
            if (v.state === 'SUSPENDED') v.state = 'RUNNING';
          }, transitionMs);
          return {};
        }
        case 'TerminateMicrovm': {
          const v = vm(cmd.input.microvmIdentifier);
          if (v.state === 'TERMINATED') return {};
          if (v.state === 'SUSPENDING' || v.resuming) throw conflict(v, 'terminate');
          v.state = 'TERMINATED';
          cut(v);
          // Returns at once, as TerminateMicrovm does; close() waits for the teardown at the end of a test.
          void stopSandboxd(v).catch(() => {});
          closeServers(v);
          return {};
        }
        default:
          throw new Error(`unexpected ${name}`);
      }
    },
  } as unknown as LambdaMicrovmsClient;

  const fake: FakeLambdaMicrovms = {
    client,
    calls,
    runInputs,
    conflicts,
    vms,
    vm,
    endOnItsOwn(id: string) {
      const v = vm(id);
      v.state = 'TERMINATED';
      cut(v);
      void stopSandboxd(v, 'SIGKILL').catch(() => {});
    },
    stopAnswering(id: string) {
      const v = vm(id);
      v.unreachable = true;
      cut(v);
    },
    async suspendFromOutside(id: string) {
      await suspend(vm(id));
      await new Promise(r => setTimeout(r, transitionMs * 2));
    },
    expireTokens() {
      validTokens.clear();
    },
    throttle(n: number) {
      throttled = n;
    },
    failNext(command: string, error: Error) {
      failures.set(command, [...(failures.get(command) ?? []), error]);
    },
    close() {
      return Promise.all(
        [...vms.values()].map(async v => {
          cut(v);
          try {
            await stopSandboxd(v);
          } finally {
            // Closed even when the teardown rejects: the rejection reports the leak, the servers don't add to it.
            closeServers(v);
          }
        }),
      ).then(() => {});
    },
  };
  return fake;
}
