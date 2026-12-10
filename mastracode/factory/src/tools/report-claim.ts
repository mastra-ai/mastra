import { randomUUID } from 'node:crypto';

import type { LeaseProvider } from '@mastra/core/events';

import type { FactoryReporting } from './reports.js';

/** Outlasts a replay of an old run end to a session loaded later. The key only matches an identical report. */
const REPORT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
/** Redis queues commands while it reconnects, so an unbounded wait could hold a report back indefinitely. */
const REPORT_CLAIM_TIMEOUT_MS = 5_000;
/** Longer than a normal send, so a holder whose send failed has given the lease back by the second ask. */
const REPORT_CLAIM_RETRY_MS = 15_000;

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
 * session. When the backend can't say another process has it, the report is claimed: a possible
 * duplicate is better than a lost report.
 */
export function createReportClaim(
  leases: LeaseProvider,
  { retryAfterMs = REPORT_CLAIM_RETRY_MS }: { retryAfterMs?: number } = {},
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
    const acquire = async () => {
      try {
        const lease = await withinTimeout(leases.acquireLease(key, owner, REPORT_CLAIM_TTL_MS));
        // No owner: the holder is unknown (a closed Redis pubsub answers this way), so nobody is known to send it.
        return lease.acquired || !lease.owner;
      } catch (error) {
        console.warn('[Factory reports] Unable to claim a run-end report; sending it anyway.', error);
        return true;
      }
    };
    if (await acquire()) return { claimed: true, release };
    // Another process holds it. Asked once more: a holder whose send failed has given it back.
    await new Promise<void>(resolve => setTimeout(resolve, retryAfterMs).unref?.());
    return { claimed: await acquire(), release };
  };
}
