import type { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import type { AgentRouteHandler } from '../core/agent-router.ts';
import { loadEnabledFlagContext, type BooleanFlagReference } from '../core/feature-flags/posthog.ts';
import type { FlagSubject } from '../core/feature-flags/resolver.ts';
import { bindAgentRouterRequest } from '../tools/route-agent-request.ts';

type StudioChatDenial = { status: 400 | 403; error: string };
export type StudioChatPolicy = (turn: {
  mastra: Mastra;
  message: string;
  user: FlagSubject;
  exampleProfile?: FlagSubject;
  requestContext: RequestContext;
  signal: AbortSignal;
}) => StudioChatDenial | void | Promise<StudioChatDenial | void>;

export type StudioChatPolicies = Readonly<Record<string, StudioChatPolicy>>;

/** Runs a registered agent after checking the signed-in profile. */
export function gatedStudioChat(
  flag: BooleanFlagReference,
  deniedMessage = 'Chat access is required.',
): StudioChatPolicy {
  return async ({ user, signal, requestContext }) => {
    const flags = await loadEnabledFlagContext(user, flag, signal);
    if (!flags) return { status: 403, error: deniedMessage };
    requestContext.set('featureFlags', flags.get('featureFlags'));
  };
}

/** Gives the router agent a single-use callback for the selected example profile. */
export function routedStudioChat(route: AgentRouteHandler): StudioChatPolicy {
  return ({ mastra, message, exampleProfile, requestContext, signal }) => {
    if (!exampleProfile) return { status: 400, error: 'Select an example profile.' };
    bindAgentRouterRequest(requestContext, (tracingContext, abortSignal) =>
      route(
        mastra,
        message,
        exampleProfile,
        tracingContext,
        abortSignal ? AbortSignal.any([signal, abortSignal]) : signal,
      ),
    );
  };
}
