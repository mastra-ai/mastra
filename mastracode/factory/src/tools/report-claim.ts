import { randomUUID } from 'node:crypto';

import type { LeaseProvider } from '@mastra/core/events';

import type { FactoryReporting } from './reports.js';

/** Outlasts a replay of an old run end to a session loaded later. The key only matches an identical report. */
const REPORT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
/** Long enough for a normal send, short enough that a claimant that died or hangs frees the report. */
const REPORT_CLAIM_IN_FLIGHT_MS = 30_000;
/** Redis queues commands while it reconnects, so an unbounded wait could hold a report back indefinitely. */
const REPORT_CLAIM_TIMEOUT_MS = 5_000;

function withinTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`The lease backend did not answer within ${REPORT_CLAIM_TIMEOUT_MS} ms.`)),
        REPORT_CLAIM_TIMEOUT_MS,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Claims a report through the pubsub's leases, so one process sends it however many hold the
 * session. A process that loses the claim asks once more after the in-flight window: a holder that
 * sent kept the claim for 24 hours, so it stays quiet; a holder whose send failed, or that died or
 * hangs, has let go, so it sends. A send slower than that window can go out twice, which beats a
 * lost report.
 */
export function createReportClaim(
  leases: LeaseProvider,
  {
    inFlightMs = REPORT_CLAIM_IN_FLIGHT_MS,
    // After the in-flight window, so a claimant that died has let go by then.
    retryAfterMs = inFlightMs + REPORT_CLAIM_TIMEOUT_MS,
  }: { inFlightMs?: number; retryAfterMs?: number } = {},
): NonNullable<FactoryReporting['claim']> {
  return async key => {
    // Fresh per claim: the same owner may acquire its own lease again, which would let a replay through.
    const owner = randomUUID();
    const release = async () => {
      try {
        await withinTimeout(leases.releaseLease(key, owner));
      } catch {
        // The lease expires by itself.
      }
    };
    // The same owner acquiring again refreshes its lease, or re-takes it if it lapsed.
    const keep = async () => {
      try {
        await withinTimeout(leases.acquireLease(key, owner, REPORT_CLAIM_TTL_MS));
      } catch {
        // At worst a later replay of this run end is sent again.
      }
    };
    const acquire = async () => {
      try {
        const lease = await withinTimeout(leases.acquireLease(key, owner, inFlightMs));
        // No owner: the holder is unknown (a closed Redis pubsub answers this way), so nobody is known to send it.
        return lease.acquired || !lease.owner;
      } catch (error) {
        console.warn('[Factory reports] Unable to claim a run-end report; sending it anyway.', error);
        return true;
      }
    };
    if (await acquire()) return { claimed: true, release, keep };
    await new Promise<void>(resolve => setTimeout(resolve, retryAfterMs).unref?.());
    return { claimed: await acquire(), release, keep };
  };
}
