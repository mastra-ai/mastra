import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context, Next } from 'hono';
import { z } from 'zod';

import { getFactoryAuthUser, getFactoryAuthOrgId, getFactoryAuthUserId, isAdminInCurrentOrg } from '../auth.js';
import type { SourceControlSession } from '../storage/domains/source-control/base.js';

interface Answer {
  orgId: string;
  actorId: string;
  sessionId: string;
  toolCallId: string;
  isAdmin: () => Promise<boolean>;
  used?: boolean;
}

const answerSchema = z.object({
  toolCallId: z.string().min(1),
  resumeData: z.object({ action: z.literal('approved') }).optional(),
  decision: z.literal('approve').optional(),
});
const answering = new AsyncLocalStorage<Answer>();

/**
 * A resumed tool can run as the session owner even when a follower answered.
 * Keep the authenticated HTTP actor outside the model, run snapshot and resume data.
 * Internal auto-approvals and answers from another agent never enter this scope.
 */
export function rewriteApprovalContext(auth: Parameters<typeof isAdminInCurrentOrg>[0]) {
  return async (c: Context, next: Next) => {
    if (c.req.method !== 'POST') return next();
    const direct = /\/agent-controller\/[^/]+\/sessions\/([^/]+)\/tool-suspension$/.exec(c.req.path);
    const match = direct ?? /\/web\/user-sessions\/([^/]+)\/parked-approval$/.exec(c.req.path);
    if (!match || c.req.raw.bodyUsed) return next();
    const user = getFactoryAuthUser(c);
    const actorId = getFactoryAuthUserId(user);
    const orgId = getFactoryAuthOrgId(user);
    if (!user || user.apiKeyPermissions || !actorId || !orgId) return next();
    const body = answerSchema.safeParse(
      await c.req.raw
        .clone()
        .json()
        .catch(() => undefined),
    );
    if (!body.success || (direct ? !body.data.resumeData : !body.data.decision)) return next();
    let admin: Promise<boolean> | undefined;
    return answering.run(
      {
        orgId,
        actorId,
        sessionId: decodeURIComponent(match[1]!),
        toolCallId: body.data.toolCallId,
        isAdmin: () => (admin ??= isAdminInCurrentOrg(auth, user)),
      },
      next,
    );
  };
}

export async function rewriteApprover(
  session: Pick<SourceControlSession, 'orgId' | 'userId' | 'sessionId'> & { visibility?: string },
  toolCallId: string,
  mode: 'check' | 'consume',
): Promise<string> {
  const answer = answering.getStore();
  if (
    !answer ||
    answer.orgId !== session.orgId ||
    answer.sessionId !== session.sessionId ||
    answer.toolCallId !== toolCallId ||
    (answer.actorId !== session.userId && (session.visibility !== 'org' || !(await answer.isAdmin())))
  ) {
    throw new Error('A rewrite requires a direct approval from the session owner or an authorized organization admin.');
  }
  if (answer.used) throw new Error('This approval has already been used.');
  if (mode === 'consume') answer.used = true;
  return answer.actorId;
}
