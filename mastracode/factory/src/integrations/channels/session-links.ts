import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';

import { factorySettingsUrl, factoryUiOrigin } from '../../links.js';
import { readFactorySessionScope } from '../../rules/binding-context.js';

export const SESSION_LINK_LABEL = 'Open session ↗';

export interface SessionLinkTarget {
  threadId: string;
  sessionId: string;
  resourceId: string;
  factoryProjectId?: string;
}

/**
 * The web URL for a session, or undefined without a public origin. Same
 * routes the Factory UI navigates to: a repo-backed thread's Factory session
 * id is the workspace segment; chat-only threads keep the literal `channel`
 * segment and name their session in the query; a session with no factory
 * falls back to the factory-agnostic /threads/ redirect, which forwards the
 * query through.
 */
export function sessionLink({
  threadId,
  sessionId,
  resourceId,
  factoryProjectId,
}: SessionLinkTarget): string | undefined {
  const origin = factoryUiOrigin();
  if (!origin) return undefined;
  const isChatOnly = resourceId.startsWith('channel:');
  const sessionParam = `?sessionId=${encodeURIComponent(sessionId)}`;
  if (!factoryProjectId) return `${origin}/threads/${encodeURIComponent(threadId)}${sessionParam}`;
  const workspaceSegment = isChatOnly ? 'channel' : encodeURIComponent(sessionId);
  return `${origin}/factories/${encodeURIComponent(factoryProjectId)}/workspaces/${workspaceSegment}/threads/${encodeURIComponent(threadId)}${isChatOnly ? sessionParam : ''}`;
}

export function sessionLinkFromRequest(requestContext: RequestContext): string | undefined {
  const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
  if (!controller?.threadId) return undefined;
  return sessionLink({
    threadId: controller.threadId,
    sessionId: controller.sessionId,
    resourceId: controller.resourceId,
    factoryProjectId: readFactorySessionScope(requestContext)?.factoryProjectId,
  });
}

export function modelSettingsLink(factoryProjectId: string): string | undefined {
  return factorySettingsUrl(factoryProjectId, 'models');
}

export function memorySettingsLink(factoryProjectId: string): string | undefined {
  return factorySettingsUrl(factoryProjectId, 'memory');
}

/** `VOICE_INPUT_ANCHOR` in factory-ui's `settingsSections.ts`; the voice section scrolls itself into view on this hash. */
export function voiceSettingsLink(factoryProjectId: string): string | undefined {
  const models = modelSettingsLink(factoryProjectId);
  return models && `${models}#voice-input`;
}
