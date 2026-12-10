#!/usr/bin/env node
/**
 * sandboxd: the server inside a Lambda MicroVM that @mastra/lambda-microvms drives. No dependencies beyond Node.
 *
 *   :9000  lifecycle hooks (/aws/lambda-microvms/runtime/v1/{ready,validate,run,resume,suspend,terminate})
 *   :8080  the API the provider calls through the MicroVM endpoint
 *
 * The endpoint admits only a CreateMicrovmAuthToken token for this VM and port, so the API checks nothing more: anyone
 * with such a token may run commands here anyway. Everything runs as root, and the provider takes nothing this server
 * says about the VM's lifecycle as fact. Output, finished processes and grep cost are bounded (LIMITS); a grep runs in a
 * worker thread with a time limit. Files are the VM's local paths; a mount is just another folder.
 *
 * API (all paths absolute inside the VM). `id` is this server's own id for a process, never reused; `pid` is the OS's.
 *   GET  /v1/status                                    {ok, protocol, processes}
 *   POST /v1/processes        {command, cwd?, env?, stdin?: 'pipe'|'ignore', timeoutMs?}  -> {id, pid}
 *        (`timeoutMs`: the command's time limit. At it, the processes in the command's session are ended, and the
 *        command exits 124 if its main process still runs. 0 or none: no limit.)
 *   GET  /v1/processes                                 [{id, pid, command, running, exitCode?, timedOut?}]
 *   GET  /v1/processes/:id/output?since=N&waitMs=M&exited=1
 *                                                      {chunks:[{s:'o'|'e', d}], next, dropped, running, exitCode?, timedOut?}
 *        (long poll; `exitCode` comes once the command has exited, `running` stays true while something it left behind
 *        still holds its output open; `exited=1` says the caller has the exit code, so only output or the end wakes it)
 *   POST /v1/processes/:id/stdin       {data}          POST /v1/processes/:id/stdin/close
 *   POST /v1/processes/:id/kill        {signal?}       DELETE /v1/processes/:id (release; one still running goes at its end)
 *        (kill signals everything the command started, as a time limit does)
 *   GET  /v1/fs/file?path=P                            the file's bytes
 *   PUT  /v1/fs/file?path=P&mode=write|append|create&mkdir=1   the body becomes the file (write is atomic)
 *   POST /v1/fs/op            {op: stat|exists|readdir|walk|mkdir|rmdir|delete|copy|move, ...}
 *   POST /v1/fs/grep          {pattern, path, caseSensitive, includeHidden, maxCountPerFile?, maxTotalMatches?, contextLines?,
 *                              textExtensions?, skipNodeModules?, ignoreRoot?}
 *        -> {results: [{path (relative to `path`), matches: [{line, column (0-based UTF-16), text, before?, after?}]}], truncated?}
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

/**
 * The API's version. The provider refuses a sandboxd whose protocol differs from its own, so an image built from an
 * older or newer package fails with a clear error instead of with odd answers. Bump it on any incompatible API change.
 */
export const PROTOCOL = 4;
export const HOOKS = '/aws/lambda-microvms/runtime/v1/';
export const LIMITS = {
  /** Control requests are small JSON; file bytes go through /v1/fs/file as a raw stream, never JSON. */
  jsonBodyBytes: 1 << 20,
  /**
   * Output kept per process for the provider to read: Mastra's own default retention for a process handle
   * (DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES, 1 MiB per stream in @mastra/core 1.85.0), for both streams together.
   * Older output is dropped and the drop is reported in `dropped` (offsets keep counting).
   */
  retainedOutputBytes: 2 << 20,
  /** Finished processes kept for a later read; beyond this the oldest finished ones are forgotten. */
  finishedProcesses: 64,
  /** The output kept by all finished processes together; beyond this the oldest finished ones are forgotten. */
  finishedOutputBytes: 32 << 20,
  /** The longest a long poll is held: under the provider's own 60 s request timeout, so a held poll never looks like a hang. */
  maxWaitMs: 25_000,
  /**
   * How long after a command exits its output may still drain before the exit is reported, when something it left
   * behind (`cmd &`) keeps its output open: as Mastra's local process manager does (EXIT_OUTPUT_GRACE_MS).
   */
  exitGraceMs: 150,
  /**
   * How long a command at its time limit gets to end after SIGTERM before SIGKILL: Mastra's local process manager's
   * grace (@mastra/core 1.86.0 TIMEOUT_KILL_GRACE_MS).
   */
  timeoutKillGraceMs: 2_000,
  /** grep reads files up to this size; larger files are skipped. */
  grepFileBytes: 16 << 20,
  /** The longest a grep may run (in its worker thread) before it is stopped and answered ETIMEDOUT (env: for tests). */
  grepTimeMs: Number(process.env.SANDBOXD_GREP_TIME_MS) || 15_000,
  /** Matches a grep returns when the caller gives no maxTotalMatches, and the size of its answer. */
  grepMatches: 10_000,
  grepAnswerBytes: 8 << 20,
  /** Greps run at once; more wait their turn. */
  grepWorkers: 2,
};

/**
 * The ports in a MicroVM: the image's hook configuration and the provider's auth token name them (src/sandbox/endpoint.ts
 * API_PORT). The env overrides are for running several servers on one host in tests.
 */
export const PORTS = { api: 8080, hooks: 9000 };
const API_PORT = Number(process.env.SANDBOXD_API_PORT ?? PORTS.api);
const HOOK_PORT = Number(process.env.SANDBOXD_HOOK_PORT ?? PORTS.hooks);
// Tests on a host bind to loopback; in a MicroVM, unset, both listen on every interface as the endpoint needs.
const HOST = process.env.SANDBOXD_HOST || undefined;
/**
 * What every command needs in the image: the shell commands run in. The validate hook checks it, so an image without it
 * fails its build instead of failing its first command. SANDBOXD_SHELL is for tests.
 */
const SHELL = process.env.SANDBOXD_SHELL ?? '/bin/bash';
/**
 * Whether a command's text goes into the process_started log line (redacted, see commandForLog). Off by default: no
 * redaction knows every credential a command line can carry, so only the id, pid and time limit are logged.
 */
const LOG_COMMANDS = process.env.SANDBOXD_LOG_COMMANDS === '1';
const REQUIRED = [SHELL];
const log = (event, fields = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/* ---------------------------------------------------------------- processes */

/** id -> process record. Finished ones stay until released, or until LIMITS evicts the oldest of them. */
const procs = new Map();
let nextId = 0;

/** This server's own settings, never handed to the commands it runs. */
const childBaseEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SANDBOXD_')));

/**
 * The longest time limit a timer can hold (Node's setTimeout takes at most 2^31 - 1 ms, about 24.8 days, and fires at
 * once beyond it). A longer limit outlasts any MicroVM (8 hours at most), so it is no limit.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A command's time limit from the request: a whole number of ms, where 0, none or one past MAX_TIMER_MS is no limit. */
function timeLimit(timeoutMs) {
  if (timeoutMs === undefined || timeoutMs === null) return 0;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)
    throw new HttpError(400, 'timeoutMs must be a number of ms, 0 or more');
  return timeoutMs > MAX_TIMER_MS ? 0 : Math.ceil(timeoutMs);
}

function startProcess({ command, cwd, env, stdin, timeoutMs }) {
  if (typeof command !== 'string' || !command) throw new HttpError(400, 'command required');
  const limit = timeLimit(timeoutMs);
  if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd)))
    throw new HttpError(400, 'cwd must be absolute');
  // Node reports a missing cwd as the shell missing (spawn ENOENT), so it is named here.
  if (cwd !== undefined && !isDir(cwd)) throw new HttpError(400, `cwd ${cwd} is not a directory`);
  const child = spawn(SHELL, ['-c', command], {
    cwd: cwd ?? process.env.HOME ?? '/root',
    env: { ...childBaseEnv(), ...cleanEnv(env) },
    stdio: [stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    detached: true, // its own process group, so kill reaches what it started
  });
  // A spawn that fails (no shell, a cwd that doesn't exist) has no pid and emits 'error' on the next tick: handled here,
  // so it fails this request and never takes the server down.
  if (child.pid === undefined) {
    child.on('error', () => {});
    throw new HttpError(500, `cannot start ${SHELL}${cwd ? ` in ${cwd}` : ''}`);
  }
  const p = {
    id: String(++nextId),
    pid: String(child.pid),
    command,
    child,
    chunks: [],
    start: 0,
    end: 0,
    bytes: 0,
    /** The command's exit code, once it exited. */
    exitCode: undefined,
    /** Its output closed too: nothing it left behind holds it any more. Only then is it done. */
    closed: false,
    finishedAt: 0,
    released: false,
    /** It reached its time limit: everything it started was signalled. */
    timedOut: false,
    /** Its own process (the shell) exited: a time limit reached after that leaves its exit code as it was. */
    shellExited: false,
    timer: undefined,
    waiters: new Set(),
  };
  // Decoded by the streams (setEncoding), so a character split across two reads is never broken.
  const push = s => d => {
    p.chunks.push({ s, d, at: p.end });
    p.end += d.length;
    p.bytes += Buffer.byteLength(d);
    while (p.bytes > LIMITS.retainedOutputBytes && p.chunks.length > 1) {
      const old = p.chunks.shift();
      p.bytes -= Buffer.byteLength(old.d);
      p.start = p.chunks[0].at;
    }
    wake(p);
  };
  const codeOf = (code, signal) => code ?? (signal ? 128 + (osSignal(signal) ?? 9) : 1);
  child.stdout.setEncoding('utf8').on('data', push('o'));
  child.stderr.setEncoding('utf8').on('data', push('e'));
  child.stdin?.on('error', () => {});
  child.on('error', e => {
    push('e')(String(e.message ?? e));
    exited(p, 127);
    closed(p);
  });
  // 'close' waits for the output to close, which a process the command left behind (`cmd &`) can hold open for as
  // long as it runs. So the exit is reported on 'exit', after a short grace for the output to drain, and the record
  // stays running (killable, its group still alive) until 'close'.
  let grace;
  child.on('exit', (code, signal) => {
    p.shellExited = !p.timedOut;
    grace = setTimeout(() => exited(p, codeOf(code, signal)), LIMITS.exitGraceMs);
  });
  child.on('close', (code, signal) => {
    clearTimeout(grace);
    exited(p, codeOf(code, signal));
    closed(p);
  });
  if (limit) p.timer = setTimeout(() => timeUp(p, limit, push('e')), limit);
  procs.set(p.id, p);
  log('process_started', {
    id: p.id,
    pid: p.pid,
    ...(LOG_COMMANDS ? { command: commandForLog(command) } : {}),
    ...(limit ? { timeoutMs: limit } : {}),
  });
  return p;
}

/**
 * A command at its time limit: everything it started gets SIGTERM, and SIGKILL after LIMITS.timeoutKillGraceMs if any of
 * it is still there, as Mastra's local process manager ends a command at its timeout. Its exit is 124 (the code that
 * manager and coreutils' `timeout` give a timeout), with the same note on stderr, unless its shell had already exited by
 * itself (only what it left running was ended): that exit code stands.
 */
function timeUp(p, limit, stderr) {
  if (p.closed) return;
  p.timedOut = true;
  log('process_timed_out', { id: p.id, timeoutMs: limit });
  stderr(`\nProcess timed out after ${limit}ms`);
  signalCommand(p, 'SIGTERM');
  // Not cancelled when the output closes: a process that left the output (`cmd >file &`) and ignored SIGTERM is still
  // in the session. Skipped if the pid now leads another command's session (a pid reused in the meantime).
  const sid = p.child.pid;
  setTimeout(() => {
    for (const q of procs.values()) if (q !== p && q.child.pid === sid) return;
    signalSession(sid, 'SIGKILL');
  }, LIMITS.timeoutKillGraceMs);
}
const osSignal = name => ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 })[name];
function exited(p, code) {
  if (p.exitCode !== undefined) return;
  p.exitCode = p.timedOut && !p.shellExited ? 124 : code;
  log('process_exited', { id: p.id, code: p.exitCode });
  wake(p);
}
function closed(p) {
  if (p.closed) return;
  p.closed = true;
  p.finishedAt = Date.now();
  clearTimeout(p.timer);
  wake(p);
  if (p.released) procs.delete(p.id);
  evictFinished();
}
/** Forget the oldest finished processes beyond LIMITS, so a long-lived VM's records never grow without bound. */
export function evictFinished(records = procs, limits = LIMITS) {
  const finished = [...records.values()].filter(p => p.closed).sort((a, b) => a.finishedAt - b.finishedAt);
  let bytes = finished.reduce((n, p) => n + p.bytes, 0);
  let count = finished.length;
  for (const p of finished) {
    if (count <= limits.finishedProcesses && bytes <= limits.finishedOutputBytes) break;
    records.delete(p.id);
    count -= 1;
    bytes -= p.bytes;
  }
}
function wake(p) {
  for (const w of p.waiters) w();
  p.waiters.clear();
}
function cleanEnv(env) {
  if (env === undefined || env === null) return {};
  if (typeof env !== 'object') throw new HttpError(400, 'env must be an object');
  const out = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}
function getProc(id) {
  const p = procs.get(id);
  if (!p) throw new HttpError(404, 'no such process', 'ENOENT');
  return p;
}
/**
 * Output from offset `since` on, waiting up to waitMs while there is nothing new to say: no output past `since`, the
 * process not closed, and its exit either not there yet or already known to the caller (`exitKnown`).
 */
async function readOutput(p, since, waitMs, exitKnown) {
  const ready = () => p.end > since || p.closed || (p.exitCode !== undefined && !exitKnown);
  if (!ready() && waitMs > 0) {
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          p.waiters.delete(done);
          resolve();
        },
        Math.min(waitMs, LIMITS.maxWaitMs),
      );
      p.waiters.add(done);
    });
  }
  const from = Math.max(since, p.start);
  const chunks = [];
  for (const c of p.chunks) {
    if (c.at + c.d.length <= from) continue;
    chunks.push({ s: c.s, d: c.at >= from ? c.d : c.d.slice(from - c.at) });
  }
  return {
    chunks,
    next: p.end,
    dropped: from > since ? from - since : 0,
    running: !p.closed,
    ...(p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
    ...(p.timedOut ? { timedOut: true } : {}),
  };
}

/**
 * The processes in session `sid`, from /proc (none where there is no /proc). Each command is spawned `detached`, which
 * makes its shell a session leader (setsid), so its session holds everything it started: what stayed in its process
 * group, and a job it moved to a group of its own (`set -m`, as a shell with job control starts one) too. Only a process that
 * calls setsid itself leaves it. `pkill -s` reads the same field.
 */
export function sessionMembers(sid, procDir = '/proc') {
  let names;
  try {
    names = fs.readdirSync(procDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try {
      stat = fs.readFileSync(path.join(procDir, name, 'stat'), 'utf8');
    } catch {
      continue; // ended meanwhile
    }
    // "pid (comm) state ppid pgrp session ...": comm may hold spaces and parentheses, so the fields count from the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(fields[3]) === sid) out.push(Number(name));
  }
  return out;
}

/** Signal the process group `sid` and every process in session `sid`; false when none of them is left. */
function signalSession(sid, signal) {
  let sent = false;
  for (const target of [-sid, ...sessionMembers(sid)]) {
    try {
      process.kill(target, signal);
      sent = true;
    } catch {
      // ended meanwhile
    }
  }
  return sent;
}

/**
 * Signal everything a command started: its process group and every process still in its session. The session's id
 * stays the leader's pid while any member lives (Linux keeps a pid in use while a session or group names it), so it
 * never reaches another command's processes.
 */
function signalCommand(p, signal) {
  if (p.closed) return false;
  let sent = signalSession(p.child.pid, signal);
  if (!sent) {
    try {
      sent = p.child.kill(signal);
    } catch {
      return false;
    }
  }
  return sent;
}
const procInfo = p => ({
  id: p.id,
  pid: p.pid,
  command: p.command,
  running: !p.closed,
  ...(p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
  ...(p.timedOut ? { timedOut: true } : {}),
});

/**
 * Credentials a command line may carry, for its log line, in order: a URL's user info (`https://user:pass@`,
 * `https://token@`), `curl -u user:pass`, a signed URL's signature and token parameters, an Authorization header's
 * credential after its scheme (Bearer, Basic, token, Bot), any `Bearer x` or `Basic x`, a `name=value` or `name: value`
 * whose name says it holds a secret (also `--name value`, and `name_with_underscores value`), and tokens recognisable by their own shape (AWS access key
 * ids, OpenAI, GitHub, GitLab, Slack and Google keys). A name's prefix is bounded, so no command makes a rule backtrack
 * for long: logging stays a few milliseconds even for a 128 KiB command.
 */
const SECRET_NAME =
  '[A-Za-z0-9_.-]{0,40}?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|cookie)[A-Za-z0-9_]{0,20}';
const SECRET_VALUE = `("[^"]*"|'[^']*'|[^\\s'"&;|]+)`;
const SECRETS = [
  [/(:\/\/)[^/\s@'"]+@/g, '$1[redacted]@'],
  [/((?:^|\s)(?:-u\s*|--user(?:\s+|=)))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s:'"]+:[^\s'"]+)/g, '$1[redacted]'],
  [
    /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sig|signature|token|access_token|key|api_key)=)[^&\s'"]+/gi,
    '$1[redacted]',
  ],
  [/\b(authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|token|Bot)?\s*)[^\s'"]+/gi, '$1[redacted]'],
  [/\b(Bearer|Basic) [A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]'],
  [new RegExp(`\\b(${SECRET_NAME}["']?\\s*[=:]\\s*)(?!\\[redacted\\])${SECRET_VALUE}`, 'gi'), '$1[redacted]'],
  // `--password x`, `aws configure set aws_secret_access_key x`: a flag, or a name with an underscore, then a space.
  [
    new RegExp(
      `((?:--${SECRET_NAME}|\\b[A-Za-z0-9.-]{0,40}_${SECRET_NAME}|\\b${SECRET_NAME}_[A-Za-z0-9_]{0,20})\\s+)(?![-[])${SECRET_VALUE}`,
      'gi',
    ),
    '$1[redacted]',
  ],
  [
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{16,}|\bxox[abposr]-[A-Za-z0-9-]{10,}|\bAIza[A-Za-z0-9_-]{30,}/g,
    '[redacted]',
  ],
];

/**
 * A command as it is logged: whole, credentials redacted. Its length needs no cap of its own: the command is one
 * argument to the shell (`bash -c`), and Linux refuses one longer than MAX_ARG_STRLEN (128 KiB), so a command that
 * started is never longer, which a log line holds (CloudWatch Logs takes events of up to 1,024 KB).
 */
export function commandForLog(command) {
  return SECRETS.reduce((s, [re, to]) => s.replace(re, to), command);
}

/* ---------------------------------------------------------------- files */

function abs(p, name = 'path') {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new HttpError(400, `${name} must be an absolute path`);
  return path.normalize(p);
}
function fsError(e) {
  const map = {
    ENOENT: 404,
    EEXIST: 409,
    ENOTDIR: 400,
    EISDIR: 400,
    ENOTEMPTY: 409,
    EACCES: 403,
    EPERM: 403,
    EROFS: 403,
    ENOSPC: 507,
  };
  // fs.cp names a directory copied without `recursive` with its own code.
  const code = e.code === 'ERR_FS_EISDIR' ? 'EISDIR' : e.code;
  return new HttpError(map[code] ?? 500, e.message, code);
}
const fsCall = async fn => {
  try {
    return await fn();
  } catch (e) {
    throw e instanceof HttpError ? e : fsError(e);
  }
};

function entryOf(dir, name, st) {
  const isLink = st.isSymbolicLink();
  let target,
    real = st;
  if (isLink) {
    try {
      target = fs.readlinkSync(path.join(dir, name));
      real = fs.statSync(path.join(dir, name));
    } catch {
      real = st;
    }
  }
  return {
    name,
    type: real.isDirectory() ? 'directory' : 'file',
    ...(real.isFile() ? { size: real.size } : {}),
    ...(isLink ? { isSymlink: true, symlinkTarget: target } : {}),
  };
}

async function fsOp(b) {
  switch (b.op) {
    case 'stat':
      return fsCall(async () => {
        const p = abs(b.path),
          st = await fs.promises.stat(p);
        return {
          name: path.basename(p),
          path: p,
          type: st.isDirectory() ? 'directory' : 'file',
          size: st.size,
          createdAt: st.birthtime.toISOString(),
          modifiedAt: st.mtime.toISOString(),
        };
      });
    case 'exists':
      return { exists: fs.existsSync(abs(b.path)) };
    case 'readdir':
      return fsCall(async () => {
        const root = abs(b.path);
        const out = [];
        const walk = async (dir, rel, depth) => {
          for (const d of await fs.promises.readdir(dir, { withFileTypes: true })) {
            const st = await fs.promises.lstat(path.join(dir, d.name));
            const e = entryOf(dir, d.name, st);
            out.push(rel ? { ...e, name: `${rel}/${d.name}` } : e);
            if (
              b.recursive &&
              e.type === 'directory' &&
              !e.isSymlink &&
              (b.maxDepth === undefined || depth < b.maxDepth)
            )
              await walk(path.join(dir, d.name), rel ? `${rel}/${d.name}` : d.name, depth + 1);
          }
        };
        if (!(await fs.promises.stat(root)).isDirectory()) throw new HttpError(400, 'not a directory', 'ENOTDIR');
        await walk(root, '', 1);
        return { entries: out };
      });
    case 'walk':
      return fsCall(async () => {
        const root = abs(b.path),
          out = [];
        const skip = new Set(Array.isArray(b.skipDirectoryNames) ? b.skipDirectoryNames : []);
        if (!(await fs.promises.stat(root)).isDirectory()) throw new HttpError(400, 'not a directory', 'ENOTDIR');
        const walk = async (dir, rel, depth) => {
          for (const d of await fs.promises.readdir(dir, { withFileTypes: true })) {
            // Hidden entries are left out unless asked for, except a .gitignore file when the caller wants those to
            // apply their rules (WalkOptions.includeGitignoreFiles).
            const keepGitignore = b.includeGitignoreFiles === true && d.name === '.gitignore' && d.isFile();
            if (!b.includeHidden && d.name.startsWith('.') && !keepGitignore) continue;
            if (d.isDirectory() && skip.has(d.name)) continue;
            const st = await fs.promises.lstat(path.join(dir, d.name));
            const e = entryOf(dir, d.name, st);
            const p = rel ? `${rel}/${d.name}` : d.name;
            out.push({ ...e, path: p });
            if (e.type === 'directory' && !e.isSymlink && (b.maxDepth === undefined || depth < b.maxDepth))
              await walk(path.join(dir, d.name), p, depth + 1);
          }
        };
        await walk(root, '', 1);
        return { entries: out };
      });
    case 'mkdir':
      return fsCall(async () => {
        await fs.promises.mkdir(abs(b.path), { recursive: b.recursive !== false });
        return { ok: true };
      });
    case 'rmdir':
      return fsCall(async () => {
        const p = abs(b.path);
        if (b.recursive) {
          // A file is refused here too, as a non-recursive rmdir refuses it; `force` covers only a missing path.
          const st = await fs.promises.lstat(p).catch(e => {
            if (b.force === true && e.code === 'ENOENT') return undefined;
            throw e;
          });
          if (st && !st.isDirectory()) throw new HttpError(400, 'not a directory', 'ENOTDIR');
          if (st) await fs.promises.rm(p, { recursive: true });
        } else {
          await fs.promises.rmdir(p).catch(e => {
            if (!(b.force === true && e.code === 'ENOENT')) throw e;
          });
        }
        return { ok: true };
      });
    case 'delete':
      return fsCall(async () => {
        const p = abs(b.path);
        try {
          if ((await fs.promises.lstat(p)).isDirectory()) throw new HttpError(400, 'is a directory', 'EISDIR');
          await fs.promises.unlink(p);
        } catch (e) {
          if (!(b.force && e.code === 'ENOENT')) throw e;
        }
        return { ok: true };
      });
    case 'copy':
    case 'move':
      return fsCall(async () => {
        const src = abs(b.src, 'src'),
          dest = abs(b.dest, 'dest');
        if (!b.overwrite && fs.existsSync(dest)) throw new HttpError(409, 'destination exists', 'EEXIST');
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        if (b.op === 'copy' && b.overwrite)
          await fs.promises.cp(src, dest, { recursive: b.recursive === true, force: true });
        else if (b.op === 'copy') await copyNoReplace(src, dest, { recursive: b.recursive === true });
        else if (b.overwrite) {
          try {
            await fs.promises.rename(src, dest);
          } catch (e) {
            if (e.code !== 'EXDEV') throw e;
            await fs.promises.cp(src, dest, { recursive: true, force: true, verbatimSymlinks: true });
            await fs.promises.rm(src, { recursive: true });
          }
        } else await moveNoReplace(src, dest);
        return { ok: true };
      });
    default:
      throw new HttpError(400, `unknown op ${String(b.op)}`);
  }
}

/**
 * A copy that never replaces or merges into what is at `dest`, even one that appeared after the caller checked it was
 * free (fs.cp merges into an existing destination directory on Node 24.13.0 and earlier). A directory is claimed first
 * (mkdir fails with EEXIST, atomically) and filled entry by entry, each new inside it; it is removed again if the copy
 * fails. A symlink is copied as a link (symlink(2) fails with EEXIST), and a file with COPYFILE_EXCL.
 */
export async function copyNoReplace(src, dest, { recursive = true, verbatimSymlinks = false } = {}) {
  const st = await fs.promises.lstat(src);
  if (st.isSymbolicLink()) {
    // As fs.cp copies one: a relative target is resolved against the source unless kept verbatim (a move).
    const target = await fs.promises.readlink(src);
    return fs.promises.symlink(verbatimSymlinks ? target : path.resolve(path.dirname(src), target), dest);
  }
  // A FIFO, socket or device would block copyFile (a pipe waits for a writer) or copy nothing useful: refused, as fs.cp does.
  if (!st.isDirectory() && !st.isFile()) throw new HttpError(400, 'not a regular file, directory or link', 'EINVAL');
  if (!st.isDirectory()) return fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
  if (!recursive) throw new HttpError(400, 'is a directory: pass recursive to copy it', 'EISDIR');
  // Claimed private, then given the source's mode once the copy is in: never wider than the source meanwhile.
  await fs.promises.mkdir(dest, { mode: 0o700 });
  try {
    for (const name of await fs.promises.readdir(src)) {
      await fs.promises.cp(path.join(src, name), path.join(dest, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
        verbatimSymlinks,
      });
    }
    await fs.promises.chmod(dest, st.mode & 0o7777);
  } catch (e) {
    await fs.promises.rm(dest, { recursive: true, force: true });
    throw e;
  }
}

/**
 * A move that never replaces what is at `dest`, even a file another writer created after the caller's check: rename(2)
 * would replace it. A file is hard-linked (link(2) fails with EEXIST, atomically) or, where links don't work (another
 * file system, a FUSE mount), copied with COPYFILE_EXCL; a symlink or a directory is copied without replacing anything
 * (relative links kept relative), as Mastra's local filesystem moves one. The source is removed only once the
 * destination is in place.
 */
async function moveNoReplace(src, dest) {
  const st = await fs.promises.lstat(src);
  if (!st.isFile()) await copyNoReplace(src, dest, { verbatimSymlinks: true });
  else {
    try {
      await fs.promises.link(src, dest);
    } catch (e) {
      if (e.code === 'EEXIST' || e.code === 'ENOENT') throw e;
      await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    }
  }
  await fs.promises.rm(src, { recursive: true });
}

async function writeFile(req, url) {
  const p = abs(url.searchParams.get('path'));
  const mode = url.searchParams.get('mode') ?? 'write';
  if (url.searchParams.get('mkdir') === '1')
    await fsCall(() => fs.promises.mkdir(path.dirname(p), { recursive: true }));
  // Each file is opened before the body is read: a refusal (a directory, a missing parent, no permission) is then
  // answered with its code, rather than tearing down the request (and so the connection) part way through the upload.
  if (mode === 'append')
    return fsCall(async () => {
      // Non-blocking, so a named pipe with no reader is refused at once rather than hang the open.
      const { O_WRONLY, O_APPEND, O_CREAT, O_NONBLOCK } = fs.constants;
      const fh = await fs.promises.open(p, O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK, 0o666).catch(e => {
        throw e.code === 'ENXIO' ? new HttpError(400, 'not a regular file', 'EINVAL') : e;
      });
      try {
        if (!(await fh.stat()).isFile()) throw new HttpError(400, 'not a regular file', 'EINVAL');
      } catch (e) {
        await fh.close().catch(() => {});
        throw e;
      }
      await pipeline(req, fh.createWriteStream());
      return { ok: true };
    });
  if (mode !== 'write' && mode !== 'create') throw new HttpError(400, 'mode must be write, append or create');
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.${crypto.randomUUID()}.tmp`);
  return fsCall(async () => {
    try {
      const fh = await fs.promises.open(tmp, 'wx');
      await pipeline(req, fh.createWriteStream());
      if (mode === 'create') {
        // link fails with EEXIST rather than replacing, so "create" never clobbers a file that appeared meanwhile
        await fs.promises.link(tmp, p);
        await fs.promises.unlink(tmp);
      } else await fs.promises.rename(tmp, p);
      return { ok: true };
    } catch (e) {
      await fs.promises.rm(tmp, { force: true });
      throw e;
    }
  });
}

/* ---------------------------------------------------------------- grep */

/**
 * .gitignore rules, as Mastra's grep tool applies them on the host (@mastra/core workspace/gitignore.ts, with the
 * `ignore` package): every .gitignore applies below its own directory, case-insensitively, a deeper one decides over a
 * shallower one, and a directory a rule excludes excludes everything in it. grep uses them only to skip what the tool
 * would drop anyway, so that the match limit is spent on results the tool keeps.
 *
 * Only the common subset of the syntax is parsed here: literal names, `*`, `?`, a leading or inner `/` (anchored), a
 * trailing `/` (directories only), and a globstar as the first segment or as the last one. A file holding anything else
 * (a `!` negation, a backslash escape, a `[...]` class, any other globstar) is "untrusted": nothing it could decide is
 * skipped, so a file the tool would show is never hidden; such a file can only cost some of the match limit.
 */
const GLOB_CHAR = /[.+^${}()|]/g;

/** One .gitignore line as a RegExp over the path relative to the file's directory (`dir/` for a directory). */
function gitignoreRule(line) {
  let body = line.replace(/ +$/, '');
  if (!body || body.startsWith('#')) return null;
  if (/[\\[\]!\t]/.test(body)) return undefined;
  const dirOnly = body.endsWith('/');
  if (dirOnly) body = body.slice(0, -1);
  let head = body.includes('/') ? '^' : '(?:^|\\/)';
  if (body.startsWith('**/')) {
    body = body.slice(3);
    head = '^(?:.*\\/)?';
  } else if (body.startsWith('/')) body = body.slice(1);
  const everythingInside = body.endsWith('/**');
  if (everythingInside) body = body.slice(0, -3);
  if (!body || body.includes('**') || body.includes('//') || body.startsWith('/') || body.endsWith('/')) {
    return undefined;
  }
  if (everythingInside && dirOnly) return undefined;
  const segments = body.split('/');
  const source = segments
    .map((seg, i) =>
      // `dir/*` needs a name after the slash, so it does not match `dir/` itself.
      seg === '*' && i > 0 && i === segments.length - 1 && !dirOnly && !everythingInside
        ? '[^/]+'
        : seg
            .replace(GLOB_CHAR, c => `\\${c}`)
            .replaceAll('*', '[^/]*')
            .replaceAll('?', '[^/]'),
    )
    .join('\\/');
  const tail = everythingInside ? '\\/.+(?=$|\\/$)' : dirOnly ? '\\/$' : '(?=$|\\/$)';
  return new RegExp(head + source + tail, 'i');
}

/** A .gitignore's text as rules, or `{ trusted: false }` when it holds syntax this file doesn't parse. */
export function parseGitignore(text) {
  const rules = [];
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const rule = gitignoreRule(line);
    if (rule === undefined) return { trusted: false, rules: [] };
    if (rule) rules.push(rule);
  }
  return { trusted: true, rules };
}

/** Whether one file's rules exclude `rel` (POSIX, relative to its directory), a directory above it included. */
export function excludedBy(rules, rel, isDir) {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/') + (i < parts.length || isDir ? '/' : '');
    if (rules.some(re => re.test(p))) return true;
  }
  return false;
}

/** The .gitignore files that apply to one walk, by directory, and their verdict on a path. */
class Gitignores {
  scopes = new Map();

  async add(dir, { rootFile = false } = {}) {
    dir = path.resolve(dir);
    if (this.scopes.has(dir)) return;
    let text;
    try {
      text = await fs.promises.readFile(path.join(dir, '.gitignore'), 'utf8');
    } catch (e) {
      // As core: a missing or unreadable nested file adds nothing; an unreadable root file decides nothing.
      if (rootFile && e.code !== 'ENOENT') this.scopes.set(dir, { trusted: false, rules: [] });
      return;
    }
    if (text.trim()) this.scopes.set(dir, parseGitignore(text));
  }

  /** 'ignored', 'kept', or 'unknown' when an untrusted file could decide. */
  verdict(p, isDir) {
    // Only the files in p's own parent directories apply, the nearest first: looked up by walking up from p, so the
    // files of subtrees the walk already left cost nothing.
    p = path.resolve(p);
    for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
      const scope = this.scopes.get(dir);
      if (scope) {
        if (!scope.trusted) return 'unknown';
        if (excludedBy(scope.rules, path.relative(dir, p).split(path.sep).join('/'), isDir)) return 'ignored';
      }
      if (dir === path.dirname(dir)) return 'kept';
    }
  }
}

/**
 * Content search: a plain JS scan (no ripgrep dependency), as Mastra's FilesystemGrepResult wants it: paths relative to
 * the search root (a file's own name when the root is a file), POSIX separators, no leading `./`; 0-based columns as
 * UTF-16 indexes; lines split on `\n` as core's host-side grep splits them. Runs in a worker thread (see grep below),
 * never on the server's own thread.
 *
 * Below a directory root it skips what core's grep tool would drop from the answer, so that `maxTotalMatches` counts
 * only results the tool keeps: `.git`, hidden entries unless `includeHidden`, `node_modules` unless `skipNodeModules`
 * is false, files whose extension is not in `textExtensions` (when given), and what the .gitignore files exclude (from
 * `ignoreRoot`, the workspace root, down; see Gitignores). Like core's walk it reads a symlink to a file and doesn't
 * follow a symlink to a directory, and it skips a file it can't read.
 */
export async function grepFiles(b, limits = LIMITS) {
  const root = path.normalize(b.path);
  const re = new RegExp(b.pattern, b.caseSensitive ? 'g' : 'gi');
  const maxTotal = b.maxTotalMatches || limits.grepMatches;
  const textExtensions = Array.isArray(b.textExtensions) ? new Set(b.textExtensions) : undefined;
  const skipNodeModules = b.skipNodeModules !== false;
  const results = [];
  let total = 0;
  // The answer's own framing (`{"results":[...],"truncated":true}`) is reserved up front.
  let size = Buffer.byteLength(JSON.stringify({ results: [], truncated: true }));
  let truncated = false;
  const ctx = Math.max(0, Number(b.contextLines ?? 0) | 0);
  const full = () => total >= maxTotal || size >= limits.grepAnswerBytes;
  const scanFile = async (file, rel) => {
    let buf;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > limits.grepFileBytes) return;
      buf = await fs.promises.readFile(file);
    } catch {
      return;
    }
    // A NUL means binary, unless the caller decides by extension as core does.
    if (!textExtensions && buf.subarray(0, 8000).includes(0)) return;
    // Split as core's host-side grep does (a CRLF line keeps its \r), so both give the same answer.
    const lines = buf.toString('utf8').split('\n');
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      const m = re.exec(lines[i]);
      if (!m) continue;
      const match = {
        line: i + 1,
        column: m.index,
        text: lines[i],
        ...(ctx ? { before: lines.slice(Math.max(0, i - ctx), i), after: lines.slice(i + 1, i + 1 + ctx) } : {}),
      };
      // UTF-8 bytes, as the answer is sent (a CJK line is three per character), with the comma between matches; the
      // first match of a file also carries the file's own entry (its path and framing).
      const bytes =
        Buffer.byteLength(JSON.stringify(match)) +
        1 +
        (matches.length ? 0 : Buffer.byteLength(JSON.stringify({ path: rel, matches: [] })) + 1);
      if (size + bytes > limits.grepAnswerBytes) {
        truncated = true;
        size = limits.grepAnswerBytes;
        break;
      }
      matches.push(match);
      total++;
      size += bytes;
      if (full()) {
        truncated = true;
        break;
      }
      if (b.maxCountPerFile && matches.length >= b.maxCountPerFile) break;
    }
    if (matches.length) results.push({ path: rel, matches });
  };

  if (!(await fs.promises.stat(root)).isDirectory()) {
    await scanFile(root, path.basename(root));
    return { results, ...(truncated ? { truncated: true } : {}) };
  }

  // The .gitignore files above the root, as core loads them: the workspace root's, then each directory from the root
  // up to (not including) the workspace root. When the root itself is excluded, none apply (core: look inside on purpose).
  let ignores;
  if (typeof b.ignoreRoot === 'string') {
    ignores = new Gitignores();
    const top = path.normalize(b.ignoreRoot);
    await ignores.add(top, { rootFile: true });
    for (let d = root; d !== top && d !== path.dirname(d); d = path.dirname(d)) await ignores.add(d);
    if (root !== top && ignores.verdict(root, true) !== 'kept') ignores = undefined;
  }

  const walk = async (dir, rel) => {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (ignores && entries.some(d => d.name === '.gitignore')) await ignores.add(dir);
    for (const d of entries) {
      if (full()) return;
      if (d.name === '.git' || (skipNodeModules && d.name === 'node_modules')) continue;
      if (!b.includeHidden && d.name.startsWith('.')) continue;
      const p = path.join(dir, d.name);
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (ignores?.verdict(p, true) === 'ignored') continue;
        await walk(p, r);
      } else if (d.isFile() || d.isSymbolicLink()) {
        if (textExtensions && !textExtensions.has(path.extname(d.name).toLowerCase())) continue;
        if (ignores?.verdict(p, false) === 'ignored') continue;
        // A symlink to a file is read; one to a directory is not followed (scanFile skips it).
        await scanFile(p, r);
      }
    }
  };
  await walk(root, '');
  return { results, ...(truncated ? { truncated: true } : {}) };
}

let grepsRunning = 0;
const grepQueue = [];
async function grepSlot() {
  if (grepsRunning >= LIMITS.grepWorkers) await new Promise(resolve => grepQueue.push(resolve));
  grepsRunning++;
  return () => {
    grepsRunning--;
    grepQueue.shift()?.();
  };
}

/** grepFiles in a worker thread: a pattern that backtracks for ever costs one thread for grepTimeMs, then is stopped. */
async function grep(b) {
  abs(b.path);
  if (typeof b.pattern !== 'string') throw new HttpError(400, 'pattern required');
  try {
    new RegExp(b.pattern, b.caseSensitive ? 'g' : 'gi');
  } catch {
    throw new HttpError(422, 'unsupported pattern', 'EPATTERN');
  }
  const release = once(await grepSlot());
  let worker;
  try {
    worker = new Worker(fileURLToPath(import.meta.url), { workerData: { grep: b } });
  } catch (e) {
    release();
    throw e;
  }
  // The slot is free once the worker has exited, not when its answer (or its time limit) comes: a worker being
  // terminated still runs until then, and the next grep must not start beside it.
  worker.once('exit', release);
  {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void worker.terminate();
        reject(new HttpError(422, `grep did not finish within ${LIMITS.grepTimeMs / 1000} s`, 'ETIMEDOUT'));
      }, LIMITS.grepTimeMs);
      worker.once('message', m => {
        clearTimeout(timer);
        void worker.terminate();
        if (m.ok) resolve(m.value);
        else reject(m.error.code ? fsError(m.error) : new HttpError(500, m.error.message));
      });
      worker.once('error', e => {
        clearTimeout(timer);
        reject(new HttpError(500, String(e?.message ?? e)));
      });
    });
  }
}
const once = fn => {
  let done = false;
  return () => {
    if (!done) ((done = true), fn());
  };
};

/* ---------------------------------------------------------------- HTTP */

function jsonBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', c => {
      n += c.length;
      if (n > LIMITS.jsonBodyBytes) {
        // Answered before the connection goes (see handleApi): the rest of the body is read and dropped, not kept.
        if (!req.tooLarge) {
          req.tooLarge = true;
          chunks.length = 0;
          reject(new HttpError(413, 'body too large'));
        }
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new HttpError(400, 'bad json'));
      }
    });
    req.on('error', reject);
  });
}
const send = (res, code, json) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(json));
};

export async function handleApi(req, res) {
  try {
    const url = new URL(req.url ?? '/', 'http://sandbox');
    const parts = url.pathname.split('/').filter(Boolean); // v1, ...
    const m = req.method;
    if (parts[0] !== 'v1') return send(res, 404, { error: 'not found' });
    const [, area, id, sub, sub2] = parts;
    if (area === 'status' && m === 'GET')
      return send(res, 200, {
        ok: true,
        protocol: PROTOCOL,
        processes: [...procs.values()].filter(p => !p.closed).length,
      });
    if (area === 'processes') {
      if (!id && m === 'POST') {
        const p = startProcess(await jsonBody(req));
        return send(res, 200, { id: p.id, pid: p.pid });
      }
      if (!id && m === 'GET') return send(res, 200, [...procs.values()].map(procInfo));
      const p = getProc(id);
      if (sub === 'output' && m === 'GET')
        return send(
          res,
          200,
          await readOutput(
            p,
            Number(url.searchParams.get('since') ?? 0) || 0,
            Number(url.searchParams.get('waitMs') ?? 0) || 0,
            url.searchParams.get('exited') === '1',
          ),
        );
      if (sub === 'stdin' && sub2 === 'close' && m === 'POST') {
        p.child.stdin?.end();
        return send(res, 200, { ok: true });
      }
      if (sub === 'stdin' && m === 'POST') {
        const { data } = await jsonBody(req);
        if (typeof data !== 'string') throw new HttpError(400, 'data required');
        if (!p.child.stdin || p.child.stdin.destroyed || p.exitCode !== undefined)
          throw new HttpError(409, 'stdin closed', 'EPIPE');
        await new Promise((resolve, reject) =>
          p.child.stdin.write(data, e => (e ? reject(new HttpError(409, 'stdin closed', 'EPIPE')) : resolve())),
        );
        return send(res, 200, { ok: true });
      }
      if (sub === 'kill' && m === 'POST') {
        const b = await jsonBody(req);
        return send(res, 200, { killed: signalCommand(p, typeof b.signal === 'string' ? b.signal : 'SIGKILL') });
      }
      if (!sub && m === 'DELETE') {
        // One still running is forgotten at its end: nobody will read it again.
        if (p.closed) procs.delete(p.id);
        else p.released = true;
        return send(res, 200, { ok: true });
      }
    }
    if (area === 'fs') {
      if (id === 'file' && m === 'GET') {
        const p = abs(url.searchParams.get('path'));
        // One open file for the size and the bytes: a write that replaces the path meanwhile (a new inode) changes
        // neither. The body is the file's first `size` bytes; one truncated in place ends the body short (an error).
        // Non-blocking, so a named pipe with no writer is opened at once and refused below, rather than hang the open.
        const fh = await fsCall(() => fs.promises.open(p, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
        try {
          const st = await fh.stat();
          if (st.isDirectory()) throw new HttpError(400, 'is a directory', 'EISDIR');
          if (!st.isFile()) throw new HttpError(400, 'not a regular file', 'EINVAL');
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(st.size) });
          if (st.size === 0) return void res.end();
          const body = fh.createReadStream({ start: 0, end: st.size - 1, autoClose: false });
          return void (await pipeline(body, res).catch(() => res.destroy()));
        } finally {
          await fh.close().catch(() => {});
        }
      }
      if (id === 'file' && m === 'PUT') return send(res, 200, await writeFile(req, url));
      if (id === 'op' && m === 'POST') return send(res, 200, await fsOp(await jsonBody(req)));
      if (id === 'grep' && m === 'POST') return send(res, 200, await grep(await jsonBody(req)));
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!(e instanceof HttpError)) log('api_error', { error: String(e?.message ?? e) });
    // A body over the limit: answered, then the connection closes rather than read the rest.
    if (req.tooLarge && !res.headersSent) {
      res.setHeader('connection', 'close');
      res.once('finish', () => req.destroy());
    }
    if (!res.headersSent)
      send(res, e.status ?? 500, { error: String(e?.message ?? e), ...(e.code ? { code: e.code } : {}) });
    else res.destroy();
  }
}

/**
 * Answers by request id (`x-mastra-request-id`), so a request the provider sends again after its connection was cut
 * (a suspend, a network fault) gets the first attempt's answer rather than running again: a spawn, an append or stdin
 * write, a move. A duplicate that arrives while the first is still running waits for it. Kept for the last
 * ANSWERS_KEPT requests; an answer larger than ANSWER_BYTES (a listing, a grep, all reads) is not kept, so a duplicate
 * of one runs again, which a read may.
 */
const ANSWERS_KEPT = 256;
const ANSWER_BYTES = 16 << 10;
/**
 * Request ids seen, kept far longer than their answers (an id costs a few dozen bytes): a repeat of one whose answer
 * is gone gets EUNKNOWN rather than running again, since its first attempt ran and its outcome can't be told. Ids
 * whose answer was too large to keep (reads) are not kept here, so their repeats run again.
 *
 * Kept by time, not count: while the first attempt runs, and ID_KEPT_MS after it ends. The provider sends a change
 * again only after an attempt failed (a cut connection or the endpoint's 502) and it resumed the VM, and never more than
 * 5 minutes after the first attempt (its REPLAY_WINDOW_MS); ID_KEPT_MS is well past that, however many requests arrive
 * meanwhile.
 */
const ID_KEPT_MS = 10 * 60_000;
/**
 * The most ids kept at once (a few MB of the VM's memory). An id is never dropped early, which would let its repeat
 * run again: a request that would need one more is refused instead (503 EBUSY), before it runs. Reaching it takes
 * dozens of changes a second for the whole ID_KEPT_MS. The env override is for tests.
 */
const IDS_KEPT = Number(process.env.SANDBOXD_REQUEST_IDS_KEPT) || 50_000;
/** Request id -> when its first attempt ended (undefined while it runs), oldest ended first. */
const seen = new Map();
function forgetOldIds(now = Date.now()) {
  for (const [rid, endedAt] of seen) {
    if (endedAt === undefined) continue;
    if (now - endedAt < ID_KEPT_MS) break;
    seen.delete(rid);
  }
}
const answers = new Map();
/** Settled answers by request id, oldest first: the ones eviction may drop. */
const settled = new Map();
async function answerOnce(req, res) {
  const rid = req.method !== 'GET' ? req.headers['x-mastra-request-id'] : undefined;
  if (typeof rid !== 'string' || !rid || rid.length > 128) return handleApi(req, res);
  const first = answers.get(rid);
  if (first) {
    const a = await first;
    if (a) {
      res.writeHead(a.status, { 'content-type': 'application/json' });
      return void res.end(a.body);
    }
  } else if (seen.has(rid)) {
    return send(res, 409, {
      error: 'this request already ran and its answer is no longer kept: its outcome is unknown',
      code: 'EUNKNOWN',
    });
  }
  forgetOldIds();
  if (seen.size >= IDS_KEPT) {
    return send(res, 503, {
      error: `too many changes in the last ${ID_KEPT_MS / 60_000} minutes to keep their request ids: not run, try again later`,
      code: 'EBUSY',
    });
  }
  seen.set(rid, undefined);
  let settle;
  const answer = new Promise(r => (settle = r));
  answers.set(rid, answer);
  // Only settled answers are evicted: a request still running stays, so its repeat waits for it rather than run again.
  void answer.then(() => {
    // Its id is kept from now (moved to the end, so the oldest ended come first), unless its answer was not kept.
    if (seen.has(rid)) {
      seen.delete(rid);
      seen.set(rid, Date.now());
    }
    settled.delete(rid);
    settled.set(rid, answer);
    for (const [old, kept] of settled) {
      if (settled.size <= ANSWERS_KEPT) break;
      settled.delete(old);
      // Only that answer: the id may have started again since (an answer too large to keep is not kept).
      if (answers.get(old) === kept) answers.delete(old);
    }
  });
  let status = 200;
  const writeHead = res.writeHead.bind(res);
  const end = res.end.bind(res);
  res.writeHead = (code, ...rest) => ((status = code), writeHead(code, ...rest));
  res.end = (body, ...rest) => {
    const text = body === undefined ? '' : String(body);
    if (Buffer.byteLength(text) <= ANSWER_BYTES) settle({ status, body: text });
    else {
      settle(undefined);
      answers.delete(rid);
      seen.delete(rid);
    }
    return end(body, ...rest);
  };
  try {
    return await handleApi(req, res);
  } finally {
    // Ended without an answer (cut part way, its outcome unknown): a duplicate learns that, rather than running it
    // again. A no-op when it answered: the answer was kept above.
    settle({
      status: 503,
      body: JSON.stringify({
        error: 'the first attempt of this request ended without an answer',
        code: 'EINTERRUPTED',
      }),
    });
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** An absolute path that is an executable file, or a name found as one on PATH. */
function executable(name) {
  const dirs = path.isAbsolute(name) ? [''] : (process.env.PATH ?? '').split(':').filter(Boolean);
  return dirs.some(d => {
    try {
      fs.accessSync(path.join(d, name), fs.constants.X_OK);
      return fs.statSync(path.join(d, name)).isFile();
    } catch {
      return false;
    }
  });
}

export async function handleHook(req, res) {
  const hook = (req.url ?? '').startsWith(HOOKS) ? req.url.slice(HOOKS.length).split('?')[0] : '';
  await jsonBody(req).catch(() => {});
  log('hook', { hook });
  if (hook === 'validate') {
    const missing = REQUIRED.filter(b => !executable(b));
    if (missing.length) log('validate_failed', { missing });
    return send(
      res,
      missing.length ? 500 : 200,
      missing.length ? { error: `the image lacks ${missing.join(', ')}` } : { ok: true },
    );
  }
  if (hook === 'ready' || hook === 'run' || hook === 'resume' || hook === 'suspend')
    return send(res, 200, { ok: true });
  if (hook === 'terminate') {
    for (const p of procs.values()) signalCommand(p, 'SIGTERM');
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'unknown hook' });
}

export function main() {
  const api = http.createServer((req, res) => {
    // Marks every answer as sandboxd's, errors without a code included: the endpoint's own refusals carry no such header.
    res.setHeader('x-mastra-sandboxd', '1');
    void answerOnce(req, res);
  });
  const hooks = http.createServer((req, res) => void handleHook(req, res));
  for (const s of [api, hooks]) {
    s.requestTimeout = 0;
    s.headersTimeout = 60_000;
    s.keepAliveTimeout = 65_000;
  }
  hooks.listen(HOOK_PORT, HOST, () => log('hooks_listening', { port: HOOK_PORT }));
  api.listen(API_PORT, HOST, () => log('api_listening', { port: API_PORT }));
}

if (!isMainThread && workerData?.grep) {
  // A grep's worker thread (see grep above): one search, one answer.
  grepFiles(workerData.grep).then(
    value => parentPort.postMessage({ ok: true, value }),
    e => parentPort.postMessage({ ok: false, error: { message: String(e?.message ?? e), code: e?.code } }),
  );
} else if (
  isMainThread &&
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
)
  main();
