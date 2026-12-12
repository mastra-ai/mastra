/**
 * One command run to its end in the VM, for the sandbox's own setup work (mounting storage): its exit code and its whole
 * output, through sandboxd's process API on one endpoint. It runs from `/`, since a mount point is not there yet, and
 * takes its input on stdin, so secrets never show in a process list.
 *
 * It talks to the endpoint it is given rather than through the process manager, because the sandbox runs it while it is
 * still starting (volumes are mounted before `start()` returns, so `onStart` and the first command find them).
 */
import type { Endpoint } from './endpoint';

export interface VmCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface VmCommandOptions {
  /** Written to the command's stdin, which is then closed. */
  stdin?: string;
  /** The command's time limit: sandboxd ends everything it started at it (exit 124). Default 60 s. */
  timeoutMs?: number;
}

/** How long one output poll is held in sandboxd (it caps this at its own LIMITS.maxWaitMs, 25 s). */
const POLL_WAIT_MS = 20_000;

export async function runInVm(
  endpoint: Endpoint,
  command: string,
  opts: VmCommandOptions = {},
): Promise<VmCommandResult> {
  const started = await endpoint.json<{ id: string }>('/v1/processes', {
    json: {
      command,
      cwd: '/',
      stdin: opts.stdin === undefined ? 'ignore' : 'pipe',
      timeoutMs: opts.timeoutMs ?? 60_000,
    },
  });
  const ref = started.id;
  try {
    if (opts.stdin !== undefined) {
      // A command that ended before reading its input fails this write: its own exit says why.
      await endpoint
        .json(`/v1/processes/${ref}/stdin`, { json: { data: opts.stdin } })
        .then(() => endpoint.json(`/v1/processes/${ref}/stdin/close`, { json: {} }))
        .catch(() => {});
    }
    let since = 0;
    let stdout = '';
    let stderr = '';
    for (;;) {
      const r = await endpoint.json<{ chunks: { s: 'o' | 'e'; d: string }[]; next: number; exitCode?: number }>(
        `/v1/processes/${ref}/output`,
        { query: { since, waitMs: POLL_WAIT_MS }, timeoutMs: POLL_WAIT_MS + 30_000 },
      );
      for (const c of r.chunks) {
        if (c.s === 'o') stdout += c.d;
        else stderr += c.d;
      }
      since = r.next;
      // The exit, not the end of output: a FUSE daemon the command started keeps its output open for as long as it runs.
      if (r.exitCode !== undefined) return { exitCode: r.exitCode, stdout, stderr };
    }
  } finally {
    await endpoint.fetch(`/v1/processes/${ref}`, { method: 'DELETE' }).catch(() => {});
  }
}
