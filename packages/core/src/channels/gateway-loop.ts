import { abortableSleep } from '../workflows/utils';
import type { ChannelLogContext } from './agent-channels';

/** How long one session runs before it is replaced by a new one. */
const SESSION_MS = 24 * 60 * 60 * 1000;
/**
 * A session shorter than this counts as a failed connect. `@chat-adapter/discord`
 * swallows login errors, so a rejected login looks like a session that ended normally.
 */
export const HEALTHY_SESSION_MS = 60 * 1000;
export const INITIAL_BACKOFF_MS = 5 * 1000;
export const MAX_BACKOFF_MS = 5 * 60 * 1000;
/** Failed connects in a row before the log says what to check. */
const FAILURE_HINT_THRESHOLD = 3;

/** An adapter's `startGatewayListener`: it hands the session's lifetime to `waitUntil`. */
export type StartGatewaySession = (
  options: { waitUntil: (session: Promise<unknown>) => void },
  durationMs: number,
  signal: AbortSignal,
) => Promise<Response>;

/** Keep one gateway session open until `signal` aborts. Never rejects. */
export async function runGatewayLoop({
  startSession,
  signal,
  log,
}: {
  startSession: StartGatewaySession;
  signal: AbortSignal;
  log: (level: 'info' | 'warn' | 'error', message: string, fields?: ChannelLogContext) => void;
}): Promise<void> {
  let backoffMs = INITIAL_BACKOFF_MS;
  let failures = 0;

  while (!signal.aborted) {
    const startedAt = Date.now();
    let error: unknown;
    try {
      await runSession(startSession, signal);
    } catch (err) {
      error = err;
    }
    if (signal.aborted) return;

    if (Date.now() - startedAt >= HEALTHY_SESSION_MS) {
      backoffMs = INITIAL_BACKOFF_MS;
      failures = 0;
      // No delay: messages sent while disconnected are not replayed to the new session.
      log('info', 'Gateway session ended, reconnecting', error === undefined ? undefined : { error });
      continue;
    }

    failures += 1;
    log('warn', `Gateway failed to connect, retrying in ${backoffMs / 1000}s`, { failures, error });
    if (failures === FAILURE_HINT_THRESHOLD) {
      log(
        'error',
        `Gateway failed to connect ${failures} times in a row. Check the credentials, and the permissions or intents the platform requires.`,
        { error },
      );
    }
    await abortableSleep(backoffMs, signal);
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  }
}

async function runSession(startSession: StartGatewaySession, signal: AbortSignal): Promise<void> {
  const sessions: Promise<unknown>[] = [];
  const response = await startSession(
    {
      waitUntil: session => {
        // It can reject before `startSession` returns, when nothing awaits it yet.
        session.catch(() => {});
        sessions.push(session);
      },
    },
    SESSION_MS,
    signal,
  );
  if (!response.ok) throw new Error(`Gateway listener refused to start (status ${response.status})`);
  if (sessions.length === 0) throw new Error('Gateway listener did not start a session');
  await Promise.all(sessions);
}
