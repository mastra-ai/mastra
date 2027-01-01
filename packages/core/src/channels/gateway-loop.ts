import { abortableSleep } from '../workflows/utils';

const SESSION_MS = 24 * 60 * 60 * 1000;
/**
 * `@chat-adapter/discord` hides login errors, so a rejected login looks like a session that
 * ended normally. A session shorter than this counts as a failed connect.
 */
export const HEALTHY_SESSION_MS = 60 * 1000;
export const INITIAL_BACKOFF_MS = 5 * 1000;
export const MAX_BACKOFF_MS = 5 * 60 * 1000;

/** An adapter's `startGatewayListener`. It passes a promise that lasts as long as the session to `waitUntil`. */
export type StartGatewaySession = (
  options: { waitUntil: (session: Promise<unknown>) => void },
  durationMs: number,
  signal: AbortSignal,
) => Promise<Response>;

/** Keeps one gateway session open until `signal` aborts. Never rejects. */
export async function runGatewayLoop({
  startSession,
  signal,
  log,
}: {
  startSession: StartGatewaySession;
  signal: AbortSignal;
  log: (level: 'info' | 'error', message: string, fields?: { error?: unknown }) => void;
}): Promise<void> {
  let backoffMs = INITIAL_BACKOFF_MS;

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
      log('info', 'Gateway session ended, reconnecting', { error });
      continue;
    }

    log(
      'error',
      `Gateway failed to connect, retrying in ${backoffMs / 1000}s. If this repeats, check the credentials and the permissions or intents the platform requires.`,
      { error },
    );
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
