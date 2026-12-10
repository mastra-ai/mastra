import { execFile, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Box, Spacer, Text, matchesKey } from '@earendil-works/pi-tui';
import type { TUI } from '@earendil-works/pi-tui';
import type { ExperimentalAgent, StorageBackend, ThinkingLevelSetting } from '@mastra/code-sdk/onboarding/settings';
import { loadSettings, saveSettings } from '@mastra/code-sdk/onboarding/settings';
import { SettingsComponent } from '../components/settings.js';
import { askModalQuestion } from '../modal-question.js';
import type { NotificationMode } from '../notify.js';
import { showModalOverlay } from '../overlay.js';
import { applyPreviewLinesToRenderedComponents } from '../preview-lines.js';
import { cancelPromptSuggestion } from '../prompt-suggestion.js';
import { handleApiKeysCommand } from './api-keys.js';
import type { SlashCommandContext } from './types.js';

function getCurrentModeColor(ctx: SlashCommandContext): string | undefined {
  const color = ctx.state.session.mode.resolve().metadata?.color;
  return typeof color === 'string' ? color : undefined;
}

function resolveExperimentalAgentSetting(value: unknown): ExperimentalAgent | null {
  return value === 'durable' || value === 'evented' ? value : null;
}

function commandExists(command: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('/bin/sh', ['-lc', `command -v ${command}`], error => resolve(!error));
  });
}

class GitcrawlSetupProgress extends Box {
  private lines: string[] = [];
  private _focused = false;

  constructor(
    private command: string,
    private onCancel: () => void,
  ) {
    super(0, 0);
    this.rebuild();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape') || data === '\x1b' || data === '\x1b\x1b') {
      this.onCancel();
    }
  }

  addOutput(chunk: Buffer | string): void {
    const text = chunk.toString();
    const lines = text
      .split(/\r?\n/)
      .map(line => line.trimEnd())
      .filter(Boolean);
    this.lines = [...this.lines, ...lines].slice(-4);
    this.rebuild();
  }

  private rebuild(): void {
    this.clear();
    this.addChild(new Text(this.command, 0, 0));
    this.addChild(new Spacer(1));
    const output = this.lines.length > 0 ? this.lines : ['Waiting for Homebrew output...'];
    for (const line of output) {
      this.addChild(new Text(line, 0, 0));
    }
  }
}

function runGitcrawlSetupCommand(
  tui: TUI,
  title: string,
  command: string,
  executable: string,
  args: string[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      overlay.hide();
      callback();
    };
    const progress = new GitcrawlSetupProgress(command, () => {
      child.kill('SIGTERM');
      finish(() => reject(new Error(`${title} cancelled`)));
    });
    const overlay = showModalOverlay(tui, progress, { title });
    overlay.focus();

    child.stdout.on('data', chunk => {
      progress.addOutput(chunk);
      tui.requestRender();
    });
    child.stderr.on('data', chunk => {
      progress.addOutput(chunk);
      tui.requestRender();
    });
    child.on('error', error => finish(() => reject(error)));
    child.on('close', code => {
      finish(() => {
        if (code === 0) resolve();
        else reject(new Error(`${command} exited with code ${code}`));
      });
    });
  });
}

function installGitcrawl(tui: TUI): Promise<void> {
  return runGitcrawlSetupCommand(tui, 'Installing gitcrawl', 'brew install openclaw/tap/gitcrawl', 'brew', [
    'install',
    'openclaw/tap/gitcrawl',
  ]);
}

function gitcrawlConfigPath(): string {
  return join(homedir(), '.config', 'gitcrawl', 'config.toml');
}

async function gitcrawlConfigExists(): Promise<boolean> {
  try {
    await access(gitcrawlConfigPath());
    return true;
  } catch {
    return false;
  }
}

function initGitcrawl(tui: TUI): Promise<void> {
  return runGitcrawlSetupCommand(tui, 'Configuring gitcrawl', 'gitcrawl init --json', 'gitcrawl', ['init', '--json']);
}

async function ensureGitcrawlInstalled(ctx: SlashCommandContext): Promise<boolean> {
  if (await commandExists('gitcrawl')) return true;

  const answer = await askModalQuestion(ctx.state.ui, {
    question: 'gitcrawl is required for GitHub signals. Install it with Homebrew now?',
    options: [
      { label: 'Install', description: 'Run: brew install openclaw/tap/gitcrawl' },
      { label: 'Cancel', description: 'Leave GitHub signals disabled' },
    ],
  });
  if (answer !== 'Install') return false;

  await installGitcrawl(ctx.state.ui);
  return true;
}

async function ensureGitcrawlConfigured(ctx: SlashCommandContext): Promise<boolean> {
  if (await gitcrawlConfigExists()) return true;

  await initGitcrawl(ctx.state.ui);
  return true;
}

async function ensureGitcrawlReady(ctx: SlashCommandContext): Promise<boolean> {
  try {
    return (await ensureGitcrawlInstalled(ctx)) && (await ensureGitcrawlConfigured(ctx));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.endsWith(' cancelled')) ctx.showInfo(`${message}.`);
    else ctx.showError(`Failed to set up gitcrawl: ${message}`);
    return false;
  }
}

export async function handleSettingsCommand(ctx: SlashCommandContext): Promise<void> {
  const state = ctx.state.session.state.get() as any;
  const globalSettings = loadSettings();
  const config = {
    notifications: (state?.notifications ?? 'off') as NotificationMode,
    yolo: state?.yolo === true,
    thinkingLevel: (state?.thinkingLevel ?? globalSettings.preferences.thinkingLevel) as string,
    currentModelId: ctx.state.session.model.get() ?? '',
    escapeAsCancel: ctx.state.editor.escapeEnabled,
    promptSuggestions: ctx.state.promptSuggestionsEnabled,
    mouse: {
      dialogs: globalSettings.preferences.mouseDialogs ?? false,
      input: globalSettings.preferences.mouseInput ?? false,
    },
    previewLines: globalSettings.preferences.previewLines,
    storageBackend: globalSettings.storage.backend,
    pgConnectionString: globalSettings.storage.pg?.connectionString ?? '',
    libsqlUrl: globalSettings.storage.libsql?.url ?? '',
    experimentalGithubSignals: globalSettings.signals.experimentalGithubSignals,
    experimentalCrossAgentSignals: globalSettings.signals.experimentalCrossAgentSignals,
    experimentalScheduleTools: globalSettings.signals.experimentalScheduleTools,
    experimentalKnowledge: globalSettings.signals.experimentalKnowledge,
    experimentalAgent: resolveExperimentalAgentSetting(globalSettings.experimentalAgent),
    backgroundToolsEnabled: globalSettings.backgroundTools?.enabled ?? false,
    // Display an explicit provider choice as Auto while its API key is missing,
    // matching the runtime resolver's fallback. The saved preference is kept so
    // the choice comes back when the key does.
    webSearchProvider:
      (globalSettings.preferences.webSearchProvider === 'tavily' && !process.env.TAVILY_API_KEY) ||
      (globalSettings.preferences.webSearchProvider === 'parallel' && !process.env.PARALLEL_API_KEY)
        ? 'auto'
        : globalSettings.preferences.webSearchProvider,
    experimentalCodeMode: globalSettings.experimentalCodeMode ?? false,
    tavilyKeyAvailable: !!process.env.TAVILY_API_KEY,
    parallelKeyAvailable: !!process.env.PARALLEL_API_KEY,
  };

  return new Promise<void>(resolve => {
    const settings = new SettingsComponent(config, {
      onNotificationsChange: async mode => {
        await ctx.state.session.state.set({ notifications: mode });
        ctx.showInfo(`Notifications: ${mode}`);
      },
      onYoloChange: async enabled => {
        try {
          await ctx.state.session.state.set({ yolo: enabled } as any);
        } catch (error) {
          ctx.showError(error instanceof Error ? error.message : String(error));
        }
      },
      onThinkingLevelChange: async level => {
        // Global default only — session overrides are managed via /think.
        // Resolution happens at request time, so this applies immediately to
        // any session without its own override.
        const current = loadSettings();
        current.preferences.thinkingLevel = level as ThinkingLevelSetting;
        saveSettings(current);
      },
      onEscapeAsCancelChange: async enabled => {
        ctx.state.editor.escapeEnabled = enabled;
        await ctx.state.session.state.set({ escapeAsCancel: enabled });
        await ctx.state.session.thread.setSetting({ key: 'escapeAsCancel', value: enabled });
      },
      onPromptSuggestionsChange: enabled => {
        const current = loadSettings();
        current.preferences.promptSuggestions = enabled;
        saveSettings(current);
        ctx.state.promptSuggestionsEnabled = enabled;
        if (!enabled) cancelPromptSuggestion(ctx.state);
      },
      onMouseChange: ({ dialogs, input }) => {
        const current = loadSettings();
        current.preferences.mouseDialogs = dialogs;
        current.preferences.mouseInput = input;
        saveSettings(current);
        ctx.state.mouseController?.setDialogMouseEnabled(dialogs);
        ctx.state.mouseController?.setInputMouseModeEnabled(input);
      },
      onPreviewLinesChange: lines => {
        const current = loadSettings();
        current.preferences.previewLines = lines;
        saveSettings(current);
        ctx.state.previewLines = lines;
        applyPreviewLinesToRenderedComponents(ctx.state, lines, getCurrentModeColor(ctx));
        ctx.state.ui.requestRender();
      },
      onStorageBackendChange: (backend: StorageBackend, connectionUrl?: string) => {
        const current = loadSettings();
        current.storage.backend = backend;
        if (backend === 'pg' && connectionUrl !== undefined) {
          current.storage.pg = { ...current.storage.pg, connectionString: connectionUrl };
        } else if (backend === 'libsql') {
          current.storage.libsql = { ...current.storage.libsql, url: connectionUrl || undefined };
        }
        saveSettings(current);
        ctx.state.ui.hideOverlay();
        ctx.stop();
        const label = backend === 'pg' ? 'PostgreSQL' : 'LibSQL';
        console.info(`\nStorage backend changed to ${label}. Restarting is required.\n`);
        if (ctx.exit) ctx.exit(0);
        else process.exit(0);
      },
      onExperimentalGithubSignalsChange: async enabled => {
        if (enabled && !(await ensureGitcrawlReady(ctx))) return false;
        const current = loadSettings();
        current.signals.experimentalGithubSignals = enabled;
        saveSettings(current);
        ctx.showInfo(`Experimental GitHub signals: ${enabled ? 'on' : 'off'} (restart required)`);
        return true;
      },
      onExperimentalCrossAgentSignalsChange: enabled => {
        const current = loadSettings();
        current.signals.experimentalCrossAgentSignals = enabled;
        saveSettings(current);
        ctx.showInfo(`Experimental cross-agent communication: ${enabled ? 'on' : 'off'} (restart required)`);
        return true;
      },
      onExperimentalScheduleToolsChange: enabled => {
        const current = loadSettings();
        current.signals.experimentalScheduleTools = enabled;
        saveSettings(current);
        ctx.showInfo(`Experimental schedule tools: ${enabled ? 'on' : 'off'} (restart required)`);
      },
      onExperimentalKnowledgeChange: enabled => {
        const current = loadSettings();
        current.signals.experimentalKnowledge = enabled;
        saveSettings(current);
        ctx.showInfo(`Experimental Knowledge: ${enabled ? 'on' : 'off'} (restart required)`);
      },
      onExperimentalAgentChange: (agent: ExperimentalAgent | null) => {
        const current = loadSettings();
        current.experimentalAgent = agent;
        saveSettings(current);
        ctx.showInfo(`Experimental agent: ${agent ?? 'off'} (restart required)`);
      },
      onBackgroundToolsChange: enabled => {
        const current = loadSettings();
        current.backgroundTools = { ...current.backgroundTools, enabled };
        saveSettings(current);
        ctx.showInfo(`Experimental background tools: ${enabled ? 'on' : 'off'} (restart required)`);
      },
      onWebSearchProviderChange: provider => {
        const current = loadSettings();
        current.preferences.webSearchProvider = provider;
        saveSettings(current);
        ctx.showInfo(`Web search provider: ${provider}`);
      },
      onExperimentalCodeModeChange: enabled => {
        const current = loadSettings();
        current.experimentalCodeMode = enabled;
        saveSettings(current);
        ctx.showInfo(`Experimental Code Mode: ${enabled ? 'on' : 'off'} (restart required)`);
      },
      onApiKeys: () => {
        ctx.state.ui.hideOverlay();
        resolve();
        handleApiKeysCommand(ctx);
      },
      onClose: () => {
        ctx.state.ui.hideOverlay();
        resolve();
      },
    });

    showModalOverlay(ctx.state.ui, settings, { title: 'Settings' });
    settings.focused = true;
  });
}
