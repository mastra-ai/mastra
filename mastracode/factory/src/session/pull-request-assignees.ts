import type { RequestContext } from '@mastra/core/request-context';
import { getFactoryAuthOrgId, getFactoryAuthUserFromContext } from '../auth.js';
import { FACTORY_SLACK_SENDER_KEY } from '../tools/scope.js';

export function slackPullRequestRequester(
  requestContext: RequestContext,
): { userId: string; orgId: string } | undefined {
  const user = getFactoryAuthUserFromContext(requestContext);
  const sender = requestContext.get(FACTORY_SLACK_SENDER_KEY) as { userId: string; orgId: string } | undefined;
  return sender?.orgId === getFactoryAuthOrgId(user) ? sender : undefined;
}
