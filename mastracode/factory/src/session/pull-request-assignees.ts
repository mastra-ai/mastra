import type { RequestContext } from '@mastra/core/request-context';
import { getFactoryAuthOrgId, getFactoryAuthUserFromContext, getFactoryAuthUserId } from '../auth.js';
import { FACTORY_SLACK_SENDER_KEY } from '../tools/scope.js';

export function slackPullRequestRequester(
  requestContext: RequestContext,
): { userId: string; orgId: string } | undefined {
  const user = getFactoryAuthUserFromContext(requestContext);
  const sender = requestContext.get(FACTORY_SLACK_SENDER_KEY) as { userId: string; orgId: string } | undefined;
  return sender?.orgId === getFactoryAuthOrgId(user) ? sender : undefined;
}

/** Assignment attribution must not change the identity used for repository credentials. */
export function pullRequestAssigneeUserId(requestContext: RequestContext): string | undefined {
  const user = getFactoryAuthUserFromContext(requestContext);
  const sender = requestContext.get(FACTORY_SLACK_SENDER_KEY) as { userId: string; orgId: string } | undefined;
  if (sender) return sender.orgId === getFactoryAuthOrgId(user) ? sender.userId : undefined;
  return getFactoryAuthUserId(user);
}
