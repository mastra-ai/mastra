import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { forwardRef } from 'react';
// Imported through the package's public exports on purpose: CI's Changed Test
// Gate typechecks this file against the base branch (see `paths` below), and
// `@/exports` keeps exposing the provider wherever its implementation lives.
import { LinkComponentProvider } from '@/exports';
import type { LinkComponentProviderProps } from '@/exports';

/**
 * Anchor stub for tests that render components which route through the framework
 * `Link`. Mirrors the real `Link` contract (accepts both `to` and `href`) so
 * assertions can read the resolved `href`.
 */
export const StubLink = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string }>(
  function StubLink({ children, to, href, ...props }, ref) {
    return (
      <a ref={ref} href={to ?? href} {...props}>
        {children}
      </a>
    );
  },
);

// Every path resolves to the id-bearing route so tests can assert real hrefs
// where they matter and simply render everywhere else.
//
// Typed via assertion (not annotation) on purpose: the former CI Changed Test Gate
// typechecks this file against the base branch, whose `LinkComponentPaths`
// may not match the head branch's exactly. The assertion tolerates extra
// keys so the stub can carry entries for both versions.
const paths: Record<string, (...args: any[]) => string> = {
  agentLink: id => `/agents/${id}`,
  agentsLink: () => '/agents',
  agentToolLink: (agentId, toolId) => `/agents/${agentId}/tools/${toolId}`,
  agentSkillLink: (agentId, skillName) => `/agents/${agentId}/skills/${skillName}`,
  agentThreadLink: (agentId, threadId) => `/agents/${agentId}/threads/${threadId}`,
  agentNewThreadLink: agentId => `/agents/${agentId}/threads/new`,
  workflowsLink: () => '/workflows',
  workflowLink: id => `/workflows/${id}`,
  schedulesLink: () => '/schedules',
  scheduleLink: id => `/schedules/${id}`,
  networkLink: id => `/networks/${id}`,
  networkNewThreadLink: id => `/networks/${id}/chat/new`,
  networkThreadLink: (networkId, threadId) => `/networks/${networkId}/chat/${threadId}`,
  scorerLink: (id: string, params?: { scoreId?: string; entity?: string }) => {
    const query = new URLSearchParams();
    if (params?.entity) query.set('entity', params.entity);
    if (params?.scoreId) query.set('scoreId', params.scoreId);
    const search = query.toString();
    return search ? `/scorers/${id}?${search}` : `/scorers/${id}`;
  },
  cmsScorersCreateLink: () => '/cms/scorers/create',
  cmsScorerEditLink: id => `/cms/scorers/${id}`,
  cmsAgentCreateLink: () => '/cms/agents/create',
  cmsAgentEditLink: id => `/cms/agents/${id}`,
  promptBlockLink: id => `/prompt-blocks/${id}`,
  promptBlocksLink: () => '/prompt-blocks',
  cmsPromptBlockCreateLink: () => '/cms/prompt-blocks/create',
  cmsPromptBlockEditLink: id => `/cms/prompt-blocks/${id}`,
  toolLink: id => `/tools/${id}`,
  skillLink: skillName => `/skills/${skillName}`,
  workspacesLink: () => '/workspaces',
  workspaceLink: id => `/workspaces/${id ?? ''}`,
  workspaceSkillLink: skillName => `/workspaces/skills/${skillName}`,
  processorsLink: () => '/processors',
  processorLink: id => `/processors/${id}`,
  mcpServerLink: id => `/mcps/${id}`,
  mcpServerToolLink: (serverId, toolId) => `/mcps/${serverId}/tools/${toolId}`,
  workflowRunLink: (workflowId, runId) => `/workflows/${workflowId}/runs/${runId}`,
  datasetLink: id => `/datasets/${id}`,
  datasetItemLink: (datasetId, itemId) => `/datasets/${datasetId}/items/${itemId}`,
  // Only used by the base branch's `LinkComponentPaths` (see comment above).
  datasetExperimentLink: (datasetId, experimentId) => `/datasets/${datasetId}/experiments/${experimentId}`,
  experimentLink: id => `/experiments/${id}`,
  experimentItemLink: (id, itemId) => `/experiments/${id}/items/${itemId}`,
  traceLink: (traceId, spanId) => `/traces?traceId=${traceId}${spanId ? `&spanId=${spanId}` : ''}`,
};

// eslint-disable-next-line react-refresh/only-export-components -- test helper co-located with the provider.
export const stubLinkPaths = paths as LinkComponentProviderProps['paths'];

/** Wraps children in a `LinkComponentProvider` backed by {@link StubLink}. */
export function TestLinkProvider({
  children,
  paths: overrides,
  navigate = () => {},
}: {
  children: ReactNode;
  /** Overrides individual paths, e.g. `() => ''` to simulate an app without that route. */
  paths?: Partial<LinkComponentProviderProps['paths']>;
  /** Where the app navigates to; spy on it to assert a route a button opens. */
  navigate?: LinkComponentProviderProps['navigate'];
}) {
  return (
    <LinkComponentProvider Link={StubLink} navigate={navigate} paths={{ ...stubLinkPaths, ...overrides }}>
      {children}
    </LinkComponentProvider>
  );
}
