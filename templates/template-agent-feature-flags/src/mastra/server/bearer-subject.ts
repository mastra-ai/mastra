import type { RequestContext } from '@mastra/core/request-context';
import { HTTPException } from '@mastra/server/server-adapter';
import type { FlagSubject } from '../core/feature-flags/resolver.ts';

/** Reads the authenticated demo subject used for targeting on bearer-only routes. */
export function requireBearerSubject(request: Request | undefined, context: RequestContext) {
  const user = context.get('user') as FlagSubject | undefined;
  if (!user || !/^Bearer [^\s]+$/i.test(request?.headers.get('Authorization') ?? '')) {
    throw new HTTPException(401, { message: 'A valid bearer token is required.' });
  }
  return user;
}
