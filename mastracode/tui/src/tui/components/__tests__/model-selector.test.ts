import type { TUI } from '@earendil-works/pi-tui';
import stripAnsi from 'strip-ansi';
import { describe, expect, it, vi } from 'vitest';
import { MenuFrame } from '../../prompt-slot.js';
import type { ModelItem } from '../model-selector.js';
import { makeCustomModelItem, ModelSelectorComponent } from '../model-selector.js';

const models: ModelItem[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    provider: 'anthropic',
    modelName: 'claude-sonnet-4',
    hasApiKey: false,
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
  },
  {
    id: 'openrouter/anthropic/claude-sonnet-4',
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    hasApiKey: true,
    apiKeyEnvVar: 'OPENROUTER_API_KEY',
  },
];

describe('makeCustomModelItem', () => {
  it('derives hasApiKey/apiKeyEnvVar from a sibling model with the same provider when no key is configured', () => {
    const item = makeCustomModelItem('anthropic/claude-sonnet-5', models);
    expect(item).toEqual({
      id: 'anthropic/claude-sonnet-5',
      provider: 'anthropic',
      modelName: 'claude-sonnet-5',
      hasApiKey: false,
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    });
  });

  it('derives hasApiKey/apiKeyEnvVar from a sibling model with the same provider when a key is configured', () => {
    const item = makeCustomModelItem('openrouter/totally/made-up', models);
    expect(item).toEqual({
      id: 'openrouter/totally/made-up',
      provider: 'openrouter',
      modelName: 'totally/made-up',
      hasApiKey: true,
      apiKeyEnvVar: 'OPENROUTER_API_KEY',
    });
  });

  it('falls back to hasApiKey: false with no env var when no sibling provider exists', () => {
    const item = makeCustomModelItem('fakeprovider/totally-not-real', models);
    expect(item).toEqual({
      id: 'fakeprovider/totally-not-real',
      provider: 'fakeprovider',
      modelName: 'totally-not-real',
      hasApiKey: false,
      apiKeyEnvVar: undefined,
    });
  });

  it('treats a bare id without slash as provider="custom" and falls back to hasApiKey: false', () => {
    const item = makeCustomModelItem('weird-id', models);
    expect(item).toEqual({
      id: 'weird-id',
      provider: 'custom',
      modelName: 'weird-id',
      hasApiKey: false,
      apiKeyEnvVar: undefined,
    });
  });

  it('selects an unmatched bare model id', () => {
    const onSelect = vi.fn();
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models,
      onSelect,
      onCancel: vi.fn(),
    });

    const frame = new MenuFrame(selector);

    for (const character of 'unmatched-bare-id') frame.handleInput(character);

    expect(
      selector
        .render(100)
        .map(line => stripAnsi(line))
        .join('\n'),
    ).toContain('Use: unmatched-bare-id');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'unmatched-bare-id' }));
  });
});

describe('model search', () => {
  it('selects the best match while typing, wherever the cursor was', () => {
    const onSelect = vi.fn();
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: Array.from({ length: 30 }, (_, i) => ({
        id: `mock/model-${i}`,
        provider: 'mock',
        modelName: `model-${i}`,
        hasApiKey: true,
      })),
      onSelect,
      onCancel: vi.fn(),
    });
    selector.handleInput('\x1b[A');
    selector.setFilter('model-2');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'mock/model-2' }));
  });
});

describe('Codex fast model selection', () => {
  const codex = { id: 'openai/gpt-6.2-sol', provider: 'openai', modelName: 'gpt-6.2-sol', hasApiKey: true };
  const fast = { ...codex, id: 'openai/gpt-6.2-sol:fast', modelName: 'gpt-6.2-sol:fast' };

  it('lists the Fast entry and keeps it selected when the session is on Fast', () => {
    const onSelect = vi.fn();
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: [...models, codex, fast],
      currentModelId: fast.id,
      onSelect,
      onCancel: vi.fn(),
    });

    expect(selector.render(100).join('\n')).toContain('gpt-6.2-sol:fast');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: fast.id }));
  });

  it('focuses the standard row when no Fast entry is offered', () => {
    const onSelect = vi.fn();
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: [...models, codex],
      currentModelId: fast.id,
      onSelect,
      onCancel: vi.fn(),
    });

    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: codex.id }));
  });

  it('shows the current model next to its Fast or standard twin on a long list', () => {
    const others = Array.from({ length: 20 }, (_, index) => ({
      id: `openai/gpt-4-${String(index).padStart(2, '0')}`,
      provider: 'openai',
      modelName: `gpt-4-${String(index).padStart(2, '0')}`,
      hasApiKey: true,
    }));
    const firstRows = (currentModelId: string) =>
      new ModelSelectorComponent({
        tui: { requestRender: vi.fn() } as unknown as TUI,
        models: [...others, codex, fast],
        currentModelId,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      })
        .render(100)
        .map(line => stripAnsi(line).trim().replace(/ {2,}/g, ' '))
        .filter(line => line.includes('openai/'))
        .slice(0, 2);

    expect(firstRows(codex.id)).toEqual(['→ openai/gpt-6.2-sol ✓', 'openai/gpt-6.2-sol:fast']);
    expect(firstRows(fast.id)).toEqual(['→ openai/gpt-6.2-sol:fast ✓', 'openai/gpt-6.2-sol']);
  });
});

describe('Fast entries next to their standard model', () => {
  const openai = (modelName: string) => ({
    id: `openai/${modelName}`,
    provider: 'openai',
    modelName,
    hasApiKey: true,
  });
  const twin = (modelName: string) => openai(`${modelName}:fast`);
  const claude = { id: 'anthropic/claude-opus-5', provider: 'anthropic', modelName: 'claude-opus-5', hasApiKey: true };

  it('puts each Fast entry directly under its standard model, whatever the current model is', () => {
    const openaiRows = (currentModelId: string) =>
      new ModelSelectorComponent({
        tui: { requestRender: vi.fn() } as unknown as TUI,
        models: [
          claude,
          openai('gpt-5.6-luna'),
          openai('gpt-5.6-luna-mini'),
          twin('gpt-5.6-luna'),
          openai('gpt-6.1-terra'),
          twin('gpt-6.1-terra'),
          openai('gpt-6.2-sol'),
          twin('gpt-6.2-sol'),
        ],
        currentModelId,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      })
        .render(100)
        .map(line =>
          stripAnsi(line)
            .replace(/^[→\s]+/, '')
            .replace(/ ✓.*$/, '')
            .trim(),
        )
        .filter(line => line.startsWith('openai/'));

    const expected = [
      'openai/gpt-5.6-luna',
      'openai/gpt-5.6-luna:fast',
      'openai/gpt-5.6-luna-mini',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
      'openai/gpt-6.1-terra',
      'openai/gpt-6.1-terra:fast',
    ];
    expect(openaiRows(claude.id)).toEqual(expected);
    expect(openaiRows('openai/gpt-6.1-terra:fast')).toEqual([
      'openai/gpt-6.1-terra:fast',
      'openai/gpt-6.1-terra',
      'openai/gpt-5.6-luna',
      'openai/gpt-5.6-luna:fast',
      'openai/gpt-5.6-luna-mini',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
    ]);
  });

  it('puts Fast and Ultrafast entries under their standard model in that order, whatever the current model is', () => {
    const rows = (currentModelId: string) =>
      new ModelSelectorComponent({
        tui: { requestRender: vi.fn() } as unknown as TUI,
        models: [
          claude,
          openai('gpt-6.2-sol'),
          openai('gpt-6.2-sol:ultrafast'),
          openai('gpt-6.2-sol:fast'),
          openai('gpt-6.2-sol-mini'),
          openai('gpt-6.2-astra'),
          openai('gpt-6.2-astra:fast'),
        ],
        currentModelId,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      })
        .render(100)
        .map(line =>
          stripAnsi(line)
            .replace(/^[→\s]+/, '')
            .replace(/ ✓.*$/, '')
            .trim(),
        )
        .filter(line => line.startsWith('openai/'));

    expect(rows(claude.id)).toEqual([
      'openai/gpt-6.2-astra',
      'openai/gpt-6.2-astra:fast',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
      'openai/gpt-6.2-sol:ultrafast',
      'openai/gpt-6.2-sol-mini',
    ]);
    expect(rows('openai/gpt-6.2-sol:ultrafast')).toEqual([
      'openai/gpt-6.2-sol:ultrafast',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
      'openai/gpt-6.2-astra',
      'openai/gpt-6.2-astra:fast',
      'openai/gpt-6.2-sol-mini',
    ]);
  });

  it('leaves a model name ending in :fast alone on any provider but OpenAI', () => {
    const acme = (modelName: string) => ({
      id: `acme/${modelName}`,
      provider: 'acme',
      modelName,
      hasApiKey: true,
    });
    const rows = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: [claude, acme('qwen'), acme('qwen:fast'), acme('qwen-max')],
      currentModelId: claude.id,
      onSelect: vi.fn(),
      onCancel: vi.fn(),
    })
      .render(100)
      .map(line => stripAnsi(line).trim())
      .filter(line => line.includes('acme/'));

    // `:fast` is part of the name here, so the rows keep the order they sort in.
    expect(rows).toEqual(['acme/qwen', 'acme/qwen-max', 'acme/qwen:fast']);
  });
});

describe('MastraCode gateway catalog models', () => {
  const customProviderModels: ModelItem[] = ['gemma-4-31b', 'gemma-4-9b'].map(modelName => ({
    id: `mastracode/acme-local/${modelName}`,
    provider: 'mastracode/acme-local',
    modelName,
    hasApiKey: true,
  }));

  function createSelector(catalog: ModelItem[]) {
    const onSelect = vi.fn();
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: catalog,
      onSelect,
      onCancel: vi.fn(),
    });
    const screen = () =>
      selector
        .render(100)
        .map(line => stripAnsi(line))
        .join('\n');
    return { selector, onSelect, screen };
  }

  it('lists and selects a typed custom provider model under its canonical id', () => {
    const { selector, onSelect, screen } = createSelector([...models, ...customProviderModels]);

    const frame = new MenuFrame(selector);

    for (const character of 'acme-local/gemma-4-31b') frame.handleInput(character);

    expect(screen()).not.toContain('Use: acme-local/gemma-4-31b');
    expect(screen()).not.toContain('mastracode/');
    expect(screen()).toContain('→ acme-local/gemma-4-31b');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'acme-local/gemma-4-31b', provider: 'acme-local' }),
    );
  });

  it('keeps the authenticated entry when a canonical id is listed twice', () => {
    const { selector, onSelect } = createSelector([
      { id: 'ollama/llama-4', provider: 'ollama', modelName: 'llama-4', hasApiKey: false },
      { id: 'mastracode/ollama/llama-4', provider: 'mastracode/ollama', modelName: 'llama-4', hasApiKey: true },
    ]);

    const frame = new MenuFrame(selector);

    for (const character of 'ollama/llama-4') frame.handleInput(character);
    selector.handleInput('\r');

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ollama/llama-4', provider: 'ollama', hasApiKey: true }),
    );
  });

  it('saves a typed id that matches no catalog row exactly as typed', () => {
    const { selector, onSelect, screen } = createSelector([...models, ...customProviderModels]);

    const frame = new MenuFrame(selector);

    for (const character of 'acme-local/gemma-5') frame.handleInput(character);

    expect(screen()).toContain('Use: acme-local/gemma-5');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'acme-local/gemma-5' }));
  });
});

describe('model order', () => {
  const netlify = (modelName: string, releaseDate?: string) => ({
    id: `netlify/${modelName}`,
    provider: 'netlify',
    modelName,
    hasApiKey: false,
    apiKeyEnvVar: 'NETLIFY_TOKEN',
    releaseDate,
  });
  const rows = (models: ModelItem[], currentModelId?: string) =>
    new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models,
      currentModelId,
      onSelect: vi.fn(),
      onCancel: vi.fn(),
    })
      .render(100)
      .flatMap(line => stripAnsi(line).match(/[\w-]+\/\S+/) ?? []);

  it("lists each lab's newest models first", () => {
    expect(
      rows([
        netlify('anthropic/claude-fable-5', '2026-06-07'),
        netlify('anthropic/claude-fable-5-2', '2026-11-09'),
        netlify('anthropic/claude-opus-4-5-20251101', '2025-11-24'),
        netlify('anthropic/claude-opus-5-6', '2026-12-21'),
        netlify('openai/gpt-5.4', '2026-03-05'),
        netlify('openai/gpt-6-sol', '2026-05-01'),
      ]),
    ).toEqual([
      'netlify/anthropic/claude-opus-5-6',
      'netlify/anthropic/claude-fable-5-2',
      'netlify/anthropic/claude-fable-5',
      'netlify/anthropic/claude-opus-4-5-20251101',
      'netlify/openai/gpt-6-sol',
      'netlify/openai/gpt-5.4',
    ]);
  });

  it('puts a model too new to have a date at the top of its lab', () => {
    expect(
      rows([
        netlify('anthropic/claude-haiku-5-5', '2026-10-07'),
        netlify('anthropic/claude-opus-5-5', '2026-09-22'),
        netlify('anthropic/claude-opus-5-6'),
        netlify('openai/gpt-6-sol', '2026-09-22'),
      ]),
    ).toEqual([
      'netlify/anthropic/claude-opus-5-6',
      'netlify/anthropic/claude-haiku-5-5',
      'netlify/anthropic/claude-opus-5-5',
      'netlify/openai/gpt-6-sol',
    ]);
  });

  it("puts a family's newest version first when there are no dates", () => {
    expect(
      rows([
        netlify('anthropic/claude-fable-5'),
        netlify('anthropic/claude-fable-5-1'),
        netlify('anthropic/claude-fable-5-2'),
      ]),
    ).toEqual([
      'netlify/anthropic/claude-fable-5-2',
      'netlify/anthropic/claude-fable-5-1',
      'netlify/anthropic/claude-fable-5',
    ]);
  });

  it('still puts the models you use most ahead of newer ones', () => {
    const used = { ...netlify('anthropic/claude-fable-5', '2026-06-07'), useCount: 3 };
    expect(rows([netlify('anthropic/claude-opus-5-6', '2026-12-21'), used])).toEqual([
      'netlify/anthropic/claude-fable-5',
      'netlify/anthropic/claude-opus-5-6',
    ]);
  });

  it.each(['claude-fable-5', 'netlify/anthropic/claude-fable-5'])(
    'given %s typed in full, selects it over a newer model that also matches',
    typed => {
      const onSelect = vi.fn();
      const selector = new ModelSelectorComponent({
        tui: { requestRender: vi.fn() } as unknown as TUI,
        models: [
          netlify('anthropic/claude-fable-5', '2026-06-07'),
          netlify('anthropic/claude-fable-5-2', '2026-11-09'),
        ],
        onSelect,
        onCancel: vi.fn(),
      });
      selector.setFilter(typed);
      selector.handleInput('\r');
      // The catalog's own row, which knows which key the provider needs.
      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'netlify/anthropic/claude-fable-5', releaseDate: '2026-06-07' }),
      );
    },
  );

  it('given an exact id that a router also resells, selects that id, not the router the user picks more often', () => {
    const onSelect = vi.fn();
    const direct = {
      ...netlify('claude-fable-5', '2026-06-07'),
      id: 'anthropic/claude-fable-5',
      provider: 'anthropic',
    };
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: [{ ...netlify('anthropic/claude-fable-5', '2026-06-07'), hasApiKey: true, useCount: 5 }, direct],
      onSelect,
      onCancel: vi.fn(),
    });
    selector.setFilter('anthropic/claude-fable-5');
    expect(selector.render(100).join('\n')).not.toContain('Use: ');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: direct.id, releaseDate: '2026-06-07' }));
  });

  it('leaves deprecated models out, except the one in use', () => {
    const retired = { ...netlify('anthropic/claude-opus-4-5', '2025-11-24'), deprecated: true };
    const current = netlify('anthropic/claude-opus-5-6', '2026-12-21');
    expect(rows([retired, current])).toEqual([current.id]);
    expect(rows([retired, current], retired.id)).toEqual([retired.id, current.id]);
  });

  it('keeps a deprecated model in use listed when an older version saved its id', () => {
    const kimi = (modelName: string, deprecated?: boolean) => ({
      id: `kimi-code-plan-cn/${modelName}`,
      provider: 'kimi-code-plan-cn',
      modelName,
      hasApiKey: true,
      deprecated,
    });
    const models = [kimi('k3', true), kimi('k4')];
    expect(rows(models)).toEqual(['kimi-code-plan-cn/k4']);
    expect(rows(models, 'mastracode/kimi-for-coding/k3')).toEqual(['kimi-code-plan-cn/k3', 'kimi-code-plan-cn/k4']);
  });

  it('given a full id typed in another letter case, selects the listed model', () => {
    const onSelect = vi.fn();
    const selector = new ModelSelectorComponent({
      tui: { requestRender: vi.fn() } as unknown as TUI,
      models: [netlify('anthropic/claude-fable-5', '2026-06-07')],
      onSelect,
      onCancel: vi.fn(),
    });
    selector.setFilter('Netlify/Anthropic/Claude-Fable-5');
    expect(selector.render(100).join('\n')).not.toContain('Use: ');
    selector.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'netlify/anthropic/claude-fable-5' }));
  });

  it.each(['claude-opus-4-5', 'netlify/anthropic/claude-opus-4-5'])(
    'given the deprecated %s typed in full, selects it rather than another match',
    typed => {
      const onSelect = vi.fn();
      const retired = { ...netlify('anthropic/claude-opus-4-5', '2025-11-24'), deprecated: true };
      const selector = new ModelSelectorComponent({
        tui: { requestRender: vi.fn() } as unknown as TUI,
        models: [retired, netlify('anthropic/claude-opus-4-5-turbo', '2026-01-10')],
        onSelect,
        onCancel: vi.fn(),
      });
      selector.setFilter(typed);
      expect(selector.render(100).join('\n')).not.toContain('Use: ');
      selector.handleInput('\r');
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: retired.id, deprecated: true }));
    },
  );
});
