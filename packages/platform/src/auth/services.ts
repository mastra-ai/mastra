import { PlatformApi } from '../provisioning';
import { listOrganizations, platformApiUrl } from './credentials';

export interface LoginSelection {
  apiUrl?: string;
  organizationId?: string;
  projectId?: string;
  memoryInstanceId?: string;
  knowledgeInstanceId?: string;
}

function select<T extends { id: string }>(choices: T[], id: string | undefined, kind: string) {
  if (id === undefined) return choices.length === 1 ? choices[0] : undefined;
  const selected = choices.find(item => item.id === id);
  if (!selected) throw new Error(`Selected ${kind} is not available`);
  return selected;
}

/** Read-only. Repeat with explicit IDs for ambiguous selections. Empty lists never provision resources. */
export async function discoverLogin(token: string, selection: LoginSelection = {}) {
  const apiUrl = selection.apiUrl ?? platformApiUrl();
  const organizations = await listOrganizations(token, { apiUrl });
  const organization = select(organizations, selection.organizationId, 'organization');
  if (!organization) return { stage: 'organization' as const, organizations };
  const { MastraPlatform } = await import('../mastra-platform');
  const platform = new MastraPlatform({ accessToken: token, apiUrl, organizationId: organization.id });
  const projects = (await platform.projects.list()).filter(p => p.organizationId === organization.id);
  const project = select(projects, selection.projectId, 'project');
  if (!project) return { stage: 'project' as const, organization, projects };
  const client = platform.getProject(project.id);
  const [memory, knowledge] = await Promise.all([client.memoryInstances.list(), client.knowledgeInstances.list()]);
  const memoryInstances = memory.filter(i => i.projectId === project.id && i.status === 'ready');
  const knowledgeInstances = knowledge.filter(i => i.projectId === project.id && i.status === 'ready');
  const memoryInstance = select(memoryInstances, selection.memoryInstanceId, 'memory instance');
  const knowledgeInstance = select(knowledgeInstances, selection.knowledgeInstanceId, 'knowledge instance');
  const ambiguous =
    (!memoryInstance && memoryInstances.length > 1) || (!knowledgeInstance && knowledgeInstances.length > 1);
  return {
    stage: ambiguous ? ('instances' as const) : ('ready' as const),
    organization,
    project,
    memoryInstances,
    knowledgeInstances,
    memoryInstance,
    knowledgeInstance,
  };
}

const servicePermissions = ['memory:write', 'org:read', 'observability:write'] as const;
export type ServicePermission = (typeof servicePermissions)[number];

interface OrganizationScope {
  apiUrl?: string;
  organizationId: string;
}

function sessionApi(token: string, scope: OrganizationScope) {
  if (!token.trim() || !scope.organizationId.trim()) throw new Error('Login token and organization are required');
  return new PlatformApi({
    accessToken: token,
    apiUrl: scope.apiUrl ?? platformApiUrl(),
    organizationId: scope.organizationId,
  });
}

/** Use a current login token, not the service key being revoked. */
export async function revokeServiceCredential(token: string, scope: OrganizationScope & { keyId: string }) {
  if (!scope.keyId.trim() || scope.keyId === '.' || scope.keyId === '..') throw new Error('Invalid key ID');
  await sessionApi(token, scope).request('DELETE', `/v1/auth/tokens/${encodeURIComponent(scope.keyId)}`);
}

/**
 * Mint only after user consent. Store the secret in the host's credential store and reuse it across sessions.
 * Knowledge currently treats organization keys as org-wide even with a project allowlist.
 */
export async function createServiceCredential(
  token: string,
  options: OrganizationScope & {
    projectId: string;
    name: string;
    permissions: readonly ServicePermission[];
  },
) {
  const { projectId, name, organizationId } = options;
  const permissions = [...new Set(options.permissions)];
  if (
    !projectId.trim() ||
    projectId.trim() === '*' ||
    !permissions.length ||
    permissions.some(p => !servicePermissions.includes(p)) ||
    !name.trim()
  ) {
    throw new Error('A specific project, key name and service permissions are required');
  }
  const { MastraProject } = await import('../mastra-platform');
  const api = sessionApi(token, options);
  const result = await api.request<{
    token: { id: string; projects: string[] | '*'; permissions: string[] };
    secret: string;
  }>('POST', '/v1/auth/tokens', { name, projects: [projectId], permissions });
  const { id: keyId, projects, permissions: granted } = result.token;
  if (
    !result.secret ||
    !Array.isArray(projects) ||
    projects.length !== 1 ||
    projects[0] !== projectId ||
    !Array.isArray(granted) ||
    granted.length !== permissions.length ||
    !permissions.every(p => granted.includes(p))
  ) {
    try {
      await revokeServiceCredential(token, { apiUrl: options.apiUrl, organizationId, keyId });
    } catch (cause) {
      throw new Error(`Service scope mismatch; failed to revoke key ${keyId}. Retry revocation.`, { cause });
    }
    throw new Error('Platform did not issue the requested service scope; key revoked');
  }
  const project = new MastraProject({ projectId, organizationId, apiUrl: options.apiUrl, accessToken: result.secret });
  return { keyId, project, secret: result.secret, organizationId, projectId, permissions };
}
