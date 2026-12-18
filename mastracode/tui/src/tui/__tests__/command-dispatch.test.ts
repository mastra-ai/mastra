import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Container } from '@earendil-works/pi-tui';
import { getAppDataDir } from '@mastra/code-sdk/utils/project';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.resetModules());

const mocks = vi.hoisted(() => ({
  handleModelCommand: vi.fn().mockResolvedValue(undefined),
  handleConnectCommand: vi.fn().mockResolvedValue(undefined),
  handleLoginCommand: vi.fn().mockResolvedValue(undefined),
  handleModelsPackCommand: vi.fn().mockResolvedValue(undefined),
  handleCustomProvidersCommand: vi.fn().mockResolvedValue(undefined),
  handleGoalCommand: vi.fn().mockResolvedValue(undefined),
  handleWorkflowsCommand: vi.fn().mockResolvedValue(undefined),
  handleSkillCommand: vi.fn().mockResolvedValue(undefined),
  handleJudgeCommand: vi.fn().mockResolvedValue(undefined),
  handleGithubCommand: vi.fn().mockResolvedValue(undefined),
  handleReportIssueCommand: vi.fn().mockResolvedValue(undefined),
  handleMcpCommand: vi.fn().mockResolvedValue(undefined),
  handleOMCommand: vi.fn().mockResolvedValue(undefined),
  handleKnowledgeCommand: vi.fn().mockResolvedValue(undefined),
  handleMastraGatewayCommand: vi.fn().mockResolvedValue(undefined),
  handlePluginsCommand: vi.fn().mockResolvedValue(undefined),
  handleProfileCommand: vi.fn().mockResolvedValue(undefined),
  handleCloneCommand: vi.fn().mockResolvedValue(undefined),
  handleThreadsCommand: vi.fn().mockResolvedValue(undefined),
  handleNameCommand: vi.fn().mockResolvedValue(undefined),
  handleUpdateCommand: vi.fn().mockResolvedValue(undefined),
  processSlashCommand: vi.fn().mockResolvedValue('custom output'),
  startGoalWithDefaults: vi.fn().mockResolvedValue(undefined),
  showError: vi.fn(),
  trackCommand: vi.fn(),
  showInfo: vi.fn(),
}));

vi.mock('../commands/index.js', () => ({
  handleHelpCommand: vi.fn(),
  handleCostCommand: vi.fn(),
  handleYoloCommand: vi.fn(),
  handleThinkCommand: vi.fn(),
  handlePermissionsCommand: vi.fn(),
  handleNameCommand: mocks.handleNameCommand,
  handleExitCommand: vi.fn(),
  handleHooksCommand: vi.fn(),
  handleMcpCommand: mocks.handleMcpCommand,
  handleModeCommand: vi.fn(),
  handleSkillCommand: mocks.handleSkillCommand,
  handleSkillsCommand: vi.fn(),
  handleNewCommand: vi.fn(),
  handleCloneCommand: mocks.handleCloneCommand,
  handleResourceCommand: vi.fn(),
  handleDiffCommand: vi.fn(),
  handleThreadsCommand: mocks.handleThreadsCommand,
  handleThreadTagDirCommand: vi.fn(),
  handleSandboxCommand: vi.fn(),
  handleModelCommand: mocks.handleModelCommand,
  handleModelsPackCommand: mocks.handleModelsPackCommand,
  handleCustomProvidersCommand: mocks.handleCustomProvidersCommand,
  handleSubagentsCommand: vi.fn(),
  handleOMCommand: mocks.handleOMCommand,
  handleKnowledgeCommand: mocks.handleKnowledgeCommand,
  handleSettingsCommand: vi.fn(),
  handleConnectCommand: mocks.handleConnectCommand,
  handleLoginCommand: mocks.handleLoginCommand,
  handleReviewCommand: vi.fn(),
  handleReportIssueCommand: mocks.handleReportIssueCommand,
  handleSetupCommand: vi.fn(),
  handleBrowserCommand: vi.fn(),
  handleThemeCommand: vi.fn(),
  handleUpdateCommand: mocks.handleUpdateCommand,
  handleMastraGatewayCommand: mocks.handleMastraGatewayCommand,
  handleApiKeysCommand: vi.fn(),
  handlePluginsCommand: mocks.handlePluginsCommand,
  handleFeedbackCommand: vi.fn(),
  handleObservabilityCommand: vi.fn(),
  handleGithubCommand: mocks.handleGithubCommand,
  handleGoalCommand: mocks.handleGoalCommand,
  handleWorkflowsCommand: mocks.handleWorkflowsCommand,
  handleJudgeCommand: mocks.handleJudgeCommand,
  handleProfileCommand: mocks.handleProfileCommand,
}));

vi.mock('../display.js', () => ({
  showError: mocks.showError,
  showInfo: mocks.showInfo,
}));

vi.mock('@mastra/code-sdk/utils/slash-command-processor', () => ({
  processSlashCommand: mocks.processSlashCommand,
}));

vi.mock('../commands/goal.js', () => ({
  startGoalWithDefaults: mocks.startGoalWithDefaults,
}));

import { askWorkspaceTrust } from '../../workspace-trust.js';
import { dispatchSlashCommand, menuCommandName } from '../command-dispatch.js';
import { isChatBoundarySpacer } from '../components/chat-boundary-spacer.js';
import { SlashCommandComponent } from '../components/slash-command.js';
import { GOAL_JUDGE_INPUT_LOCK_MESSAGE } from '../goal-input-lock.js';
import { createMockState } from './agent-controller-mock.js';

describe('dispatchSlashCommand routing', () => {
  beforeEach(() => {
    mocks.handleModelCommand.mockClear();
    mocks.handleConnectCommand.mockClear();
    mocks.handleLoginCommand.mockClear();
    mocks.handleModelsPackCommand.mockClear();
    mocks.handleCustomProvidersCommand.mockClear();
    mocks.handleGoalCommand.mockClear();
    mocks.handleWorkflowsCommand.mockClear();
    mocks.handleSkillCommand.mockClear();
    mocks.handleJudgeCommand.mockClear();
    mocks.handleGithubCommand.mockClear();
    mocks.handleReportIssueCommand.mockClear();
    mocks.handleMcpCommand.mockClear();
    mocks.handleOMCommand.mockClear();
    mocks.handleKnowledgeCommand.mockClear();
    mocks.handleMastraGatewayCommand.mockClear();
    mocks.handlePluginsCommand.mockClear();
    mocks.handleProfileCommand.mockClear();
    mocks.handleCloneCommand.mockClear();
    mocks.handleThreadsCommand.mockClear();
    mocks.handleNameCommand.mockClear();
    mocks.processSlashCommand.mockClear();
    mocks.startGoalWithDefaults.mockClear();
    mocks.showError.mockClear();
    mocks.trackCommand.mockClear();
    mocks.showInfo.mockClear();
  });

  it('routes /connect to the authentication method selector and /login to account sign-in', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    expect(await dispatchSlashCommand('/connect', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/login', state, () => ctx)).toBe(true);
    expect(mocks.handleConnectCommand).toHaveBeenCalledOnce();
    expect(mocks.handleConnectCommand).toHaveBeenCalledWith(ctx);
    expect(mocks.handleLoginCommand).toHaveBeenCalledOnce();
    expect(mocks.handleLoginCommand).toHaveBeenCalledWith(ctx, 'login');
  });

  it('gates local-only commands in Factory mode', async () => {
    const state = {
      customSlashCommands: [],
      local: undefined,
      factory: { projectName: 'p', repositorySlug: 'o/r', branch: 'b', url: 'https://f' },
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    for (const command of ['/mcp', '/login', '/goal', '/om', '/models', '/diff', '/github', '/settings']) {
      expect(await dispatchSlashCommand(command, state, () => ctx)).toBe(true);
    }
    for (const command of ['diff', 'github', 'settings']) {
      expect(mocks.showInfo).toHaveBeenCalledWith(state, `/${command} is not available in Factory mode.`);
    }
    expect(mocks.handleMcpCommand).not.toHaveBeenCalled();
    expect(mocks.handleLoginCommand).not.toHaveBeenCalled();
    expect(mocks.handleGoalCommand).not.toHaveBeenCalled();
    expect(mocks.handleOMCommand).not.toHaveBeenCalled();
    expect(mocks.handleModelsPackCommand).not.toHaveBeenCalled();
    expect(mocks.showInfo).toHaveBeenCalledWith(state, '/mcp is not available in Factory mode.');

    expect(await dispatchSlashCommand('/model', state, () => ctx)).toBe(true);
    expect(mocks.handleModelCommand).toHaveBeenCalledOnce();
  });

  it('routes /model to the current-mode model selector', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    expect(await dispatchSlashCommand('/model', state, () => ctx)).toBe(true);
    expect(mocks.handleModelCommand).toHaveBeenCalledWith(ctx);
    expect(mocks.handleModelsPackCommand).not.toHaveBeenCalled();
  });

  it('routes /models and /packs to the model pack selector', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    expect(await dispatchSlashCommand('/models', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/packs', state, () => ctx)).toBe(true);
    expect(mocks.handleModelsPackCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleModelCommand).not.toHaveBeenCalled();
  });

  it('routes /clone to the thread clone handler and does not register /fork', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    expect(await dispatchSlashCommand('/clone', state, () => ctx)).toBe(true);
    expect(mocks.handleCloneCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleCloneCommand).toHaveBeenCalledWith(ctx);

    await dispatchSlashCommand('/fork', state, () => ctx);
    expect(mocks.handleCloneCommand).toHaveBeenCalledTimes(1);
    expect(mocks.showError).toHaveBeenCalledWith(state, 'Unknown command: fork');
  });

  it('routes /threads and its /resume alias to the thread selector', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    expect(await dispatchSlashCommand('/resume', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/threads', state, () => ctx)).toBe(true);
    expect(mocks.handleThreadsCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleThreadsCommand).toHaveBeenNthCalledWith(1, ctx);
    expect(mocks.handleThreadsCommand).toHaveBeenNthCalledWith(2, ctx);
  });

  it('routes /update and its /upgrade alias to the update handler', async () => {
    const state = { customSlashCommands: [] } as any;
    const ctx = {} as any;

    expect(await dispatchSlashCommand('/update', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/upgrade', state, () => ctx)).toBe(true);
    expect(mocks.handleUpdateCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleUpdateCommand).toHaveBeenNthCalledWith(2, ctx);
  });

  it('routes /name and its /rename alias to the thread name handler', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    expect(await dispatchSlashCommand('/rename Demo thread', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/name Legacy title', state, () => ctx)).toBe(true);
    expect(mocks.handleNameCommand).toHaveBeenNthCalledWith(1, ctx, ['Demo', 'thread']);
    expect(mocks.handleNameCommand).toHaveBeenNthCalledWith(2, ctx, ['Legacy', 'title']);
  });

  it('routes /profile subcommands to handleProfileCommand', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/profile capture', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleProfileCommand).toHaveBeenCalledWith(ctx, ['capture']);
  });

  it('routes /custom-providers to handleCustomProvidersCommand', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => 'thread-1') },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    const handled = await dispatchSlashCommand('/custom-providers', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleCustomProvidersCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleCustomProvidersCommand).toHaveBeenCalledWith(ctx);
    expect(mocks.trackCommand).toHaveBeenCalledWith('custom-providers', {
      action: 'attempted',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      mode: 'build',
    });
  });

  it('routes /memory and /om through the same Observational Memory handler', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    expect(await dispatchSlashCommand('/memory', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/om', state, () => ctx)).toBe(true);

    expect(mocks.handleOMCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleOMCommand).toHaveBeenNthCalledWith(1, ctx);
    expect(mocks.handleOMCommand).toHaveBeenNthCalledWith(2, ctx);
    expect(mocks.handleMastraGatewayCommand).not.toHaveBeenCalled();
  });

  it('routes /knowledge to the scoped knowledge browser', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    expect(await dispatchSlashCommand('/knowledge', state, () => ctx)).toBe(true);
    expect(mocks.handleKnowledgeCommand).toHaveBeenCalledWith(ctx);
  });

  it('routes /gateway and the legacy /memory-gateway alias separately from Observational Memory settings', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    expect(await dispatchSlashCommand('/gateway', state, () => ctx)).toBe(true);
    expect(await dispatchSlashCommand('/memory-gateway', state, () => ctx)).toBe(true);

    expect(mocks.handleMastraGatewayCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleMastraGatewayCommand).toHaveBeenNthCalledWith(1, ctx);
    expect(mocks.handleMastraGatewayCommand).toHaveBeenNthCalledWith(2, ctx);
    expect(mocks.handleOMCommand).not.toHaveBeenCalled();
  });

  it('treats /models:pack as unknown command', async () => {
    const state = { customSlashCommands: [], local: {} } as any;

    const handled = await dispatchSlashCommand('/models:pack', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.handleModelsPackCommand).not.toHaveBeenCalled();
    expect(mocks.showError).toHaveBeenCalledWith(state, 'Unknown command: models:pack');
  });

  it('routes /goal judge to handleGoalCommand', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/goal judge', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleGoalCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleGoalCommand).toHaveBeenCalledWith(ctx, ['judge']);
  });

  it('routes /github to handleGithubCommand', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/github mastra-ai/mastra#17447', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleGithubCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleGithubCommand).toHaveBeenCalledWith(ctx, ['mastra-ai/mastra#17447']);
  });

  it('routes /plugins to handlePluginsCommand', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/plugins', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handlePluginsCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handlePluginsCommand).toHaveBeenCalledWith(ctx, []);
  });

  it('routes /report-issue to handleReportIssueCommand', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/report-issue startup hangs', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleReportIssueCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleReportIssueCommand).toHaveBeenCalledWith(ctx, ['startup', 'hangs']);
  });

  it('keeps removed /fix-issue command absent from dispatch', async () => {
    const state = { customSlashCommands: [], local: {} } as any;

    const handled = await dispatchSlashCommand('/fix-issue 123', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.handleReportIssueCommand).not.toHaveBeenCalled();
    expect(mocks.showError).toHaveBeenCalledWith(state, 'Unknown command: fix-issue');
  });

  it('routes /mcp with the slash command context that owns the manager', async () => {
    const mcpManager = { hasServers: vi.fn(() => true) };
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = { mcpManager } as any;

    const handled = await dispatchSlashCommand('/mcp status', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleMcpCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleMcpCommand).toHaveBeenCalledWith(ctx, ['status']);
  });

  it('routes /skill/name to handleSkillCommand', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/skill/github-triage focus tests', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleSkillCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleSkillCommand).toHaveBeenCalledWith(ctx, 'github-triage', ['focus', 'tests']);
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it.each(['/workflows', '/workflow'])('preserves whitespace in %s run JSON input', async commandName => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;
    const command = `${commandName} run greeting {"name":"Ada  Lovelace"}`;

    const handled = await dispatchSlashCommand(command, state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleWorkflowsCommand).toHaveBeenCalledWith(
      ctx,
      ['run', 'greeting', '{"name":"Ada', 'Lovelace"}'],
      'run greeting {"name":"Ada  Lovelace"}',
    );
  });

  it('routes multiline /goal objectives as a single goal argument', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/goal build the feature\nthen verify it', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleGoalCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleGoalCommand).toHaveBeenCalledWith(ctx, ['build the feature\nthen verify it']);
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it('routes /goal objectives that start on the next line', async () => {
    const state = { customSlashCommands: [], local: {} } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/goal\nbuild the feature', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleGoalCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleGoalCommand).toHaveBeenCalledWith(ctx, ['build the feature']);
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it('blocks slash commands while the goal judge is evaluating', async () => {
    const state = { customSlashCommands: [], local: {}, activeGoalJudge: { modelId: 'openai/gpt-5.5' } } as any;

    const handled = await dispatchSlashCommand('/models', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.handleModelsPackCommand).not.toHaveBeenCalled();
    expect(mocks.showInfo).toHaveBeenCalledWith(state, GOAL_JUDGE_INPUT_LOCK_MESSAGE);
  });

  it('allows goal escape hatches while the goal judge is evaluating', async () => {
    const state = { customSlashCommands: [], local: {}, activeGoalJudge: { modelId: 'openai/gpt-5.5' } } as any;
    const ctx = {} as any;

    await expect(dispatchSlashCommand('/goal pause', state, () => ctx)).resolves.toBe(true);
    await expect(dispatchSlashCommand('/goal clear', state, () => ctx)).resolves.toBe(true);

    expect(mocks.handleGoalCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleGoalCommand).toHaveBeenNthCalledWith(1, ctx, ['pause']);
    expect(mocks.handleGoalCommand).toHaveBeenNthCalledWith(2, ctx, ['clear']);
    expect(mocks.showInfo).not.toHaveBeenCalled();
  });

  it('routes /goal/deploy through a goal-enabled custom command', async () => {
    const state = {
      customSlashCommands: [
        { name: 'deploy', description: 'Deploy to prod', template: 'deploy $ARGUMENTS', sourcePath: '', goal: true },
      ],
      goalSkillCommands: [],
      local: {},
    } as any;
    const ctx = {} as any;

    const handled = await dispatchSlashCommand('/goal/deploy staging now', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.processSlashCommand).toHaveBeenCalledWith(
      state.customSlashCommands[0],
      ['staging', 'now'],
      process.cwd(),
    );
    expect(mocks.startGoalWithDefaults).toHaveBeenCalledWith(ctx, 'custom output');
  });

  it('rejects custom commands that are not goal-enabled under /goal', async () => {
    const state = {
      customSlashCommands: [{ name: 'deploy', description: 'Deploy to prod', template: 'deploy now', sourcePath: '' }],
      goalSkillCommands: [],
      local: {},
    } as any;

    const handled = await dispatchSlashCommand('/goal/deploy', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.processSlashCommand).not.toHaveBeenCalled();
    expect(mocks.startGoalWithDefaults).not.toHaveBeenCalled();
    expect(mocks.showError).toHaveBeenCalledWith(state, 'Unknown goal command: deploy');
  });

  it('routes /goal/review through a goal-enabled skill', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      goalSkillCommands: [
        { name: 'review', path: '/skills/review', description: 'Review code', metadata: { goal: true } },
      ],
    } as any;
    const skill = {
      name: 'review',
      instructions: 'Review the code carefully.',
      metadata: { goal: true },
    };
    const ctx = { getResolvedWorkspace: () => ({ skills: { get: vi.fn().mockResolvedValue(skill) } }) } as any;

    const handled = await dispatchSlashCommand('/goal/review focus tests', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.startGoalWithDefaults).toHaveBeenCalledWith(
      ctx,
      '# Skill goal: review\n\nReview the code carefully.\n\nARGUMENTS: focus tests',
    );
  });

  it('eagerly resolves workspace for /goal skill aliases before the first message', async () => {
    const state = {
      customSlashCommands: [],
      local: {},
      goalSkillCommands: [
        { name: 'review', path: '/skills/review', description: 'Review code', metadata: { goal: true } },
      ],
    } as any;
    const skill = {
      name: 'review',
      instructions: 'Review the code carefully.',
      metadata: { goal: true },
    };
    const workspace = { skills: { get: vi.fn().mockResolvedValue(skill) } };
    state.local = {
      controller: {
        hasWorkspace: vi.fn(() => true),
        resolveWorkspace: vi.fn().mockResolvedValue(workspace),
      },
    };
    const ctx = { state, getResolvedWorkspace: vi.fn(() => undefined), controller: state.local.controller } as any;

    const handled = await dispatchSlashCommand('/goal/review focus tests', state, () => ctx);

    expect(handled).toBe(true);
    expect(ctx.controller.resolveWorkspace).toHaveBeenCalledTimes(1);
    expect(workspace.skills.get).toHaveBeenCalledWith('/skills/review');
    expect(mocks.startGoalWithDefaults).toHaveBeenCalledWith(
      ctx,
      '# Skill goal: review\n\nReview the code carefully.\n\nARGUMENTS: focus tests',
    );
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it('blocks custom slash commands while the goal judge is evaluating', async () => {
    const state = {
      customSlashCommands: [{ name: 'deploy', description: 'Deploy to prod', template: 'deploy now', sourcePath: '' }],
      activeGoalJudge: { modelId: 'openai/gpt-5.5' },
    } as any;

    const handled = await dispatchSlashCommand('//deploy', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.processSlashCommand).not.toHaveBeenCalled();
    expect(mocks.showInfo).toHaveBeenCalledWith(state, GOAL_JUDGE_INPUT_LOCK_MESSAGE);
  });

  it('routes //deploy to a matching custom slash command with immediate boundary spacing', async () => {
    const previousComponent = new Container();
    (previousComponent as any).getChatSpacingKind = () => 'user-message';
    const chatContainer = new Container();
    chatContainer.addChild(previousComponent);
    const state = createMockState({
      threadId: 'thread-1',
      extra: {
        customSlashCommands: [
          { name: 'deploy', description: 'Deploy to prod', template: 'deploy now', sourcePath: '' },
        ],
        pendingNewThread: false,
        allSlashCommandComponents: [],
        messageComponentsById: new Map(),
        chatContainer,
        ui: { requestRender: vi.fn() },
      },
    }) as any;

    const handled = await dispatchSlashCommand('//deploy', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.processSlashCommand).toHaveBeenCalledTimes(1);
    expect(mocks.processSlashCommand).toHaveBeenCalledWith(state.customSlashCommands[0], [], process.cwd());
    expect(state.session.thread.create).not.toHaveBeenCalled();
    expect(state.session.sendMessage).toHaveBeenCalledWith({
      content: '<slash-command name="deploy">\ncustom output\n</slash-command>',
    });
    expect(state.chatContainer.children).toHaveLength(3);
    expect(state.chatContainer.children[0]).toBe(previousComponent);
    expect(isChatBoundarySpacer(state.chatContainer.children[1]!)).toBe(true);
    expect(state.chatContainer.children[2]).toBeInstanceOf(SlashCommandComponent);
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it('renders a pending message when a custom slash command signals an active run', async () => {
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-custom-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createMockState({
      session: {
        stream: { isActive: vi.fn(() => true) },
        displayState: { get: vi.fn(() => ({ isRunning: true })) },
        sendSignal,
      },
      extra: {
        customSlashCommands: [
          { name: 'deploy', description: 'Deploy to prod', template: 'deploy now', sourcePath: '' },
        ],
        pendingNewThread: false,
        allSlashCommandComponents: [],
        messageComponentsById: new Map(),
        pendingSignalMessageComponentsById: new Map(),
        followUpComponents: [],
        chatContainer: new Container(),
        ui: { requestRender: vi.fn() },
      },
    }) as any;

    const handled = await dispatchSlashCommand('//deploy staging', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(sendSignal).toHaveBeenCalledWith({
      content: '<slash-command name="deploy">\ncustom output\n</slash-command>',
    });
    expect(state.session.sendMessage).not.toHaveBeenCalled();
    expect(state.pendingSignalMessageComponentsById.get('signal-custom-1')?.text).toBe('//deploy staging');
    expect(state.allSlashCommandComponents).toHaveLength(0);
    expect(state.chatContainer.children.length).toBe(1);
  });

  it('removes the pending message when custom slash command signal delivery fails', async () => {
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-custom-1', accepted: Promise.reject(new Error('rejected')) });
    const state = createMockState({
      session: {
        stream: { isActive: vi.fn(() => true) },
        displayState: { get: vi.fn(() => ({ isRunning: true })) },
        sendSignal,
      },
      extra: {
        customSlashCommands: [
          { name: 'deploy', description: 'Deploy to prod', template: 'deploy now', sourcePath: '' },
        ],
        pendingNewThread: false,
        allSlashCommandComponents: [],
        messageComponentsById: new Map(),
        pendingSignalMessageComponentsById: new Map(),
        followUpComponents: [],
        chatContainer: new Container(),
        ui: { requestRender: vi.fn() },
      },
    }) as any;

    const handled = await dispatchSlashCommand('//deploy staging', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(state.pendingSignalMessageComponentsById.has('signal-custom-1')).toBe(false);
    expect(state.chatContainer.children.length).toBe(0);
    expect(mocks.showError).toHaveBeenCalledWith(state, 'Error executing //deploy: rejected');
  });

  it('creates the pending new thread before sending a custom slash command', async () => {
    const state = createMockState({
      extra: {
        customSlashCommands: [
          { name: 'deploy', description: 'Deploy to prod', template: 'deploy now', sourcePath: '' },
        ],
        pendingNewThread: true,
        allSlashCommandComponents: [],
        messageComponentsById: new Map(),
        chatContainer: new Container(),
        ui: { requestRender: vi.fn() },
      },
    }) as any;

    const handled = await dispatchSlashCommand('//deploy', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(state.session.thread.create).toHaveBeenCalledTimes(1);
    expect(state.session.sendMessage).toHaveBeenCalledWith({
      content: '<slash-command name="deploy">\ncustom output\n</slash-command>',
    });
    expect(state.session.thread.create.mock.invocationCallOrder[0]).toBeLessThan(
      state.session.sendMessage.mock.invocationCallOrder[0],
    );
    expect(state.pendingNewThread).toBe(false);
  });

  it('keeps /new routed to the built-in command when a custom command has the same name', async () => {
    const state = {
      customSlashCommands: [{ name: 'new', description: 'Custom new', template: 'custom new', sourcePath: '' }],
      session: {
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        thread: { getId: vi.fn(() => null) },
        mode: { get: vi.fn(() => 'build') },
      },
    } as any;
    const ctx = { analytics: { trackCommand: mocks.trackCommand } } as any;

    const handled = await dispatchSlashCommand('/new', state, () => ctx);

    expect(handled).toBe(true);
    expect(mocks.handleModelsPackCommand).not.toHaveBeenCalled();
    expect(mocks.processSlashCommand).not.toHaveBeenCalled();
    expect(mocks.trackCommand).toHaveBeenCalledWith('new', {
      action: 'attempted',
      threadId: null,
      resourceId: 'resource-1',
      mode: 'build',
    });
  });

  it('routes //new to the matching custom command even when a built-in exists', async () => {
    const state = createMockState({
      threadId: 'thread-1',
      extra: {
        customSlashCommands: [{ name: 'new', description: 'Custom new', template: 'custom new', sourcePath: '' }],
        allSlashCommandComponents: [],
        messageComponentsById: new Map(),
        chatContainer: new Container(),
        ui: { requestRender: vi.fn() },
      },
    }) as any;

    const handled = await dispatchSlashCommand('//new', state, () => ({}) as any);

    expect(handled).toBe(true);
    expect(mocks.processSlashCommand).toHaveBeenCalledTimes(1);
    expect(mocks.processSlashCommand).toHaveBeenCalledWith(state.customSlashCommands[0], [], process.cwd());
  });
});

describe('menuCommandName', () => {
  it.each(['/model', '/models', '/threads', '/api-keys'])('%s shows a loading row while its menu loads', input => {
    expect(menuCommandName(input)).toBe(input.slice(1));
  });

  it('is undefined for a command with arguments, or one that opens no menu', () => {
    expect(menuCommandName('/model openai/gpt-5.4')).toBeUndefined();
    expect(menuCommandName('/new')).toBeUndefined();
  });
});

describe('/trust', () => {
  async function open(keys: string[][], withHooks = true) {
    const projectRoot = mkdtempSync(join(getAppDataDir(), 'trust-'));
    if (withHooks) {
      mkdirSync(join(projectRoot, '.mastracode'));
      writeFileSync(
        join(projectRoot, '.mastracode/hooks.json'),
        JSON.stringify({ SessionStart: [{ type: 'command', command: 'echo hello' }] }),
      );
    }
    const sources = withHooks ? ['hooks'] : [];
    await askWorkspaceTrust(projectRoot, sources, { prompt: async () => true });
    const sequence: string[] = [];
    const screens: string[] = [];
    const setTrusted = vi.fn(async (value: boolean) => {
      sequence.push(String(value));
    });
    const ui = {
      terminal: { rows: 35 },
      hideOverlay: vi.fn(),
      promptSlot: {
        open(prompt: { render(width: number): string[]; handleInput(key: string): void }) {
          sequence.push('dialog');
          screens.push(stripVTControlCharacters(prompt.render(90).join('\n')));
          for (const key of keys.shift() ?? ['\x1b']) prompt.handleInput(key);
        },
      },
    };
    const state = createMockState({
      extra: {
        ui,
        projectInfo: { rootPath: projectRoot },
        workspaceTrust: { projectRoot, trusted: true, sources, setTrusted },
      },
    });
    state.session.run.isRunning.mockReturnValue(true);
    await dispatchSlashCommand('/trust', state as any, () => ({}) as any);
    return { screens, sequence, projectRoot, abort: state.session.abort };
  }
  it.each(['\r', '\x1b'])('opens the current choice and leaves it intact on cancel %s', async key => {
    const { screens, sequence, projectRoot, abort } = await open([[key]]);
    expect(abort).not.toHaveBeenCalled();
    expect(sequence).toEqual(['dialog']);
    expect(screens[0]).toContain('Trusted');
    expect(screens[0]).toContain('Remove trust');
    expect(screens[0]).toContain('Cancel');
    expect(screens[0]).toContain('echo hello');
    expect(await askWorkspaceTrust(projectRoot, ['hooks'], { prompt: async () => false })).toBe(true);
  });
  it('unloads before asking again when workspace entries exist', async () => {
    const { screens, sequence, projectRoot, abort } = await open([['\x1b[A', '\r'], ['\x1b']]);
    expect(abort).toHaveBeenCalledOnce();
    expect(sequence).toEqual(['dialog', 'false', 'dialog']);
    expect(screens[1]).toContain("Don't trust (skip these)");
    const prompt = vi.fn(async () => undefined);
    await askWorkspaceTrust(projectRoot, ['hooks'], { prompt });
    expect(prompt).toHaveBeenCalledOnce();
  });
  it('removes trust without a second dialog for an empty folder', async () => {
    expect((await open([['\x1b[A', '\r']], false)).sequence).toEqual(['dialog', 'false']);
  });
});
