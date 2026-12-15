import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import type { IMastraLogger } from '../logger';

/**
 * Steps every agent run takes while it is prepared, whichever runtime starts it.
 */

/** Memory stores and recalls a run's messages by thread and resource, so a run that uses memory needs both. */
export function throwMissingMemoryIds({
  agentName,
  threadId,
  resourceId,
  logger,
}: {
  agentName: string;
  threadId: string | undefined;
  resourceId: string | undefined;
  logger?: IMastraLogger;
}): never {
  const error = new MastraError({
    id: 'AGENT_MEMORY_MISSING_RESOURCE_ID',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    details: {
      agentName,
      threadId: threadId || '',
      resourceId: resourceId || '',
    },
    text: `A resourceId and a threadId must be provided when using Memory. Saw threadId "${threadId}" and resourceId "${resourceId}"`,
  });
  logger?.trackException(error);
  throw error;
}
