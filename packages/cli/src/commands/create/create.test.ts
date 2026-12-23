import { spawn } from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const CANCEL = Symbol('cancel');
const fsMocks = vi.hoisted(() => ({
  existsSync: vi.fn(() => false),
}));

vi.mock('node:fs', () => ({
  default: { existsSync: fsMocks.existsSync },
}));

vi.mock('@clack/prompts', () => ({
  text: vi.fn(),
  password: vi.fn(),
  select: vi.fn(),
  isCancel: vi.fn((value: unknown) => value === CANCEL),
  cancel: vi.fn(),
  outro: vi.fn(),
  note: vi.fn(),
  log: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
  },
  spinner: vi.fn(() => ({
    start: vi.fn(),
    stop: vi.fn(),
  })),
}));

vi.mock('picocolors', () => ({
  default: {
    green: (value: string) => value,
    cyan: (value: string) => value,
    yellow: (value: string) => value,
  },
}));

vi.mock('../../analytics/index', () => ({
  getAnalytics: vi.fn(() => null),
}));

vi.mock('../auth/credentials.js', () => ({
  getToken: vi.fn(),
  LoginCancelledError: class LoginCancelledError extends Error {},
}));

vi.mock('../auth/orgs.js', () => ({
  OrgSelectionCancelledError: class OrgSelectionCancelledError extends Error {},
  resolveCurrentOrg: vi.fn(),
}));

vi.mock('../init/observability-provision', () => ({
  provisionObservabilityProject: vi.fn(),
}));

vi.mock('../init/utils.js', () => ({
  writeObservabilityEnv: vi.fn(),
}));

vi.mock('../init/skills-install', () => ({
  installMastraSkills: vi.fn(),
}));

vi.mock('../utils.js', () => ({
  getPackageManager: vi.fn(() => 'npm'),
  isGitInitialized: vi.fn(),
  gitInit: vi.fn(),
}));

vi.mock('./coding-agents', () => ({
  detectCodingAgentSkills: vi.fn(),
}));

vi.mock('./provider-adapter', () => ({
  adaptDefaultTemplate: vi.fn(),
  writeManagedApiKey: vi.fn(),
}));

vi.mock('../gateway/api.js', () => ({
  GATEWAY_API_KEY_ENV: 'MASTRA_GATEWAY_API_KEY',
  createGatewayApiKey: vi.fn(),
  creditsPageUrl: (orgId: string) => `https://projects.test/add-credits/${orgId}`,
  getGatewayCredits: vi.fn(),
  revokeGatewayApiKey: vi.fn(),
}));

vi.mock('../gateway/credits.js', () => ({
  formatCredits: (amount: number) => `$${amount.toFixed(2)}`,
  offerGatewayCredits: vi.fn(),
}));

vi.mock('./utils', () => ({
  createOwnedStagingDirectory: vi.fn(),
  cleanupOwnedStagingDirectory: vi.fn(),
  publishStagedProject: vi.fn(),
  writeAgentsMd: vi.fn(),
  writeEmptyScaffold: vi.fn(),
  writePreviewRegistryConfig: vi.fn(),
}));

vi.mock('../../utils/template-utils', () => ({
  loadTemplates: vi.fn(),
  selectTemplate: vi.fn(),
  findTemplateByName: vi.fn(),
}));

vi.mock('../../utils/clone-template', () => ({
  cloneTemplate: vi.fn(),
  installDependencies: vi.fn(),
}));

const mockTemplate = {
  githubUrl: 'https://github.com/mastra-ai/template-agent-harness',
  title: 'Agent Harness',
  slug: 'template-agent-harness',
  agents: ['agent'],
  mcp: [],
  tools: [],
  networks: [],
  workflows: [],
};

function mockValidGitHubProject() {
  vi.mocked(global.fetch).mockImplementation(async input => {
    const url = String(input);
    if (url.endsWith('/package.json')) {
      return {
        ok: true,
        text: async () => JSON.stringify({ dependencies: { '@mastra/core': 'latest' } }),
      } as Response;
    }
    if (url.endsWith('/src/mastra/index.ts')) {
      return { ok: true, text: async () => 'export const mastra = new Mastra({});' } as Response;
    }
    return { ok: false } as Response;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  fsMocks.existsSync.mockReturnValue(false);
  global.fetch = vi.fn();

  const prompts = await import('@clack/prompts');
  vi.mocked(prompts.text).mockResolvedValue('my-project');
  vi.mocked(prompts.select).mockResolvedValue('skip');
  vi.mocked(prompts.password).mockResolvedValue('secret');

  const credentials = await import('../auth/credentials.js');
  vi.mocked(credentials.getToken).mockResolvedValue('auth-token');
  const orgs = await import('../auth/orgs.js');
  vi.mocked(orgs.resolveCurrentOrg).mockResolvedValue({ orgId: 'org-id', orgName: 'Test Org' });
  const observability = await import('../init/observability-provision');
  vi.mocked(observability.provisionObservabilityProject).mockResolvedValue({
    token: 'platform-token',
    projectId: 'platform-project-id',
    projectSlug: 'my-project',
    projectName: 'my-project',
    orgName: 'Test Org',
  });
  const initUtils = await import('../init/utils.js');
  vi.mocked(initUtils.writeObservabilityEnv).mockResolvedValue();

  const templateUtils = await import('../../utils/template-utils');
  vi.mocked(templateUtils.loadTemplates).mockResolvedValue([mockTemplate]);
  vi.mocked(templateUtils.findTemplateByName).mockReturnValue(mockTemplate);
  vi.mocked(templateUtils.selectTemplate).mockResolvedValue(mockTemplate);

  const clone = await import('../../utils/clone-template');
  vi.mocked(clone.cloneTemplate).mockResolvedValue('/tmp/my-project');
  vi.mocked(clone.installDependencies).mockResolvedValue();

  const codingAgents = await import('./coding-agents');
  vi.mocked(codingAgents.detectCodingAgentSkills).mockResolvedValue([['', 'universal']]);
  const skills = await import('../init/skills-install');
  vi.mocked(skills.installMastraSkills).mockResolvedValue({ success: true, agents: ['universal'] });
  const commandUtils = await import('../utils.js');
  vi.mocked(commandUtils.isGitInitialized).mockResolvedValue(false);
  vi.mocked(commandUtils.gitInit).mockResolvedValue();

  const createUtils = await import('./utils');
  vi.mocked(createUtils.createOwnedStagingDirectory).mockResolvedValue({
    rootPath: '/tmp/.my-project.mastra-create-test',
    projectPath: '/tmp/.my-project.mastra-create-test/my-project',
  });
  vi.mocked(createUtils.cleanupOwnedStagingDirectory).mockResolvedValue();
  vi.mocked(createUtils.publishStagedProject).mockResolvedValue();
  vi.mocked(createUtils.writeEmptyScaffold).mockResolvedValue();

  const gatewayApi = await import('../gateway/api.js');
  vi.mocked(gatewayApi.createGatewayApiKey).mockResolvedValue({ apiKey: 'gateway-key', keyId: 'key-1' });
  vi.mocked(gatewayApi.getGatewayCredits).mockResolvedValue({
    remaining: 0,
    unlimited: false,
  });
  const gatewayCredits = await import('../gateway/credits.js');
  vi.mocked(gatewayCredits.offerGatewayCredits).mockResolvedValue(true);

  const adapter = await import('./provider-adapter');
  vi.mocked(adapter.writeManagedApiKey).mockResolvedValue(true);
  vi.mocked(adapter.adaptDefaultTemplate).mockResolvedValue({
    displayName: 'OpenAI',
    apiKeyEnv: 'OPENAI_API_KEY',
    apiKeyWritten: false,
    adaptationFailed: false,
  });
});

describe('create preflight and mode orchestration', () => {
  it('uses the default template and an explicit provider skips model prompts', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const { loadTemplates } = await import('../../utils/template-utils');
    const prompts = await import('@clack/prompts');
    const resolveVersionTag = vi.fn().mockResolvedValue('latest');

    await create({ projectName: 'my-project', llmProvider: 'openai', resolveVersionTag });

    expect(resolveVersionTag).toHaveBeenCalledOnce();
    expect(prompts.text).not.toHaveBeenCalled();
    expect(prompts.select).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
    expect(loadTemplates).not.toHaveBeenCalled();
    expect(cloneTemplate).toHaveBeenCalledWith({
      template: mockTemplate,
      projectName: 'my-project',
      targetDir: '/tmp/.my-project.mastra-create-test',
      branch: undefined,
      signal: expect.any(AbortSignal),
    });
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    expect(adaptDefaultTemplate).toHaveBeenCalledWith({
      projectPath: '/tmp/.my-project.mastra-create-test/my-project',
      projectName: 'my-project',
      packageManager: 'npm',
      provider: 'openai',
      apiKey: undefined,
      versionTag: 'latest',
    });
    const { writeAgentsMd } = await import('./utils');
    expect(writeAgentsMd).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test/my-project');
    expect(writeAgentsMd).toHaveBeenCalledAfter(vi.mocked(adaptDefaultTemplate));
  });

  it('prompts for name, provider, then optional API key in managed mode', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const resolveVersionTag = vi.fn().mockResolvedValue('latest');

    vi.mocked(prompts.text).mockResolvedValue('prompted-project');
    vi.mocked(prompts.select)
      .mockResolvedValueOnce('anthropic')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('no');

    await create({ resolveVersionTag });

    expect(prompts.text).toHaveBeenCalledOnce();
    expect(prompts.select).toHaveBeenCalledTimes(3);
    expect(prompts.text).toHaveBeenCalledBefore(vi.mocked(prompts.select));
    expect(resolveVersionTag).toHaveBeenCalledAfter(vi.mocked(prompts.select));
    expect(prompts.password).not.toHaveBeenCalled();
    expect(cloneTemplate).toHaveBeenCalledWith(expect.objectContaining({ projectName: 'prompted-project' }));
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    expect(adaptDefaultTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'anthropic', apiKey: undefined }),
    );
  });

  it('retains an explicit API key while prompting only for the missing provider', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { cloneTemplate } = await import('../../utils/clone-template');

    vi.mocked(prompts.select).mockResolvedValueOnce('google').mockResolvedValueOnce('no');

    await create({
      projectName: 'my-project',
      llmApiKey: 'provided-key',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.select).toHaveBeenCalledTimes(2);
    expect(prompts.password).not.toHaveBeenCalled();
    expect(cloneTemplate).toHaveBeenCalledOnce();
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    expect(adaptDefaultTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'google', apiKey: 'provided-key' }),
    );
  });

  it('arbitrary template mode never prompts for or applies a provider and skips tag resolution', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const resolveVersionTag = vi.fn();
    const trackEvent = vi.fn();

    await create({
      projectName: 'my-project',
      template: 'agent-harness',
      resolveVersionTag,
      analytics: { trackEvent } as never,
    });

    expect(prompts.select).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
    expect(resolveVersionTag).not.toHaveBeenCalled();
    expect(cloneTemplate).toHaveBeenCalledWith(expect.objectContaining({ template: mockTemplate }));
    expect(trackEvent).toHaveBeenCalledWith('cli_create_mode_selected', {
      mode: 'template',
      template_slug: mockTemplate.slug,
      skills: true,
      git: true,
    });
    expect(trackEvent).toHaveBeenCalledWith('cli_template_used', { template_slug: mockTemplate.slug });
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain(mockTemplate.title);
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain(mockTemplate.githubUrl);
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    expect(adaptDefaultTemplate).not.toHaveBeenCalled();
    const { writeAgentsMd } = await import('./utils');
    expect(writeAgentsMd).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test/my-project');
    expect(writeAgentsMd).toHaveBeenCalledAfter(vi.mocked(cloneTemplate));
  });

  it('bare template mode prompts for the project name before loading and selecting templates', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { loadTemplates, selectTemplate } = await import('../../utils/template-utils');

    await create({ template: true });

    expect(prompts.text).toHaveBeenCalledOnce();
    expect(prompts.text).toHaveBeenCalledBefore(vi.mocked(loadTemplates));
    expect(selectTemplate).toHaveBeenCalledWith([mockTemplate], { signal: expect.any(AbortSignal) });
    expect(prompts.select).not.toHaveBeenCalled();
  });

  it('empty mode prompts only for a missing name and resolves the release tag lazily', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { writeEmptyScaffold } = await import('./utils');
    const resolveVersionTag = vi.fn().mockResolvedValue('snapshot');

    await create({ empty: true, resolveVersionTag });

    expect(prompts.text).toHaveBeenCalledOnce();
    expect(prompts.select).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
    expect(resolveVersionTag).toHaveBeenCalledOnce();
    expect(resolveVersionTag).toHaveBeenCalledAfter(vi.mocked(prompts.text));
    expect(writeEmptyScaffold).toHaveBeenCalledWith({
      projectPath: '/tmp/.my-project.mastra-create-test/my-project',
      projectName: 'my-project',
      versionTag: 'snapshot',
      packageManager: 'npm',
    });
  });

  it('empty mode with an explicit project name skips every prompt', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');

    await create({
      projectName: 'my-project',
      empty: true,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.text).not.toHaveBeenCalled();
    expect(prompts.select).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
  });

  it('rejects conflicting options before prompts or side effects', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { loadTemplates } = await import('../../utils/template-utils');
    const { createOwnedStagingDirectory } = await import('./utils');
    const resolveVersionTag = vi.fn();

    await expect(
      create({ projectName: 'my-project', empty: true, template: 'agent-harness', resolveVersionTag }),
    ).rejects.toThrow(`The --empty and --template options can't be used together`);

    expect(prompts.text).not.toHaveBeenCalled();
    expect(prompts.select).not.toHaveBeenCalled();
    expect(loadTemplates).not.toHaveBeenCalled();
    expect(createOwnedStagingDirectory).not.toHaveBeenCalled();
    expect(resolveVersionTag).not.toHaveBeenCalled();
  });

  it('rejects an unsafe project name before release-tag lookup or staging', async () => {
    const { create } = await import('./create');
    const { createOwnedStagingDirectory } = await import('./utils');
    const resolveVersionTag = vi.fn();

    await expect(create({ projectName: '../project', empty: true, resolveVersionTag })).rejects.toThrow(
      'Project name must be',
    );
    expect(resolveVersionTag).not.toHaveBeenCalled();
    expect(createOwnedStagingDirectory).not.toHaveBeenCalled();
  });

  it('uses the trimmed project name for the target and scaffold', async () => {
    const { create } = await import('./create');
    const { publishStagedProject, writeEmptyScaffold } = await import('./utils');

    await create({
      projectName: '  valid-project  ',
      empty: true,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(writeEmptyScaffold).toHaveBeenCalledWith(expect.objectContaining({ projectName: 'valid-project' }));
    expect(publishStagedProject).toHaveBeenCalledWith(
      expect.objectContaining({ projectName: 'valid-project', targetPath: path.resolve('valid-project') }),
    );
  });

  it('rejects an existing target before prompts, network access, tag lookup, or staging', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const { loadTemplates } = await import('../../utils/template-utils');
    const { createOwnedStagingDirectory } = await import('./utils');
    const resolveVersionTag = vi.fn();
    fsMocks.existsSync.mockReturnValue(true);

    await expect(create({ projectName: 'existing', resolveVersionTag })).rejects.toThrow(
      'A file or directory named "existing" already exists',
    );

    expect(prompts.select).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(loadTemplates).not.toHaveBeenCalled();
    expect(cloneTemplate).not.toHaveBeenCalled();
    expect(resolveVersionTag).not.toHaveBeenCalled();
    expect(createOwnedStagingDirectory).not.toHaveBeenCalled();
  });

  it('uses the beta branch for a managed Mastra template only when the resolved channel is beta', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');

    await create({
      projectName: 'my-project',
      llmProvider: 'openai',
      resolveVersionTag: vi.fn().mockResolvedValue('beta'),
    });

    expect(cloneTemplate).toHaveBeenCalledWith(expect.objectContaining({ branch: 'beta' }));
  });
});

describe('managed Gateway', () => {
  async function mockGatewayAdapter() {
    const adapter = await import('./provider-adapter');
    vi.mocked(adapter.adaptDefaultTemplate).mockResolvedValue({
      displayName: 'Mastra Gateway',
      apiKeyEnv: 'MASTRA_GATEWAY_API_KEY',
      apiKeyWritten: false,
      adaptationFailed: false,
    });
    return adapter;
  }

  it('signs in instead of asking for a key, creates one, and writes it after publish', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const gatewayApi = await import('../gateway/api.js');
    const gatewayCredits = await import('../gateway/credits.js');
    const observability = await import('../init/observability-provision');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const { publishStagedProject } = await import('./utils');
    const adapter = await mockGatewayAdapter();
    const trackEvent = vi.fn();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(gatewayApi.getGatewayCredits).mockResolvedValueOnce({ remaining: 25, unlimited: false });
    vi.mocked(gatewayCredits.offerGatewayCredits).mockResolvedValueOnce(false);

    await create({
      projectName: 'my-project',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    expect(prompts.select).toHaveBeenCalledTimes(2);
    expect(prompts.password).not.toHaveBeenCalled();
    expect(credentials.getToken).toHaveBeenCalledOnce();
    expect(cloneTemplate).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
    expect(adapter.adaptDefaultTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'mastra', apiKey: undefined }),
    );
    expect(gatewayApi.createGatewayApiKey).toHaveBeenCalledWith(
      'auth-token',
      'org-id',
      'my-project',
      expect.any(AbortSignal),
    );
    expect(gatewayApi.getGatewayCredits).toHaveBeenCalledWith('auth-token', 'org-id', expect.any(AbortSignal));
    expect(gatewayCredits.offerGatewayCredits).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-id', credits: { remaining: 25, unlimited: false } }),
    );
    expect(adapter.writeManagedApiKey).toHaveBeenCalledWith({
      projectPath: path.resolve('my-project'),
      apiKeyEnv: 'MASTRA_GATEWAY_API_KEY',
      apiKey: 'gateway-key',
    });
    expect(publishStagedProject).toHaveBeenCalledBefore(vi.mocked(adapter.writeManagedApiKey));
    expect(observability.provisionObservabilityProject).not.toHaveBeenCalled();
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Your Gateway key was written to .env as MASTRA_GATEWAY_API_KEY.'),
    );
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('Balance: $25.00 in Test Org.'));
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('Model calls fail'));
    expect(trackEvent).toHaveBeenCalledWith('cli_gateway_outcome', {
      command: 'create',
      outcome: 'completed',
      opened_dashboard: false,
    });
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain('gateway-key');
  });

  it('links the dashboard at $0 without waiting for credits', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    await mockGatewayAdapter();
    const trackEvent = vi.fn();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');

    await create({
      projectName: 'my-project',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining(
        'Model calls fail until you add Gateway credits: https://projects.test/add-credits/org-id',
      ),
    );
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('Balance:'));
    expect(trackEvent).toHaveBeenCalledWith('cli_gateway_outcome', {
      command: 'create',
      outcome: 'completed',
      opened_dashboard: true,
    });
  });

  it('shares one sign-in between the Gateway key and observability', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const orgs = await import('../auth/orgs.js');
    const observability = await import('../init/observability-provision');
    const adapter = await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('yes');

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(credentials.getToken).toHaveBeenCalledOnce();
    expect(orgs.resolveCurrentOrg).toHaveBeenCalledOnce();
    expect(adapter.writeManagedApiKey).toHaveBeenCalledOnce();
    expect(observability.provisionObservabilityProject).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'auth-token', org: { orgId: 'org-id', orgName: 'Test Org' } }),
    );
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('Mastra platform enabled.'));
  });

  it('keeps the project and explains how to add a key when key creation fails', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayApi = await import('../gateway/api.js');
    const { publishStagedProject } = await import('./utils');
    const adapter = await mockGatewayAdapter();
    const trackEvent = vi.fn();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(gatewayApi.createGatewayApiKey).mockRejectedValueOnce(new Error('Gateway unavailable'));

    await create({
      projectName: 'my-project',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    expect(publishStagedProject).toHaveBeenCalledOnce();
    expect(adapter.writeManagedApiKey).not.toHaveBeenCalled();
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Could not create a Gateway key: Gateway unavailable'),
    );
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Get a key at https://gateway.mastra.ai and set MASTRA_GATEWAY_API_KEY in .env.'),
    );
    expect(trackEvent).toHaveBeenCalledWith('cli_gateway_outcome', { command: 'create', outcome: 'failed' });
  });

  it('says the balance is unlimited instead of warning about $0', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayApi = await import('../gateway/api.js');
    await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(gatewayApi.getGatewayCredits).mockResolvedValueOnce({ remaining: 0, unlimited: true });

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('Test Org has unlimited Gateway credits.'));
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('Model calls fail until you add credits'));
  });

  it('keeps the new key when the credits offer fails', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayCredits = await import('../gateway/credits.js');
    const adapter = await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(gatewayCredits.offerGatewayCredits).mockRejectedValueOnce(new Error('No TTY'));

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(adapter.writeManagedApiKey).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'gateway-key' }));
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining(
        'Model calls fail until you add Gateway credits: https://projects.test/add-credits/org-id',
      ),
    );
  });

  it('revokes the new key when the project is never written', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayApi = await import('../gateway/api.js');
    const { publishStagedProject } = await import('./utils');
    const adapter = await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(publishStagedProject).mockRejectedValueOnce(new Error('disk full'));

    await expect(
      create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') }),
    ).rejects.toThrow('disk full');

    expect(adapter.writeManagedApiKey).not.toHaveBeenCalled();
    expect(gatewayApi.revokeGatewayApiKey).toHaveBeenCalledWith('auth-token', 'org-id', 'key-1');
  });

  it("revokes the new key when it can't be written to .env", async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayApi = await import('../gateway/api.js');
    const adapter = await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(adapter.writeManagedApiKey).mockResolvedValueOnce(false);

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(gatewayApi.revokeGatewayApiKey).toHaveBeenCalledWith('auth-token', 'org-id', 'key-1');
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('Could not write the Gateway key to .env.'));
  });

  it('keeps the key it wrote to the project', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayApi = await import('../gateway/api.js');
    await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(gatewayApi.revokeGatewayApiKey).not.toHaveBeenCalled();
  });

  it("doesn't claim a balance it couldn't read", async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const gatewayApi = await import('../gateway/api.js');
    const gatewayCredits = await import('../gateway/credits.js');
    const adapter = await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(gatewayApi.getGatewayCredits).mockRejectedValueOnce(new Error('Billing unavailable'));

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(gatewayCredits.offerGatewayCredits).not.toHaveBeenCalled();
    expect(adapter.writeManagedApiKey).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'gateway-key' }));
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Check your balance in the Mastra dashboard: https://projects.test/add-credits/org-id'),
    );
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('Balance: $0.00'));
  });

  it('shows a spinner while the key is created', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const spinnerStart = vi.fn();
    const spinnerStop = vi.fn();
    await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(prompts.spinner).mockReturnValue({ start: spinnerStart, stop: spinnerStop } as never);

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(spinnerStart).toHaveBeenCalledWith('Setting up your Gateway key...');
    expect(spinnerStop).toHaveBeenCalledWith('Created a Gateway key in Test Org.');
  });

  it('explains how to add a key when sign-in is skipped', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const gatewayApi = await import('../gateway/api.js');
    const adapter = await mockGatewayAdapter();

    vi.mocked(prompts.select).mockResolvedValueOnce('mastra').mockResolvedValueOnce('no');
    vi.mocked(credentials.getToken).mockRejectedValueOnce(new credentials.LoginCancelledError());

    await create({ projectName: 'my-project', resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    expect(gatewayApi.createGatewayApiKey).not.toHaveBeenCalled();
    expect(adapter.writeManagedApiKey).not.toHaveBeenCalled();
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Get a key at https://gateway.mastra.ai and set MASTRA_GATEWAY_API_KEY in .env.'),
    );
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('Could not create a Gateway key'));
  });

  it('uses a Gateway key passed on the command line without signing in', async () => {
    const { create } = await import('./create');
    const credentials = await import('../auth/credentials.js');
    const adapter = await mockGatewayAdapter();

    await create({
      projectName: 'my-project',
      llmProvider: 'mastra',
      llmApiKey: 'msk_existing',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(credentials.getToken).not.toHaveBeenCalled();
    expect(adapter.adaptDefaultTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'mastra', apiKey: 'msk_existing' }),
    );
    expect(adapter.writeManagedApiKey).not.toHaveBeenCalled();
  });
});

describe('managed observability', () => {
  it('authenticates during materialization and provisions the prompted project after publish', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const orgs = await import('../auth/orgs.js');
    const observability = await import('../init/observability-provision');
    const initUtils = await import('../init/utils.js');
    const { cloneTemplate, installDependencies } = await import('../../utils/clone-template');
    const { publishStagedProject } = await import('./utils');
    const trackEvent = vi.fn();
    let finishOrgSelection: ((org: { orgId: string; orgName: string }) => void) | undefined;

    vi.mocked(prompts.text).mockResolvedValue('prompted-project');
    vi.mocked(prompts.select)
      .mockResolvedValueOnce('anthropic')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('yes');
    vi.mocked(orgs.resolveCurrentOrg).mockReturnValueOnce(
      new Promise(resolve => {
        finishOrgSelection = resolve;
      }),
    );
    vi.mocked(observability.provisionObservabilityProject).mockResolvedValueOnce({
      token: 'platform-token',
      projectId: 'platform-project-id',
      projectSlug: 'prompted-project',
      projectName: 'prompted-project',
      orgName: 'Test Org',
    });

    const createPromise = create({
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    await vi.waitFor(() => {
      expect(cloneTemplate).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
      expect(installDependencies).toHaveBeenCalledWith(
        expect.any(String),
        'npm',
        60_000,
        expect.any(AbortSignal),
        true,
      );
      expect(publishStagedProject).toHaveBeenCalledOnce();
    });
    expect(observability.provisionObservabilityProject).not.toHaveBeenCalled();
    finishOrgSelection?.({ orgId: 'org-id', orgName: 'Test Org' });
    await createPromise;

    expect(credentials.getToken).toHaveBeenCalledBefore(vi.mocked(cloneTemplate));
    expect(orgs.resolveCurrentOrg).toHaveBeenCalledBefore(vi.mocked(publishStagedProject));
    expect(orgs.resolveCurrentOrg).toHaveBeenCalledWith('auth-token', {
      forcePrompt: true,
      exitOnCancel: false,
      signal: expect.any(AbortSignal),
    });
    expect(observability.provisionObservabilityProject).toHaveBeenCalledWith({
      defaultProjectName: 'prompted-project',
      mode: 'create',
      token: 'auth-token',
      org: { orgId: 'org-id', orgName: 'Test Org' },
    });
    expect(initUtils.writeObservabilityEnv).toHaveBeenCalledWith({
      projectPath: path.resolve('prompted-project'),
      token: 'platform-token',
      projectId: 'platform-project-id',
      endpoint: undefined,
    });
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('Set OPENAI_API_KEY in .env before starting.'));
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('Copy .env.example to .env'));
    expect(trackEvent).toHaveBeenCalledWith('cli_observability_selected', {
      command: 'create',
      enabled: true,
      answer: 'yes',
      selection_method: 'interactive',
    });
    expect(trackEvent).toHaveBeenCalledWith('cli_observability_outcome', {
      command: 'create',
      outcome: 'completed',
    });
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain('auth-token');
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain('org-id');
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain('platform-project-id');
  });

  it('shows a spinner after platform setup while the background install finishes', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { installDependencies } = await import('../../utils/clone-template');
    const trackEvent = vi.fn();
    let finishInstall: (() => void) | undefined;

    vi.mocked(prompts.select)
      .mockResolvedValueOnce('openai')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('yes');
    vi.mocked(installDependencies).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishInstall = resolve;
        }),
    );
    const spinnerStart = vi.fn();
    const spinnerStop = vi.fn();
    vi.mocked(prompts.spinner).mockReturnValue({ start: spinnerStart, stop: spinnerStop } as never);

    const createPromise = create({
      projectName: 'my-project',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    // Auth resolves immediately (mocked); the install is still running, so the
    // terminal must show a spinner instead of going silent.
    await vi.waitFor(() => {
      expect(spinnerStart).toHaveBeenCalledWith('Cloning template and installing dependencies...');
    });
    expect(prompts.log.info).toHaveBeenCalledWith(
      'Preparing files in a temporary folder. Your project will appear at ./my-project when setup finishes.',
    );
    expect(prompts.log.info).toHaveBeenCalledBefore(spinnerStart);
    expect(spinnerStop).not.toHaveBeenCalled();
    finishInstall?.();
    await createPromise;

    expect(spinnerStop).toHaveBeenCalledWith('Default template cloned and dependencies installed.');
  });

  it('keeps the published project and writes placeholders when provisioning fails', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const observability = await import('../init/observability-provision');
    const initUtils = await import('../init/utils.js');
    const { publishStagedProject } = await import('./utils');
    const trackEvent = vi.fn();

    vi.mocked(prompts.select)
      .mockResolvedValueOnce('openai')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('yes');
    vi.mocked(observability.provisionObservabilityProject).mockRejectedValueOnce(new Error('platform unavailable'));

    await expect(
      create({
        projectName: 'my-project',
        resolveVersionTag: vi.fn().mockResolvedValue('latest'),
        analytics: { trackEvent } as never,
      }),
    ).resolves.toBeUndefined();

    expect(publishStagedProject).toHaveBeenCalledOnce();
    expect(initUtils.writeObservabilityEnv).toHaveBeenCalledWith({ projectPath: path.resolve('my-project') });
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('platform unavailable'));
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('projects.mastra.ai'));
    expect(trackEvent).toHaveBeenCalledWith('cli_observability_outcome', {
      command: 'create',
      outcome: 'failed',
    });
    expect(prompts.outro).toHaveBeenCalledOnce();
  });

  it('does not offer observability in a prompt-free managed flow', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const observability = await import('../init/observability-provision');
    const trackEvent = vi.fn();

    await create({
      projectName: 'my-project',
      llmProvider: 'anthropic',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    expect(prompts.select).not.toHaveBeenCalled();
    expect(credentials.getToken).not.toHaveBeenCalled();
    expect(observability.provisionObservabilityProject).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalledWith('cli_observability_outcome', expect.anything());
  });

  it.each([
    { mode: 'empty', options: { empty: true } },
    { mode: 'template', options: { template: 'agent-harness' } },
  ])('does not offer observability in $mode mode', async ({ options }) => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');

    await create({
      projectName: 'my-project',
      ...options,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.select).not.toHaveBeenCalled();
    expect(credentials.getToken).not.toHaveBeenCalled();
  });

  it('continues creation when the observability prompt is cancelled', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const observability = await import('../init/observability-provision');
    const skills = await import('../init/skills-install');
    const commandUtils = await import('../utils.js');
    const { publishStagedProject } = await import('./utils');
    const trackEvent = vi.fn();

    vi.mocked(prompts.select)
      .mockResolvedValueOnce('openai')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce(CANCEL as never);

    await expect(
      create({
        projectName: 'my-project',
        resolveVersionTag: vi.fn().mockResolvedValue('latest'),
        analytics: { trackEvent } as never,
      }),
    ).resolves.toBeUndefined();

    expect(prompts.log.info).toHaveBeenCalledWith('Skipping Mastra platform setup.');
    expect(credentials.getToken).not.toHaveBeenCalled();
    expect(observability.provisionObservabilityProject).not.toHaveBeenCalled();
    expect(publishStagedProject).toHaveBeenCalledOnce();
    expect(skills.installMastraSkills).toHaveBeenCalledOnce();
    expect(commandUtils.gitInit).toHaveBeenCalledOnce();
    expect(prompts.cancel).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith('cli_observability_selected', {
      command: 'create',
      enabled: false,
      answer: 'no',
      selection_method: 'interactive',
    });
  });

  it('continues creation when any key skips platform authentication', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const credentials = await import('../auth/credentials.js');
    const observability = await import('../init/observability-provision');
    const { publishStagedProject } = await import('./utils');
    const trackEvent = vi.fn();

    vi.mocked(prompts.select)
      .mockResolvedValueOnce('openai')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('yes');
    vi.mocked(credentials.getToken).mockRejectedValueOnce(new credentials.LoginCancelledError());

    await expect(
      create({
        projectName: 'my-project',
        resolveVersionTag: vi.fn().mockResolvedValue('latest'),
        analytics: { trackEvent } as never,
        loginSource: 'create-mastra',
      }),
    ).resolves.toBeUndefined();

    expect(credentials.getToken).toHaveBeenCalledWith(expect.any(AbortSignal), {
      skipOnInput: true,
      source: 'create-mastra',
    });
    expect(prompts.log.info).toHaveBeenCalledWith('Skipping Mastra platform setup.');
    expect(publishStagedProject).toHaveBeenCalledOnce();
    expect(observability.provisionObservabilityProject).not.toHaveBeenCalled();
    expect(prompts.cancel).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith('cli_observability_outcome', {
      command: 'create',
      outcome: 'skipped',
    });
    expect(prompts.outro).toHaveBeenCalledOnce();
  });

  it('cancels creation when Ctrl+C is pressed during Mastra platform setup', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const orgs = await import('../auth/orgs.js');
    const skills = await import('../init/skills-install');
    const commandUtils = await import('../utils.js');
    const { installDependencies } = await import('../../utils/clone-template');
    const { publishStagedProject } = await import('./utils');
    const trackEvent = vi.fn();
    let finishInstall: (() => void) | undefined;

    vi.mocked(prompts.select)
      .mockResolvedValueOnce('openai')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('yes');
    vi.mocked(orgs.resolveCurrentOrg).mockImplementationOnce(
      (_token, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('platform setup aborted')), { once: true });
        }),
    );
    vi.mocked(installDependencies).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishInstall = resolve;
        }),
    );

    const createPromise = create({
      projectName: 'my-project',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      analytics: { trackEvent } as never,
    });

    await vi.waitFor(() => {
      expect(orgs.resolveCurrentOrg).toHaveBeenCalledOnce();
      expect(installDependencies).toHaveBeenCalledOnce();
    });
    process.emit('SIGINT');
    finishInstall?.();

    await expect(createPromise).rejects.toMatchObject({ name: 'CreateCancelledError' });
    expect(prompts.cancel).toHaveBeenCalledWith('Operation cancelled');
    expect(publishStagedProject).not.toHaveBeenCalled();
    expect(skills.installMastraSkills).not.toHaveBeenCalled();
    expect(commandUtils.gitInit).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith('cli_observability_outcome', {
      command: 'create',
      outcome: 'cancelled',
    });
    expect(prompts.outro).not.toHaveBeenCalled();
  });
});

describe('create materialization lifecycle', () => {
  it('installs in staging with the configured timeout before publishing and cleans staging last', async () => {
    const { create } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');
    const {
      cleanupOwnedStagingDirectory,
      publishStagedProject,
      writeAgentsMd,
      writeEmptyScaffold,
      writePreviewRegistryConfig,
    } = await import('./utils');

    await create({
      projectName: 'my-project',
      empty: true,
      timeout: 12_345,
      resolveVersionTag: vi.fn().mockResolvedValue('snapshot'),
    });

    expect(writeEmptyScaffold).toHaveBeenCalledBefore(vi.mocked(installDependencies));
    expect(writePreviewRegistryConfig).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test/my-project');
    expect(writePreviewRegistryConfig).toHaveBeenCalledBefore(vi.mocked(installDependencies));
    expect(writeAgentsMd).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test/my-project');
    expect(writeAgentsMd).toHaveBeenCalledAfter(vi.mocked(writeEmptyScaffold));
    expect(writeAgentsMd).toHaveBeenCalledBefore(vi.mocked(publishStagedProject));
    expect(installDependencies).toHaveBeenCalledWith(
      '/tmp/.my-project.mastra-create-test/my-project',
      'npm',
      12_345,
      expect.any(AbortSignal),
    );
    expect(installDependencies).toHaveBeenCalledBefore(vi.mocked(publishStagedProject));
    expect(publishStagedProject).toHaveBeenCalledWith({
      projectPath: '/tmp/.my-project.mastra-create-test/my-project',
      targetPath: path.resolve('my-project'),
      projectName: 'my-project',
    });
    expect(publishStagedProject).toHaveBeenCalledBefore(vi.mocked(cleanupOwnedStagingDirectory));
  });

  it('says where the project will appear before installing in a non-interactive empty run', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { installDependencies } = await import('../../utils/clone-template');
    const { createOwnedStagingDirectory } = await import('./utils');

    await create({ projectName: 'demo', empty: true, resolveVersionTag: vi.fn().mockResolvedValue('latest') });

    const notice = 'Preparing files in a temporary folder. Your project will appear at ./demo when setup finishes.';
    expect(prompts.log.info).toHaveBeenCalledWith(notice);
    expect(prompts.log.info).toHaveBeenCalledAfter(vi.mocked(createOwnedStagingDirectory));
    expect(prompts.log.info).toHaveBeenCalledBefore(vi.mocked(installDependencies));
    expect(prompts.text).not.toHaveBeenCalled();
    expect(prompts.select).not.toHaveBeenCalled();
  });

  it('warns once and continues install and publication after partial managed adaptation', async () => {
    const { create } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    const { cleanupOwnedStagingDirectory, publishStagedProject } = await import('./utils');
    const prompts = await import('@clack/prompts');
    vi.mocked(adaptDefaultTemplate).mockResolvedValueOnce({
      displayName: 'OpenAI',
      apiKeyEnv: 'OPENAI_API_KEY',
      apiKeyWritten: false,
      adaptationFailed: true,
    });

    await create({
      projectName: 'my-project',
      llmProvider: 'openai',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.log.warn).toHaveBeenCalledTimes(1);
    expect(prompts.log.warn).toHaveBeenCalledWith(
      'Some provider setup could not be applied. Review the generated project before running it.',
    );
    expect(installDependencies).toHaveBeenCalledBefore(vi.mocked(publishStagedProject));
    expect(publishStagedProject).toHaveBeenCalled();
    expect(publishStagedProject).toHaveBeenCalledBefore(vi.mocked(cleanupOwnedStagingDirectory));
    expect(cleanupOwnedStagingDirectory).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test');
  });

  it('does not include secure temp filenames in the partial-adaptation warning', async () => {
    const { create } = await import('./create');
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    const { publishStagedProject } = await import('./utils');
    const prompts = await import('@clack/prompts');
    vi.mocked(adaptDefaultTemplate).mockResolvedValueOnce({
      displayName: 'Anthropic',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      apiKeyWritten: false,
      adaptationFailed: true,
    });

    await create({
      projectName: 'my-project',
      llmProvider: 'anthropic',
      llmApiKey: 'test-provider-key-do-not-use',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(publishStagedProject).toHaveBeenCalled();
    expect(prompts.log.warn).toHaveBeenCalledWith(
      'Some provider setup could not be applied. Review the generated project before running it.',
    );
    expect(prompts.log.warn).not.toHaveBeenCalledWith(expect.stringContaining('.env.mastra-create-test.tmp'));
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Set ANTHROPIC_API_KEY in .env before starting.'),
    );
  });

  it('keeps install failures fatal, cleans staging, and never publishes the target', async () => {
    const { create } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');
    const { cleanupOwnedStagingDirectory, publishStagedProject } = await import('./utils');
    vi.mocked(installDependencies).mockRejectedValueOnce(new Error('install failed'));

    await expect(
      create({ projectName: 'my-project', empty: true, resolveVersionTag: vi.fn().mockResolvedValue('latest') }),
    ).rejects.toThrow('install failed');

    expect(publishStagedProject).not.toHaveBeenCalled();
    expect(cleanupOwnedStagingDirectory).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test');
  });

  it('aborts dependency installation and cleans staging on SIGINT', async () => {
    const { create, CreateCancelledError } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');
    const { cleanupOwnedStagingDirectory, publishStagedProject } = await import('./utils');
    const prompts = await import('@clack/prompts');
    vi.mocked(installDependencies).mockImplementationOnce(async (_projectPath, _packageManager, _timeout, signal) => {
      process.emit('SIGINT');
      expect(signal?.aborted).toBe(true);
      signal?.throwIfAborted();
    });

    await expect(
      create({ projectName: 'my-project', empty: true, resolveVersionTag: vi.fn().mockResolvedValue('latest') }),
    ).rejects.toBeInstanceOf(CreateCancelledError);

    expect(publishStagedProject).not.toHaveBeenCalled();
    expect(cleanupOwnedStagingDirectory).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test');
    expect(prompts.cancel).toHaveBeenCalledWith('Operation cancelled');
  });

  it('aborts dependency installation and cleans staging on SIGTERM without reporting successful cancellation', async () => {
    const { create } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');
    const { cleanupOwnedStagingDirectory, publishStagedProject } = await import('./utils');
    const prompts = await import('@clack/prompts');
    vi.mocked(installDependencies).mockImplementationOnce(async (_projectPath, _packageManager, _timeout, signal) => {
      process.emit('SIGTERM');
      expect(signal?.aborted).toBe(true);
      signal?.throwIfAborted();
    });

    await expect(
      create({ projectName: 'my-project', empty: true, resolveVersionTag: vi.fn().mockResolvedValue('latest') }),
    ).rejects.toThrow('Operation terminated by SIGTERM');

    expect(publishStagedProject).not.toHaveBeenCalled();
    expect(cleanupOwnedStagingDirectory).toHaveBeenCalledWith('/tmp/.my-project.mastra-create-test');
    expect(prompts.cancel).not.toHaveBeenCalled();
  });

  it('restores the invocation cwd even when a materializer changes it', async () => {
    const { create } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');
    const invocationCwd = process.cwd();
    vi.mocked(installDependencies).mockImplementationOnce(async () => {
      process.chdir(os.tmpdir());
    });

    try {
      await create({ projectName: 'my-project', empty: true, resolveVersionTag: vi.fn().mockResolvedValue('latest') });
      expect(process.cwd()).toBe(invocationCwd);
    } finally {
      process.chdir(invocationCwd);
    }
  });

  it('skips dependency installation when install is false', async () => {
    const { create } = await import('./create');
    const { installDependencies } = await import('../../utils/clone-template');

    await create({
      projectName: 'my-project',
      empty: true,
      install: false,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(installDependencies).not.toHaveBeenCalled();
  });

  it('names the selected provider environment key in the completion note when the key is skipped', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    vi.mocked(adaptDefaultTemplate).mockResolvedValueOnce({
      displayName: 'Anthropic',
      primaryModel: 'anthropic/claude-sonnet-5-5',
      observationalModel: 'anthropic/claude-haiku-5-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      apiKeyWritten: false,
      adaptationFailed: false,
    });

    await create({
      projectName: 'my-project',
      llmProvider: 'anthropic',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('.env.example'));
    expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('ANTHROPIC_API_KEY'));
  });

  it('does not claim a supplied API key was written when secure persistence was skipped', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { adaptDefaultTemplate } = await import('./provider-adapter');
    vi.mocked(adaptDefaultTemplate).mockResolvedValueOnce({
      displayName: 'Anthropic',
      primaryModel: 'anthropic/claude-sonnet-5-5',
      observationalModel: 'anthropic/claude-haiku-5-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      apiKeyWritten: false,
      adaptationFailed: true,
    });

    await create({
      projectName: 'my-project',
      llmProvider: 'anthropic',
      llmApiKey: 'test-key-do-not-use',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.log.warn).toHaveBeenCalledTimes(1);
    expect(prompts.log.warn).not.toHaveBeenCalledWith(expect.stringContaining('test-key-do-not-use'));
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Set ANTHROPIC_API_KEY in .env before starting.'),
    );
    expect(prompts.note).not.toHaveBeenCalledWith(expect.stringContaining('was written'));
  });
});

describe('create skills and git automation', () => {
  it('installs detected skills in the published project before initializing git', async () => {
    const { create } = await import('./create');
    const { publishStagedProject } = await import('./utils');
    const prompts = await import('@clack/prompts');
    const codingAgents = await import('./coding-agents');
    const skills = await import('../init/skills-install');
    const commandUtils = await import('../utils.js');
    vi.mocked(codingAgents.detectCodingAgentSkills).mockResolvedValueOnce([
      ['claude', 'claude-code'],
      ['', 'universal'],
    ]);
    vi.mocked(skills.installMastraSkills).mockResolvedValueOnce({
      success: true,
      agents: ['claude-code', 'universal'],
    });

    await create({
      projectName: 'my-project',
      llmProvider: 'openai',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(commandUtils.isGitInitialized).toHaveBeenNthCalledWith(1, { cwd: process.cwd() });
    expect(commandUtils.isGitInitialized).toHaveBeenNthCalledWith(2, {
      cwd: path.resolve(process.cwd(), 'my-project'),
    });
    expect(skills.installMastraSkills).toHaveBeenCalledWith({
      directory: path.resolve(process.cwd(), 'my-project'),
      agents: ['claude-code', 'universal'],
    });
    expect(publishStagedProject).toHaveBeenCalledBefore(vi.mocked(skills.installMastraSkills));
    expect(skills.installMastraSkills).toHaveBeenCalledBefore(vi.mocked(commandUtils.gitInit));
    expect(prompts.log.success).toHaveBeenCalledWith('Installed skills for Claude Code, Universal. Initialized git.');
  });

  it.each([
    { mode: 'template', options: { template: 'agent-harness' } },
    { mode: 'empty', options: { empty: true } },
  ])('installs skills for $mode mode', async ({ options }) => {
    const { create } = await import('./create');
    const skills = await import('../init/skills-install');

    await create({
      projectName: 'my-project',
      ...options,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(skills.installMastraSkills).toHaveBeenCalledWith({
      directory: path.resolve(process.cwd(), 'my-project'),
      agents: ['universal'],
    });
  });

  it('honors --no-skills without preventing git initialization', async () => {
    const { create } = await import('./create');
    const codingAgents = await import('./coding-agents');
    const skills = await import('../init/skills-install');
    const commandUtils = await import('../utils.js');

    await create({
      projectName: 'my-project',
      empty: true,
      skills: false,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(codingAgents.detectCodingAgentSkills).not.toHaveBeenCalled();
    expect(skills.installMastraSkills).not.toHaveBeenCalled();
    expect(commandUtils.gitInit).toHaveBeenCalledOnce();
  });

  it('continues to git and completion when skills installation fails', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const skills = await import('../init/skills-install');
    const commandUtils = await import('../utils.js');
    vi.mocked(skills.installMastraSkills).mockResolvedValueOnce({
      success: false,
      error: 'skills unavailable',
      agents: ['universal'],
    });
    // A partial install can leave files behind; a failed install still shouldn't be advertised.
    fsMocks.existsSync.mockImplementation((file: unknown) => String(file).endsWith('SKILL.md'));

    await create({
      projectName: 'my-project',
      empty: true,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(commandUtils.gitInit).toHaveBeenCalledOnce();
    expect(prompts.log.warn).toHaveBeenCalledWith('Could not install skills for Universal. Initialized git.');
    expect(prompts.outro).toHaveBeenCalledOnce();
    expect(vi.mocked(prompts.outro).mock.calls[0]![0]).not.toContain('Coding agents:');
  });

  it.each([
    { installed: '.agents/skills/mastra/SKILL.md', agents: [['', 'universal']] },
    { installed: '.claude/skills/mastra/SKILL.md', agents: [['claude', 'claude-code']] },
  ] as const)('points coding agents to $installed in the outro', async ({ installed, agents }) => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const codingAgents = await import('./coding-agents');
    const projectPath = path.resolve(process.cwd(), 'my-project');
    vi.mocked(codingAgents.detectCodingAgentSkills).mockResolvedValueOnce(agents.map(agent => [...agent]));
    fsMocks.existsSync.mockImplementation((file: unknown) => file === path.join(projectPath, installed));

    await create({
      projectName: 'my-project',
      empty: true,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.outro).toHaveBeenCalledOnce();
    expect(vi.mocked(prompts.outro).mock.calls[0]![0]).toContain(
      `Coding agents: read my-project/${installed} before writing Mastra code.`,
    );
  });

  it('does not mention skills in the outro with --no-skills', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    fsMocks.existsSync.mockImplementation((file: unknown) => String(file).endsWith('SKILL.md'));

    await create({
      projectName: 'my-project',
      empty: true,
      skills: false,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(prompts.outro).toHaveBeenCalledOnce();
    expect(vi.mocked(prompts.outro).mock.calls[0]![0]).not.toContain('Coding agents:');
  });

  it('honors --no-git after capturing the invocation worktree state', async () => {
    const { create } = await import('./create');
    const commandUtils = await import('../utils.js');

    await create({
      projectName: 'my-project',
      empty: true,
      git: false,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(commandUtils.isGitInitialized).toHaveBeenCalledOnce();
    expect(commandUtils.gitInit).not.toHaveBeenCalled();
  });

  it('skips nested git initialization when invoked inside an existing worktree', async () => {
    const { create } = await import('./create');
    const commandUtils = await import('../utils.js');
    vi.mocked(commandUtils.isGitInitialized).mockResolvedValueOnce(true);

    await create({
      projectName: 'my-project',
      empty: true,
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(commandUtils.isGitInitialized).toHaveBeenCalledOnce();
    expect(commandUtils.gitInit).not.toHaveBeenCalled();
  });

  it('skips git initialization when the published target already has git metadata', async () => {
    const { create } = await import('./create');
    const commandUtils = await import('../utils.js');
    vi.mocked(commandUtils.isGitInitialized).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await create({
      projectName: 'my-project',
      template: 'agent-harness',
      resolveVersionTag: vi.fn().mockResolvedValue('latest'),
    });

    expect(commandUtils.isGitInitialized).toHaveBeenCalledTimes(2);
    expect(commandUtils.gitInit).not.toHaveBeenCalled();
  });

  it('keeps a published project and reaches completion when git initialization fails', async () => {
    const { create } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { publishStagedProject } = await import('./utils');
    const commandUtils = await import('../utils.js');
    vi.mocked(commandUtils.gitInit).mockRejectedValueOnce(new Error('git unavailable'));

    await expect(
      create({
        projectName: 'my-project',
        llmProvider: 'openai',
        resolveVersionTag: vi.fn().mockResolvedValue('latest'),
      }),
    ).resolves.toBeUndefined();

    expect(publishStagedProject).toHaveBeenCalledOnce();
    expect(prompts.log.warn).toHaveBeenCalledWith('Installed skills for Universal. Could not initialize git.');
    expect(prompts.outro).toHaveBeenCalledOnce();
  });
});

describe('create cancellation', () => {
  it.each([
    {
      name: 'project name',
      setup: async () => {
        const prompts = await import('@clack/prompts');
        vi.mocked(prompts.text).mockResolvedValue(CANCEL as never);
        return {};
      },
    },
    {
      name: 'provider',
      setup: async () => {
        const prompts = await import('@clack/prompts');
        vi.mocked(prompts.select).mockResolvedValueOnce(CANCEL as never);
        return { projectName: 'my-project' };
      },
    },
    {
      name: 'API key choice',
      setup: async () => {
        const prompts = await import('@clack/prompts');
        vi.mocked(prompts.select)
          .mockResolvedValueOnce('openai')
          .mockResolvedValueOnce(CANCEL as never);
        return { projectName: 'my-project' };
      },
    },
    {
      name: 'API key value',
      setup: async () => {
        const prompts = await import('@clack/prompts');
        vi.mocked(prompts.select).mockResolvedValueOnce('openai').mockResolvedValueOnce('enter');
        vi.mocked(prompts.password).mockResolvedValue(CANCEL as never);
        return { projectName: 'my-project' };
      },
    },
    {
      name: 'template selection',
      setup: async () => {
        const { selectTemplate } = await import('../../utils/template-utils');
        vi.mocked(selectTemplate).mockResolvedValue(null);
        return { projectName: 'my-project', template: true as const };
      },
    },
  ])('cancels the complete create flow from the $name prompt', async ({ setup }) => {
    const { create, CreateCancelledError } = await import('./create');
    const prompts = await import('@clack/prompts');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const { createOwnedStagingDirectory } = await import('./utils');
    const options = await setup();

    await expect(create(options)).rejects.toBeInstanceOf(CreateCancelledError);

    expect(prompts.cancel).toHaveBeenCalledWith('Operation cancelled');
    expect(cloneTemplate).not.toHaveBeenCalled();
    expect(createOwnedStagingDirectory).not.toHaveBeenCalled();
  });

  it.each([
    { signal: 'SIGINT' as const, expectedCode: 0, expectedSignal: null, cancellationMessage: true },
    { signal: 'SIGTERM' as const, expectedCode: null, expectedSignal: 'SIGTERM', cancellationMessage: false },
  ])(
    'handles $signal correctly at the full CLI prompt boundary',
    async ({ signal, expectedCode, expectedSignal, cancellationMessage }) => {
      const actualFs = await vi.importActual<typeof FsPromises>('node:fs/promises');
      const cwd = await actualFs.mkdtemp(path.join(os.tmpdir(), 'mastra-create-cancel-'));
      const cliEntry = fileURLToPath(new URL('../../index.ts', import.meta.url));
      const tsxLoader = import.meta.resolve('tsx');

      try {
        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>(
          (resolve, reject) => {
            const child = spawn(process.execPath, ['--import', tsxLoader, cliEntry, 'create'], {
              cwd,
              env: {
                ...process.env,
                FORCE_COLOR: '0',
                MASTRA_TELEMETRY_DISABLED: '1',
              },
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            let output = '';
            let interrupted = false;
            const timer = setTimeout(() => {
              child.kill('SIGKILL');
              reject(new Error(`Timed out waiting for create prompt. Output: ${output}`));
            }, 15_000);

            const onData = (chunk: Buffer) => {
              output += chunk.toString();
              if (!interrupted && output.includes('What do you want to name your project?')) {
                interrupted = true;
                child.kill(signal);
              }
            };
            child.stdout.on('data', onData);
            child.stderr.on('data', onData);
            child.on('error', error => {
              clearTimeout(timer);
              reject(error);
            });
            child.on('close', (code, closeSignal) => {
              clearTimeout(timer);
              resolve({ code, signal: closeSignal, output });
            });
          },
        );

        expect(result.code).toBe(expectedCode);
        expect(result.signal).toBe(expectedSignal);
        if (cancellationMessage) expect(result.output).toContain('Operation cancelled');
        else expect(result.output).not.toContain('Operation cancelled');
        expect(await actualFs.readdir(cwd)).toEqual([]);
      } finally {
        await actualFs.rm(cwd, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe('GitHub template validation', () => {
  it('validates a public GitHub Mastra project after target preflight', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const prompts = await import('@clack/prompts');

    mockValidGitHubProject();

    await create({
      projectName: 'github-project',
      template: 'https://github.com/example/mastra-template',
    });

    expect(prompts.spinner).toHaveBeenCalled();
    expect(cloneTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        template: expect.objectContaining({
          githubUrl: 'https://github.com/example/mastra-template',
          title: 'example/mastra-template',
        }),
      }),
    );
  });

  it('normalizes a scheme-less canonical GitHub repository URL', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    mockValidGitHubProject();

    await create({ projectName: 'github-project', template: 'github.com/example/mastra-template' });

    expect(cloneTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        template: expect.objectContaining({ githubUrl: 'https://github.com/example/mastra-template' }),
      }),
    );
  });

  it.each([
    {
      template: 'example/repo',
      fetched: ['example/repo/main/package.json', 'example/repo/main/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo' },
      title: 'example/repo',
      slug: 'repo',
    },
    {
      template: 'mastra-ai/mastra/templates/template-agent-harness',
      fetched: [
        'mastra-ai/mastra/main/templates/template-agent-harness/package.json',
        'mastra-ai/mastra/main/templates/template-agent-harness/src/mastra/index.ts',
      ],
      source: { owner: 'mastra-ai', repo: 'mastra', path: 'templates/template-agent-harness', ref: 'main' },
      title: 'mastra-ai/mastra/templates/template-agent-harness',
      slug: 'template-agent-harness',
    },
    {
      template: 'example/repo/a/b/c',
      fetched: ['example/repo/main/a/b/c/package.json', 'example/repo/main/a/b/c/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo', path: 'a/b/c', ref: 'main' },
      title: 'example/repo/a/b/c',
      slug: 'c',
    },
    {
      template: 'example/repo/templates/agent#v1',
      fetched: ['example/repo/v1/templates/agent/package.json', 'example/repo/v1/templates/agent/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo', path: 'templates/agent', ref: 'v1' },
      title: 'example/repo/templates/agent',
      slug: 'agent',
    },
    {
      template: 'example/repo/x#feature/foo',
      fetched: ['example/repo/feature/foo/x/package.json', 'example/repo/feature/foo/x/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo', path: 'x', ref: 'feature/foo' },
      title: 'example/repo/x',
      slug: 'x',
    },
    {
      template: 'github:example/repo/x',
      fetched: ['example/repo/main/x/package.json', 'example/repo/main/x/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo', path: 'x', ref: 'main' },
      title: 'example/repo/x',
      slug: 'x',
    },
    {
      template: 'example/repo/',
      fetched: ['example/repo/main/package.json', 'example/repo/main/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo' },
      title: 'example/repo',
      slug: 'repo',
    },
    {
      template: 'mastra-ai/mastra/templates/template-agent-harness/',
      fetched: [
        'mastra-ai/mastra/main/templates/template-agent-harness/package.json',
        'mastra-ai/mastra/main/templates/template-agent-harness/src/mastra/index.ts',
      ],
      source: { owner: 'mastra-ai', repo: 'mastra', path: 'templates/template-agent-harness', ref: 'main' },
      title: 'mastra-ai/mastra/templates/template-agent-harness',
      slug: 'template-agent-harness',
    },
    {
      template: 'example/repo/sub/#v1',
      fetched: ['example/repo/v1/sub/package.json', 'example/repo/v1/sub/src/mastra/index.ts'],
      source: { owner: 'example', repo: 'repo', path: 'sub', ref: 'v1' },
      title: 'example/repo/sub',
      slug: 'sub',
    },
  ])('installs the GitHub source $template after validating it at its path and ref', async testCase => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const { loadTemplates } = await import('../../utils/template-utils');
    mockValidGitHubProject();

    await create({ projectName: 'github-project', template: testCase.template });

    expect(vi.mocked(global.fetch).mock.calls.map(([input]) => String(input))).toEqual(
      testCase.fetched.map(file => `https://raw.githubusercontent.com/${file}`),
    );
    expect(loadTemplates).not.toHaveBeenCalled();
    expect(cloneTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        template: expect.objectContaining({
          githubUrl: `https://github.com/${testCase.source.owner}/${testCase.source.repo}`,
          source: testCase.source,
          title: testCase.title,
          slug: testCase.slug,
        }),
      }),
    );
  });

  it('falls back from main to master and clones the subfolder from the ref it validated', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    vi.mocked(global.fetch).mockImplementation(async input => {
      const url = String(input);
      if (url === 'https://raw.githubusercontent.com/example/repo/master/x/package.json') {
        return {
          ok: true,
          text: async () => JSON.stringify({ dependencies: { '@mastra/core': 'latest' } }),
        } as Response;
      }
      if (url === 'https://raw.githubusercontent.com/example/repo/master/x/src/mastra/index.ts') {
        return { ok: true, text: async () => 'export const mastra = new Mastra({});' } as Response;
      }
      return { ok: false } as Response;
    });

    await create({ projectName: 'github-project', template: 'example/repo/x' });

    expect(cloneTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        template: expect.objectContaining({ source: { owner: 'example', repo: 'repo', path: 'x', ref: 'master' } }),
      }),
    );
  });

  it('rejects a template that depends on monorepo-only packages before cloning', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const prompts = await import('@clack/prompts');
    const { createOwnedStagingDirectory } = await import('./utils');
    vi.mocked(global.fetch).mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith('/package.json')) {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              dependencies: { '@mastra/core': 'workspace:*', zod: 'catalog:' },
              devDependencies: { 'local-tool': 'file:../local-tool', linked: 'link:../linked' },
            }),
        } as Response;
      }
      return { ok: true, text: async () => 'export const mastra = new Mastra({});' } as Response;
    });

    await expect(
      create({ projectName: 'github-project', template: 'example/monorepo/examples/agent' }),
    ).rejects.toThrow('Invalid Mastra project');

    const logged = vi
      .mocked(prompts.log.error)
      .mock.calls.map(([message]) => String(message))
      .join('\n');
    expect(logged).toContain(
      'examples/agent/package.json uses monorepo-only dependency specifiers: @mastra/core@workspace:*, zod@catalog:, local-tool@file:../local-tool, linked@link:../linked',
    );
    expect(cloneTemplate).not.toHaveBeenCalled();
    expect(createOwnedStagingDirectory).not.toHaveBeenCalled();
  });

  it('rejects a template whose pnpm overrides link to monorepo packages before cloning', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const prompts = await import('@clack/prompts');
    vi.mocked(global.fetch).mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith('/package.json')) {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              dependencies: { '@mastra/core': 'latest' },
              pnpm: { overrides: { '@mastra/core': 'link:../../packages/core', zod: '4.6.7' } },
            }),
        } as Response;
      }
      return { ok: true, text: async () => 'export const mastra = new Mastra({});' } as Response;
    });

    await expect(
      create({ projectName: 'github-project', template: 'example/monorepo/examples/agent' }),
    ).rejects.toThrow('Invalid Mastra project');

    const logged = vi
      .mocked(prompts.log.error)
      .mock.calls.map(([message]) => String(message))
      .join('\n');
    expect(logged).toContain('monorepo-only dependency specifiers: @mastra/core@link:../../packages/core.');
    expect(cloneTemplate).not.toHaveBeenCalled();
  });

  it('names the path and refs it checked when a subfolder does not exist', async () => {
    const { create } = await import('./create');
    const { cloneTemplate } = await import('../../utils/clone-template');
    const prompts = await import('@clack/prompts');
    vi.mocked(global.fetch).mockResolvedValue({ ok: false } as Response);

    await expect(create({ projectName: 'github-project', template: 'example/repo/missing' })).rejects.toThrow(
      'Invalid Mastra project',
    );

    expect(prompts.log.error).toHaveBeenCalledWith(
      '  - Could not fetch missing/package.json from example/repo at main or master',
    );
    expect(cloneTemplate).not.toHaveBeenCalled();
  });

  it('keeps looking up names without a slash in the template catalog', async () => {
    const { create } = await import('./create');
    const { findTemplateByName, loadTemplates } = await import('../../utils/template-utils');

    await create({ projectName: 'catalog-project', template: 'agent-harness' });

    expect(loadTemplates).toHaveBeenCalled();
    expect(findTemplateByName).toHaveBeenCalledWith(expect.any(Array), 'agent-harness');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'https://github.com/mastra-ai/mastra/tree/main/templates/template-agent-harness',
      'Use mastra-ai/mastra/templates/template-agent-harness#main instead',
    ],
    ['https://github.com/example/repo/tree/main', 'Use example/repo#main instead'],
    ['https://github.com/example/repo?token=secret', 'Invalid GitHub repository URL'],
    ['https://user:secret@github.com/example/repo', 'Invalid GitHub repository URL'],
    ['https://gitlab.com/example/repo', 'Invalid GitHub repository URL'],
    ['https://github.com/example/repo/blob/main/x', 'Invalid GitHub repository URL'],
    ['gitlab:example/repo', 'only GitHub template sources are supported'],
    ['git@github.com:example/repo', 'owner "git@github.com:example" contains unsupported characters'],
    ['example/repo/../secret', 'path segment ".." is not allowed'],
    ['example/repo/./x', 'path segment "." is not allowed'],
    ['example//repo', 'repository is empty'],
    ['example/repo//', 'path segment is empty'],
    ['example/repo/sub//', 'path segment is empty'],
    ['example/repo//sub', 'path segment is empty'],
    ['example/repo//#main', 'path segment is empty'],
    ['example/repo#', 'the ref after "#" is empty'],
    ['-example/repo', 'owner "-example" must not start with "-"'],
    ['example/-repo', 'repository "-repo" must not start with "-"'],
    ['example/repo/-x', 'path segment "-x" must not start with "-"'],
    ['example/repo#-b', 'ref segment "-b" must not start with "-"'],
    ['example/repo#a..b', 'ref "a..b" is not allowed'],
    ['example/re po', 'repository "re po" contains unsupported characters'],
    ['example/repo;rm', 'repository "repo;rm" contains unsupported characters'],
  ])('rejects template source %s before network or staging work', async (template, message) => {
    const { create } = await import('./create');
    const { loadTemplates } = await import('../../utils/template-utils');
    const { createOwnedStagingDirectory } = await import('./utils');

    await expect(create({ projectName: 'github-project', template })).rejects.toThrow(message);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(loadTemplates).not.toHaveBeenCalled();
    expect(createOwnedStagingDirectory).not.toHaveBeenCalled();
  });

  it('rejects GitHub repositories without a valid Mastra project', async () => {
    const { create } = await import('./create');
    vi.mocked(global.fetch).mockResolvedValue({ ok: false } as Response);

    await expect(
      create({ projectName: 'github-project', template: 'https://github.com/example/invalid' }),
    ).rejects.toThrow('Invalid Mastra project');
  });
});
