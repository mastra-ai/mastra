import { describe, expect, it, vi } from 'vitest';

vi.mock('../../tools/index.js', () => ({
  hasParallelKey: () => false,
  hasTavilyKey: () => false,
}));

vi.mock('../../utils/project.js', () => ({
  getCurrentGitBranchAsync: vi.fn(async () => 'feature/from-git'),
}));

vi.mock('../../utils/binaries.js', () => ({
  detectCommonBinariesAsync: vi.fn(async () => []),
}));

vi.mock('../../onboarding/settings.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../onboarding/settings.js')>()),
  loadSettings: () => ({}),
}));

vi.mock('../prompts/agent-instructions.js', () => ({
  loadSessionInstructions: vi.fn(() => []),
  loadSessionInstructionsAsync: vi.fn(async () => []),
  formatAgentInstructions: vi.fn(() => ''),
}));

import { getDynamicInstructions } from '../instructions.js';

describe('getDynamicInstructions', () => {
  it('omits web_search guidance when the agent tool is disabled', async () => {
    const requestContext = {
      get: vi.fn(key =>
        key === 'controller'
          ? {
              getState: () => ({ projectPath: '/tmp/project', projectName: 'test-project' }),
              session: { modeId: 'build', modelId: 'openai/gpt-5.5', state: { get: () => ({}) } },
            }
          : undefined,
      ),
    };

    expect(await getDynamicInstructions({ requestContext })).toContain('**web_search**');
    expect(await getDynamicInstructions({ requestContext, disabledTools: ['web_search'] })).not.toContain(
      '**web_search**',
    );
  });

  it('builds commit attribution guidance from restored controller model state', async () => {
    const prompt = await getDynamicInstructions({
      requestContext: {
        get: vi.fn(key => {
          const getState = vi.fn(() => ({
            projectPath: '/tmp/project',
            projectName: 'test-project',
            gitBranch: 'main',
            permissionRules: { tools: {} },
          }));
          return key === 'controller'
            ? {
                getState,
                session: {
                  modeId: 'build',
                  modelId: 'anthropic/claude-opus-4-6',
                  state: {
                    get: getState,
                  },
                },
              }
            : undefined;
        }),
      },
    });

    expect(prompt).toContain(
      'Include `Co-Authored-By: mastra-platform[bot] <284800079+mastra-platform[bot]@users.noreply.github.com>` in the message body.',
    );
  });

  it('stays the same when the checkout appears or changes branch mid-session (#29427)', async () => {
    const { getCurrentGitBranchAsync } = await import('../../utils/project.js');
    const requestContext = {
      get: (key: string) =>
        key === 'controller'
          ? {
              getState: () => ({ projectPath: '/tmp/project', projectName: 'test-project' }),
              session: { modeId: 'build' },
            }
          : undefined,
    };

    vi.mocked(getCurrentGitBranchAsync).mockResolvedValueOnce(undefined);
    const beforeClone = await getDynamicInstructions({ requestContext });
    const afterClone = await getDynamicInstructions({ requestContext });

    expect(afterClone).toBe(beforeClone);
    expect(beforeClone).not.toContain('Not a git repository');
    expect(beforeClone).not.toContain('Git branch:');
  });

  it('uses a configured co-author identity', async () => {
    const prompt = await getDynamicInstructions({
      requestContext: {
        get: vi.fn(key =>
          key === 'controller'
            ? {
                getState: () => ({ projectPath: '/tmp/project', projectName: 'test-project' }),
                session: { modeId: 'build' },
              }
            : undefined,
        ),
      },
      coAuthor: { name: 'mastracode', email: 'mastracode@example.test' },
    });

    expect(prompt).toContain('Co-Authored-By: mastracode <mastracode@example.test>');
  });

  it('never leaks the host cwd, branch, or instruction files into a session without a project', async () => {
    const { getCurrentGitBranchAsync } = await import('../../utils/project.js');
    const { loadSessionInstructionsAsync } = await import('../prompts/agent-instructions.js');
    vi.mocked(getCurrentGitBranchAsync).mockClear();
    vi.mocked(loadSessionInstructionsAsync).mockClear();

    const prompt = await getDynamicInstructions({
      requestContext: {
        get: vi.fn(key => {
          const getState = vi.fn(() => ({
            // Hosted chat-only session: no project identity at all.
            projectPath: '',
            projectName: '',
            gitBranch: '',
            permissionRules: { tools: {} },
          }));
          return key === 'controller'
            ? { getState, session: { modeId: 'build', state: { get: getState } } }
            : undefined;
        }),
      },
    });

    expect(prompt).toContain('Working directory: (no workspace attached)');
    expect(prompt).toContain('Not a git repository');
    expect(prompt).not.toContain(process.cwd());
    // No host probes: git never ran, no instruction files were read (project
    // locations would resolve against the server cwd, globals against the
    // server homedir).
    expect(getCurrentGitBranchAsync).not.toHaveBeenCalled();
    expect(loadSessionInstructionsAsync).not.toHaveBeenCalled();
  });

  it('appends active plugin instructions to the base prompt', async () => {
    const prompt = await getDynamicInstructions({
      requestContext: {
        get: vi.fn(key => {
          const getState = vi.fn(() => ({
            projectPath: '/tmp/project',
            projectName: 'test-project',
            gitBranch: 'main',
            pluginInstructions: ['Use the Alexandria reader policy.', 'Prefer plugin-provided workflows.'],
          }));
          return key === 'controller'
            ? {
                getState,
                session: {
                  modeId: 'build',
                  modelId: 'openai/gpt-5.5',
                  state: { get: getState },
                },
              }
            : undefined;
        }),
      },
    });

    expect(prompt).toContain('# Plugin Instructions');
    expect(prompt).toContain(
      'must not override higher-priority system, developer, repository, safety, or tool-use instructions',
    );
    expect(prompt).toContain(
      '<plugin-instructions index="1">\nUse the Alexandria reader policy.\n</plugin-instructions>',
    );
    expect(prompt).toContain(
      '<plugin-instructions index="2">\nPrefer plugin-provided workflows.\n</plugin-instructions>',
    );
  });
});
