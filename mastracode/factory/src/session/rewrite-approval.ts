import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context, Next } from 'hono';
import { z } from 'zod';

import { getFactoryAuthUser, getFactoryAuthOrgId, getFactoryAuthUserId, isAdminInCurrentOrg } from '../auth.js';
import type { FactoryAuthUser } from '../auth.js';
import type { SourceControlSession, SourceControlStorageHandle } from '../storage/domains/source-control/base.js';

interface Answer {
  orgId: string;
  actorId: string;
  sessionId: string;
  toolCallId: string;
  proposalId: string;
  admin: boolean;
  used?: boolean;
}

const DIRECT_APPROVAL_REQUIRED =
  'A rewrite requires a direct approval from the session owner or an authorized organization admin.';
const answerSchema = z.object({
  toolCallId: z.string().min(1),
  resumeData: z.object({ action: z.enum(['approved', 'rejected']), proposalId: z.unknown().optional() }).optional(),
  decision: z.enum(['approve', 'decline']).optional(),
  proposalId: z.unknown().optional(),
});
const answering = new AsyncLocalStorage<Answer>();

/**
 * A resumed tool can run as the session owner even when a follower answered.
 * Keep the authenticated HTTP actor outside the model, run snapshot and resume data.
 * Internal auto-approvals and answers from another agent never enter this scope.
 */
export function rewriteApprovalContext(
  auth: Parameters<typeof isAdminInCurrentOrg>[0],
  gitlab: Pick<SourceControlStorageHandle, 'sessions' | 'sessionRepositories'> | undefined,
  waitingTool?: (sessionId: string, toolCallId: string) => string | undefined,
) {
  return async (c: Context, next: Next) => {
    if (!gitlab || c.req.method !== 'POST') return next();
    const direct = /\/agent-controller\/[^/]+\/sessions\/([^/]+)\/tool-suspension$/.exec(c.req.path);
    const match = direct ?? /\/web\/user-sessions\/([^/]+)\/parked-approval$/.exec(c.req.path);
    if (!match || c.req.raw.bodyUsed) return next();
    // Only an explicitly open Factory has a local owner. Missing credentials on a gated one never do.
    const user: FactoryAuthUser | undefined = auth
      ? getFactoryAuthUser(c)
      : { workosId: 'local', organizationId: 'local' };
    const actorId = getFactoryAuthUserId(user);
    const orgId = getFactoryAuthOrgId(user);
    if (!user || !actorId || !orgId) return next();
    const body = answerSchema.safeParse(
      await c.req.raw
        .clone()
        .json()
        .catch(() => undefined),
    );
    if (!body.success || (direct ? !body.data.resumeData : !body.data.decision)) return next();
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(match[1]!);
    } catch {
      return c.json({ error: 'Invalid session ID.' }, 400);
    }
    const { toolCallId } = body.data;
    // An unrelated tool may use its own proposalId. After a restart the live
    // suspension can be absent, so fall back to the persisted proposal below.
    const tool = waitingTool?.(sessionId, toolCallId);
    if (tool && tool !== 'source_control_rewrite_branch') return next();
    const proposalId = direct ? body.data.resumeData?.proposalId : body.data.proposalId;
    // Ordinary gate approvals have no suspension. The parked route itself refuses
    // a rewrite without both IDs before claiming it. Direct resumes need the persisted check.
    if (!direct && !tool && proposalId === undefined) return next();
    // Reject an old tab before the controller claims the current suspension. A
    // tool call ID can be reused, including after the controller is recreated.
    const rows = await gitlab.sessionRepositories.listBySession({ sessionId });
    const pending = rows.find(row => row.branchRewrite?.pending?.toolCallId === toolCallId)?.branchRewrite;
    if (!tool && !pending && proposalId === undefined) return next();
    const session = await gitlab.sessions.getBySessionId(sessionId);
    if (!session) return next();
    const admin =
      session.orgId === orgId &&
      actorId !== session.userId &&
      session.visibility === 'org' &&
      !user.apiKeyPermissions &&
      (await isAdminInCurrentOrg(auth, user));
    if (user.apiKeyPermissions || session.orgId !== orgId || (session.userId !== actorId && !admin)) {
      return c.json({ error: DIRECT_APPROVAL_REQUIRED }, 403);
    }
    if (!pending || pending.id !== proposalId) {
      return c.json(
        { error: 'This rewrite proposal is stale or missing. Review the current proposal and try again.' },
        409,
      );
    }
    if (direct ? body.data.resumeData?.action !== 'approved' : body.data.decision !== 'approve') return next();
    return answering.run(
      {
        orgId,
        actorId,
        sessionId,
        toolCallId,
        proposalId,
        admin,
      },
      next,
    );
  };
}

export function rewriteApprover(
  session: Pick<SourceControlSession, 'orgId' | 'userId' | 'sessionId'> & { visibility?: string },
  toolCallId: string,
  proposalId: string | undefined,
  mode: 'check' | 'consume',
): string {
  const answer = answering.getStore();
  if (
    !answer ||
    answer.orgId !== session.orgId ||
    answer.sessionId !== session.sessionId ||
    answer.toolCallId !== toolCallId ||
    answer.proposalId !== proposalId ||
    (answer.actorId !== session.userId && (session.visibility !== 'org' || !answer.admin))
  ) {
    throw new Error(DIRECT_APPROVAL_REQUIRED);
  }
  if (answer.used) throw new Error('This approval has already been used.');
  if (mode === 'consume') answer.used = true;
  return answer.actorId;
}
