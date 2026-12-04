import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lastSettingsList: undefined as any,
  selectLists: [] as any[],
}));

const mockUi = vi.hoisted(() => {
  class MockNode {
    children: MockNode[] = [];

    addChild(child: MockNode): void {
      this.children.push(child);
    }

    clear(): void {
      this.children = [];
    }
  }

  class MockInput extends MockNode {
    private value = '';

    getValue(): string {
      return this.value;
    }

    setValue(value: string): void {
      this.value = value;
    }

    handleInput(data: string): void {
      this.value += data;
    }
  }

  class MockSelectList extends MockNode {
    onSelect?: (item: { value: string }) => void | Promise<void>;
    onCancel?: () => void;
    selectedIndex = 0;

    constructor(
      public items: { value: string }[],
      _visibleRows?: number,
    ) {
      super();
      mocks.selectLists.push(this);
    }

    setSelectedIndex(index: number): void {
      this.selectedIndex = index;
    }

    handleInput(data: string): void {
      if (data === '\r') {
        this.onSelect?.(this.items[this.selectedIndex]);
      } else if (data === '\x1b') {
        this.onCancel?.();
      }
    }
  }

  class MockSettingsList extends MockNode {
    constructor(
      public items: { id: string; submenu?: (currentValue: string, done: (value?: string) => void) => MockNode }[],
      _visibleRows?: number,
      _onChange?: (id: string, value: string) => void,
      public onClose?: () => void,
    ) {
      super();
      mocks.lastSettingsList = this;
    }

    handleInput(data: string): void {
      if (data === '\x1b') this.onClose?.();
    }
  }

  return { MockNode, MockInput, MockSelectList, MockSettingsList };
});

vi.mock('@earendil-works/pi-tui', () => ({
  Box: mockUi.MockNode,
  Container: mockUi.MockNode,
  Input: mockUi.MockInput,
  Spacer: mockUi.MockNode,
  Text: mockUi.MockNode,
  matchesKey: (data: string, key: string) => data === `<${key}>`,
}));
vi.mock('../menu-list.js', () => ({ MenuList: mockUi.MockSelectList }));
vi.mock('../settings-menu.js', () => ({ SettingsMenu: mockUi.MockSettingsList }));

import type { SettingsCallbacks, SettingsConfig } from '../settings.js';
import { SettingsComponent } from '../settings.js';

function createConfig(overrides: Partial<SettingsConfig> = {}): SettingsConfig {
  return {
    notifications: 'off',
    yolo: false,
    thinkingLevel: 'off',
    currentModelId: 'openai/gpt-5.4-mini',
    escapeAsCancel: false,
    mouse: { dialogs: false, input: false },
    previewLines: 2,
    isolatedNewThreads: false,
    storageBackend: 'libsql',
    pgConnectionString: '',
    libsqlUrl: '',
    experimentalGithubSignals: false,
    experimentalCrossAgentSignals: false,
    experimentalScheduleTools: false,
    experimentalAgent: null,
    backgroundToolsEnabled: false,
    webSearchProvider: 'auto',
    experimentalCodeMode: false,
    tavilyKeyAvailable: false,
    parallelKeyAvailable: false,
    ...overrides,
  };
}

function createCallbacks(overrides: Partial<SettingsCallbacks> = {}): SettingsCallbacks {
  return {
    onNotificationsChange: vi.fn(),
    onYoloChange: vi.fn(),
    onThinkingLevelChange: vi.fn(),
    onEscapeAsCancelChange: vi.fn(),
    onMouseChange: vi.fn(),
    onPreviewLinesChange: vi.fn(),
    onIsolatedNewThreadsChange: vi.fn(),
    onStorageBackendChange: vi.fn(),
    onExperimentalGithubSignalsChange: vi.fn(),
    onExperimentalCrossAgentSignalsChange: vi.fn(),
    onExperimentalScheduleToolsChange: vi.fn(),
    onExperimentalAgentChange: vi.fn(),
    onBackgroundToolsChange: vi.fn(),
    onWebSearchProviderChange: vi.fn(),
    onExperimentalCodeModeChange: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

function openStorageSubmenu(config = createConfig(), callbacks = createCallbacks()) {
  new SettingsComponent(config, callbacks);
  const item = mocks.lastSettingsList?.items.find((setting: { id: string }) => setting.id === 'storageBackend');
  if (!item?.submenu) throw new Error('Expected storage backend submenu');

  const done = vi.fn();
  const submenu = item.submenu('', done) as { handleInput(data: string): void };
  const backendSelect = mocks.selectLists.at(-1);
  if (!backendSelect) throw new Error('Expected backend select list');

  return { config, callbacks, done, submenu, backendSelect };
}

describe('SettingsComponent storage backend submenu', () => {
  beforeEach(() => {
    mocks.lastSettingsList = undefined;
    mocks.selectLists = [];
  });

  it('saves a PostgreSQL connection string when normalized Enter is pressed', () => {
    const { callbacks, config, done, submenu, backendSelect } = openStorageSubmenu();

    backendSelect.onSelect?.({ value: 'pg' });
    for (const char of 'postgresql://user:pass@example.test:5432/mastra') {
      submenu.handleInput(char);
    }
    submenu.handleInput('<enter>');

    expect(callbacks.onStorageBackendChange).toHaveBeenCalledWith(
      'pg',
      'postgresql://user:pass@example.test:5432/mastra',
    );
    expect(config.storageBackend).toBe('pg');
    expect(config.pgConnectionString).toBe('postgresql://user:pass@example.test:5432/mastra');
    expect(done).toHaveBeenCalledWith('PostgreSQL');
  });

  it('saves empty LibSQL input as the default local-file backend on raw Enter', () => {
    const { callbacks, config, done, submenu, backendSelect } = openStorageSubmenu(
      createConfig({
        storageBackend: 'pg',
        pgConnectionString: 'postgresql://settings@example.test/mastra',
      }),
    );

    backendSelect.onSelect?.({ value: 'libsql' });
    submenu.handleInput('\r');

    expect(callbacks.onStorageBackendChange).toHaveBeenCalledWith('libsql', undefined);
    expect(config.storageBackend).toBe('libsql');
    expect(config.libsqlUrl).toBe('');
    expect(done).toHaveBeenCalledWith('LibSQL (local file)');
  });

  it('cancels the connection input on raw Escape without saving backend changes', () => {
    const { callbacks, config, done, submenu, backendSelect } = openStorageSubmenu();

    backendSelect.onSelect?.({ value: 'pg' });
    for (const char of 'postgresql://user:pass@example.test/mastra') {
      submenu.handleInput(char);
    }
    submenu.handleInput('\x1b');

    expect(callbacks.onStorageBackendChange).not.toHaveBeenCalled();
    expect(config.storageBackend).toBe('libsql');
    expect(config.pgConnectionString).toBe('');
    expect(done).toHaveBeenCalledWith();
  });
});

describe('SettingsComponent experimental agent submenu', () => {
  it.each([
    [null, 'Off', 0, 'durable', 'Durable'],
    ['durable', 'Durable', 1, 'evented', 'Evented'],
    ['evented', 'Evented', 2, 'off', 'Off'],
  ] as const)(
    'displays and changes the saved setting from %s',
    async (agent, label, selectedIndex, next, nextLabel) => {
      const config = createConfig({ experimentalAgent: agent });
      const callbacks = createCallbacks();
      new SettingsComponent(config, callbacks);
      const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'experimentalAgent');
      expect(item.label).toBe('Experimental agent');
      expect(item.currentValue).toBe(label);
      expect(item.description).toContain('restart required');
      const done = vi.fn();
      item.submenu('', done);
      const select = mocks.selectLists.at(-1);
      expect(select.selectedIndex).toBe(selectedIndex);
      await select.onSelect({ value: next });
      expect(callbacks.onExperimentalAgentChange).toHaveBeenCalledWith(next === 'off' ? null : next);
      expect(config.experimentalAgent).toBe(next === 'off' ? null : next);
      expect(done).toHaveBeenCalledWith(nextLabel);
    },
  );

  it('does not change the setting when the submenu is cancelled', () => {
    const callbacks = createCallbacks();
    new SettingsComponent(createConfig(), callbacks);
    const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'experimentalAgent');
    const done = vi.fn();
    item.submenu('', done);
    mocks.selectLists.at(-1).onCancel();
    expect(callbacks.onExperimentalAgentChange).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith();
  });
});

describe('SettingsComponent background tools submenu', () => {
  it.each([false, true])('displays and changes the saved setting from %s', async enabled => {
    const config = createConfig({ backgroundToolsEnabled: enabled });
    const callbacks = createCallbacks();
    new SettingsComponent(config, callbacks);
    const item = mocks.lastSettingsList.items.find(
      (setting: { id: string }) => setting.id === 'backgroundToolsEnabled',
    );
    expect(item.label).toBe('Experimental background tools');
    expect(item.currentValue).toBe(enabled ? 'On' : 'Off');
    expect(item.description).toContain('restart required');
    const done = vi.fn();
    item.submenu('', done);
    const select = mocks.selectLists.at(-1);
    expect(select.selectedIndex).toBe(enabled ? 0 : 1);
    await select.onSelect({ value: enabled ? 'off' : 'on' });
    expect(callbacks.onBackgroundToolsChange).toHaveBeenCalledWith(!enabled);
    expect(config.backgroundToolsEnabled).toBe(!enabled);
    expect(done).toHaveBeenCalledWith(enabled ? 'Off' : 'On');
  });

  it('does not change the setting when the submenu is cancelled', () => {
    const callbacks = createCallbacks();
    new SettingsComponent(createConfig(), callbacks);
    const item = mocks.lastSettingsList.items.find(
      (setting: { id: string }) => setting.id === 'backgroundToolsEnabled',
    );
    const done = vi.fn();
    item.submenu('', done);
    mocks.selectLists.at(-1).onCancel();
    expect(callbacks.onBackgroundToolsChange).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith();
  });
});

describe('SettingsComponent isolated new threads submenu', () => {
  it.each([false, true])('displays and changes the saved setting from %s', async enabled => {
    const config = createConfig({ isolatedNewThreads: enabled });
    const callbacks = createCallbacks();
    new SettingsComponent(config, callbacks);
    const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'isolatedNewThreads');
    expect(item.label).toBe('New threads: isolated memory');
    expect(item.currentValue).toBe(enabled ? 'On' : 'Off');
    const done = vi.fn();
    item.submenu('', done);
    const select = mocks.selectLists.at(-1);
    expect(select.selectedIndex).toBe(enabled ? 0 : 1);
    await select.onSelect({ value: enabled ? 'off' : 'on' });
    expect(callbacks.onIsolatedNewThreadsChange).toHaveBeenCalledWith(!enabled);
    expect(config.isolatedNewThreads).toBe(!enabled);
    expect(done).toHaveBeenCalledWith(enabled ? 'Off' : 'On');
  });

  it('does not change the setting when the submenu is cancelled', () => {
    const callbacks = createCallbacks();
    new SettingsComponent(createConfig(), callbacks);
    const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'isolatedNewThreads');
    const done = vi.fn();
    item.submenu('', done);
    mocks.selectLists.at(-1).onCancel();
    expect(callbacks.onIsolatedNewThreadsChange).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith();
  });
});

describe('SettingsComponent experimental Code Mode submenu', () => {
  it.each([false, true])('displays and changes the saved setting from %s', async enabled => {
    const config = createConfig({ experimentalCodeMode: enabled });
    const callbacks = createCallbacks();
    new SettingsComponent(config, callbacks);
    const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'experimentalCodeMode');
    expect(item.label).toBe('Experimental Code Mode');
    expect(item.currentValue).toBe(enabled ? 'On' : 'Off');
    expect(item.description).toContain('restart required');
    const done = vi.fn();
    item.submenu('', done);
    const select = mocks.selectLists.at(-1);
    expect(select.selectedIndex).toBe(enabled ? 0 : 1);
    await select.onSelect({ value: enabled ? 'off' : 'on' });
    expect(callbacks.onExperimentalCodeModeChange).toHaveBeenCalledWith(!enabled);
    expect(config.experimentalCodeMode).toBe(!enabled);
    expect(done).toHaveBeenCalledWith(enabled ? 'Off' : 'On');
  });
});

describe('SettingsComponent mouse submenu', () => {
  const choices = [
    { value: 'off', label: 'Off', mouse: { dialogs: false, input: false } },
    { value: 'dialogs', label: 'Dialogs only', mouse: { dialogs: true, input: false } },
    { value: 'input', label: 'Input box only', mouse: { dialogs: false, input: true } },
    { value: 'all', label: 'Dialogs + input box', mouse: { dialogs: true, input: true } },
  ];

  function openMouseSubmenu(mouse: { dialogs: boolean; input: boolean }) {
    const config = createConfig({ mouse });
    const callbacks = createCallbacks();
    new SettingsComponent(config, callbacks);
    const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'mouse');
    const done = vi.fn();
    item.submenu('', done);
    return { config, callbacks, item, done, select: mocks.selectLists.at(-1) };
  }

  it('shows Off for mouse preferences missing from older settings', () => {
    const config = createConfig({ mouse: {} as SettingsConfig['mouse'] });
    new SettingsComponent(config, createCallbacks());
    const item = mocks.lastSettingsList.items.find((setting: { id: string }) => setting.id === 'mouse');
    expect(item.currentValue).toBe('Off');
    item.submenu('', vi.fn());
    expect(mocks.selectLists.at(-1).items[mocks.selectLists.at(-1).selectedIndex].value).toBe('off');
  });

  it.each(choices)('shows "$label" for the saved preferences and highlights it', ({ value, label, mouse }) => {
    const { item, select } = openMouseSubmenu(mouse);
    expect(item.currentValue).toBe(label);
    expect(select.items[select.selectedIndex].value).toBe(value);
  });

  it.each(choices)('saves "$label" as the matching dialogs and input preferences', async ({ value, label, mouse }) => {
    const { config, callbacks, done, select } = openMouseSubmenu({ dialogs: false, input: false });
    await select.onSelect({ value });
    expect(config.mouse).toEqual(mouse);
    expect(callbacks.onMouseChange).toHaveBeenCalledWith(mouse);
    expect(done).toHaveBeenCalledWith(label);
  });

  it('does not change the setting when the submenu is cancelled', () => {
    const { config, callbacks, done, select } = openMouseSubmenu({ dialogs: true, input: false });
    select.onCancel();
    expect(callbacks.onMouseChange).not.toHaveBeenCalled();
    expect(config.mouse).toEqual({ dialogs: true, input: false });
    expect(done).toHaveBeenCalledWith();
  });
});

describe('SettingsComponent web search provider submenu', () => {
  beforeEach(() => {
    mocks.lastSettingsList = undefined;
    mocks.selectLists = [];
  });

  function openWebSearchSubmenu(config = createConfig(), callbacks = createCallbacks()) {
    new SettingsComponent(config, callbacks);
    const item = mocks.lastSettingsList?.items.find((setting: { id: string }) => setting.id === 'webSearchProvider');
    if (!item?.submenu) throw new Error('Expected web search provider submenu');

    const done = vi.fn();
    item.submenu('', done);
    const select = mocks.selectLists.at(-1);
    if (!select) throw new Error('Expected provider select list');
    return { config, callbacks, done, select };
  }

  it('always lists all providers, marking those missing their API key', () => {
    const { select } = openWebSearchSubmenu(createConfig({ tavilyKeyAvailable: true }));
    expect(select.items.map((i: { value: string }) => i.value)).toEqual(['auto', 'tavily', 'parallel']);
    expect(select.items[1].label).toBe('Tavily');
    expect(select.items[2].label).toBe('Parallel (unavailable)');
    expect(select.items[2].description).toContain('PARALLEL_API_KEY');
  });

  it('persists the choice when the provider key is configured', () => {
    const { config, callbacks, done, select } = openWebSearchSubmenu(
      createConfig({ tavilyKeyAvailable: true, parallelKeyAvailable: true }),
    );

    select.onSelect?.({ value: 'parallel' });

    expect(callbacks.onWebSearchProviderChange).toHaveBeenCalledWith('parallel');
    expect(config.webSearchProvider).toBe('parallel');
    expect(done).toHaveBeenCalledWith('Parallel');
  });

  it('ignores selecting a provider whose API key is missing', () => {
    const { config, callbacks, done, select } = openWebSearchSubmenu();

    select.onSelect?.({ value: 'tavily' });

    expect(callbacks.onWebSearchProviderChange).not.toHaveBeenCalled();
    expect(config.webSearchProvider).toBe('auto');
    expect(done).not.toHaveBeenCalled();
  });
});
