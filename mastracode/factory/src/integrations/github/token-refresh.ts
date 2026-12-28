import type { RequestContext } from '@mastra/core/request-context';

import type { GithubPatKind } from './pat.js';

const GITHUB_TOKEN_INJECTOR_CONTEXT_KEY = 'factoryGithubTokenInjector';
const GITHUB_TOKEN_INJECTOR_RESOLVER_CONTEXT_KEY = 'factoryGithubTokenInjectorResolver';
const GITHUB_PAT_KIND_CONTEXT_KEY = 'factoryGithubPatKind';
const GITHUB_REFRESH_TARGET_CONTEXT_KEY = 'factoryGithubRefreshTarget';

/** `pat` marks an org PAT, which is never replaced for age. */
type GithubTokenInjector = (token: string, pat?: boolean) => void;
type GithubTokenInjectorResolver = () => GithubTokenInjector;

/** The authorized GitHub repository behind the request's Factory session. */
export interface GithubRefreshTarget {
  orgId: string;
  repositoryId: string;
  /**
   * Mints the token `GH_TOKEN` carries the same way the sandbox boot did (one
   * credential for every environment repository when the provider can, else
   * the session repository's, with the agent told through the environment
   * signal). Absent for a single-repository session, which re-mints its own.
   */
  mint?: () => Promise<string>;
}

/**
 * The workspace resolver writes these keys on every resolution. Agent memoizes a resolution only
 * while the request context is unchanged, and any `set` counts as a change, so a key is written
 * only when its value differs.
 */
function setIfChanged(requestContext: RequestContext, key: string, value: unknown): void {
  if (requestContext.get(key) !== value) requestContext.set(key, value);
}

/** Recorded by the workspace resolver once it has authorized a GitHub-backed
 * session, before the sandbox starts, so the refresh tool is offered only to
 * sessions it can serve. */
export function registerGithubRefreshTarget(requestContext: RequestContext, target: GithubRefreshTarget): void {
  setIfChanged(requestContext, GITHUB_REFRESH_TARGET_CONTEXT_KEY, target);
}

export function getGithubRefreshTarget(requestContext: RequestContext): GithubRefreshTarget | undefined {
  return requestContext.get(GITHUB_REFRESH_TARGET_CONTEXT_KEY) as GithubRefreshTarget | undefined;
}

export function registerGithubTokenInjector(requestContext: RequestContext, injector: GithubTokenInjector): void {
  setIfChanged(requestContext, GITHUB_TOKEN_INJECTOR_RESOLVER_CONTEXT_KEY, undefined);
  setIfChanged(requestContext, GITHUB_TOKEN_INJECTOR_CONTEXT_KEY, injector);
}

export function registerGithubTokenInjectorResolver(
  requestContext: RequestContext,
  resolver: GithubTokenInjectorResolver,
): void {
  setIfChanged(requestContext, GITHUB_TOKEN_INJECTOR_CONTEXT_KEY, undefined);
  setIfChanged(requestContext, GITHUB_TOKEN_INJECTOR_RESOLVER_CONTEXT_KEY, resolver);
}

/** Record which PAT kind the active sandbox was provisioned with, so token
 * refresh re-injects the same credential (review-board sandboxes keep the
 * reviewer token instead of being clobbered with the worker token). */
export function registerGithubPatKind(requestContext: RequestContext, kind: GithubPatKind): void {
  setIfChanged(requestContext, GITHUB_PAT_KIND_CONTEXT_KEY, kind);
}

export function getRegisteredGithubPatKind(requestContext: RequestContext): GithubPatKind {
  const kind = requestContext.get(GITHUB_PAT_KIND_CONTEXT_KEY);
  return kind === 'reviewer' ? 'reviewer' : 'default';
}

export function requireGithubTokenInjector(requestContext: RequestContext): GithubTokenInjector {
  const resolver = requestContext.get(GITHUB_TOKEN_INJECTOR_RESOLVER_CONTEXT_KEY) as
    GithubTokenInjectorResolver | undefined;
  if (resolver) return resolver();

  const injector = requestContext.get(GITHUB_TOKEN_INJECTOR_CONTEXT_KEY) as GithubTokenInjector | undefined;
  if (!injector) {
    throw new Error('GitHub token refresh requires an active Factory sandbox workspace.');
  }
  return injector;
}
