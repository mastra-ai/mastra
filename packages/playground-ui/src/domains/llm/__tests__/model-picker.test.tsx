// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Field, FieldLabel } from '../../../ds/components/Field';
import { ModelPicker } from '../model-picker';
import type { ModelPickerProps } from '../model-picker';
import type { ModelPickerProvider, ModelPickerValue } from '../model-picker-types';

const gateway: ModelPickerProvider = {
  id: 'mastra',
  name: 'Mastra Gateway',
  models: [
    { id: 'anthropic/claude-opus-4-7', releaseDate: '2026-04-16' },
    { id: 'anthropic/claude-opus-4-6', releaseDate: '2026-02-05' },
    { id: 'anthropic/claude-sonnet-4-6', releaseDate: '2026-02-17' },
    { id: '~anthropic/claude-opus-latest' },
    { id: 'openai/gpt-5-mini', releaseDate: '2025-08-07' },
    { id: 'openai/gpt-6-sol', releaseDate: '2026-05-01' },
    { id: 'acme/widget-1', releaseDate: '2026-01-01' },
    { id: 'anthropic/claude-opus-4-1', releaseDate: '2025-08-05' },
    { id: 'anthropic/claude-opus-4', releaseDate: '2025-05-22' },
    { id: 'anthropic/claude-sonnet-4', releaseDate: '2025-05-22' },
    { id: 'openai/gpt-4.1', releaseDate: '2025-04-14' },
    { id: 'openai/gpt-4o', releaseDate: '2024-05-13' },
    { id: 'acme/widget-2', releaseDate: '2025-06-01' },
    { id: 'acme/widget-3', releaseDate: '2025-01-01' },
  ],
};
const openai: ModelPickerProvider = {
  id: 'openai',
  name: 'OpenAI',
  models: [
    { id: 'gpt-6-sol', releaseDate: '2026-05-01' },
    { id: 'gpt-5', releaseDate: '2025-08-07' },
  ],
};
const anthropic: ModelPickerProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  connected: false,
  models: [{ id: 'claude-sonnet-4-6', releaseDate: '2026-02-17' }],
};

const picked: ModelPickerValue = { provider: 'mastra', model: 'anthropic/claude-sonnet-4-6' };

function openPicker(
  providers: ModelPickerProvider[],
  props: Partial<ModelPickerProps> = {},
  { trigger = /Claude Sonnet 4\.6/ }: { trigger?: RegExp | string } = {},
) {
  render(<ModelPicker providers={providers} value={picked} onValueChange={() => {}} {...props} />);
  fireEvent.click(screen.getByRole('button', { name: trigger }));
  return screen.getByRole('listbox');
}

const optionNames = (list: HTMLElement) =>
  within(list)
    .getAllByRole('option')
    .map(option => option.querySelector('.truncate')?.textContent ?? option.textContent);

const groupHeadings = (list: HTMLElement) =>
  [...list.querySelectorAll('[cmdk-group-heading]')].map(heading => heading.textContent);

describe('ModelPicker', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView ??= () => {};
    // cmdk measures its list.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('given trigger children, names the trigger by them rather than by the model', () => {
    render(
      <ModelPicker providers={[gateway]} value={picked} onValueChange={() => {}}>
        Change model
      </ModelPicker>,
    );

    expect(screen.getByRole('button', { name: 'Change model' })).toBeTruthy();
  });

  it("lists each lab's featured models, the newest of each family, and the rest behind one row", () => {
    const list = openPicker([gateway]);

    expect(groupHeadings(list)).toEqual(['Anthropic', 'OpenAI']);
    expect(optionNames(list)).toEqual(['Claude Opus 4.7', 'Claude Sonnet 4.6', 'GPT-6 Sol', 'Show all 13 models']);

    fireEvent.click(within(list).getByRole('option', { name: 'Show all 13 models' }));

    expect(groupHeadings(list)).toEqual(['Anthropic', 'OpenAI', 'More from Anthropic', 'More from OpenAI', 'Acme']);
    expect(optionNames(list).slice(4)).toEqual([
      'Claude Opus 4.6',
      'Claude Opus 4.1',
      'Claude Opus 4',
      'Claude Sonnet 4',
      'GPT-5 Mini',
      'GPT-4.1',
      'GPT-4o',
      'Widget 1',
      'Widget 2',
      'Widget 3',
    ]);
    expect(within(list).getByRole('option', { name: 'Show fewer' })).toBeTruthy();
  });

  it("keeps the same list whatever is picked, with a pick that isn't featured behind the last row", () => {
    const list = openPicker(
      [gateway],
      { value: { provider: 'mastra', model: 'openai/gpt-5-mini' } },
      { trigger: /GPT-5 Mini/ },
    );

    expect(optionNames(list)).toEqual(['Claude Opus 4.7', 'Claude Sonnet 4.6', 'GPT-6 Sol', 'Show all 13 models']);
    fireEvent.click(within(list).getByRole('option', { name: 'Show all 13 models' }));
    expect(within(list).getByRole('option', { name: 'GPT-5 Mini' }).getAttribute('aria-current')).toBe('true');
  });

  describe('given models without a release date', () => {
    const router = (models: ModelPickerProvider['models']): ModelPickerProvider => ({ ...gateway, models });
    // Enough other models that the list folds away what isn't featured.
    const others = Array.from({ length: 12 }, (_, index) => ({
      id: `acme/widget-${index}`,
      releaseDate: '2024-01-01',
    }));
    const undated = (...ids: string[]) => ids.map(id => ({ id }));
    const open = (models: ModelPickerProvider['models']) =>
      openPicker([router([...models, ...others])], { value: undefined }, { trigger: /Select model/ });

    it('features the newest version of each family, not the first by name', () => {
      const list = open(
        undated(
          'anthropic/claude-opus-4.1',
          'anthropic/claude-opus-5.5',
          'anthropic/claude-opus-5.6',
          'anthropic/claude-sonnet-4.5',
          'anthropic/claude-sonnet-5',
          'openai/gpt-6-astra',
          'openai/gpt-6.3-astra',
          'openai/gpt-5.6-sol',
          'openai/gpt-6.2-sol',
        ),
      );

      expect(optionNames(list).slice(0, 4)).toEqual([
        'Claude Opus 5.6',
        'Claude Sonnet 5',
        'GPT-6.3 Astra',
        'GPT-6.2 Sol',
      ]);
    });

    it('features a release newer than the ones it has dates for, and not an older one', () => {
      const list = open([
        { id: 'anthropic/claude-opus-5.5', releaseDate: '2026-09-22' },
        { id: 'anthropic/claude-sonnet-5.5', releaseDate: '2026-09-28' },
        ...undated('anthropic/claude-opus-5.6', 'anthropic/claude-sonnet-4.5'),
      ]);

      expect(optionNames(list).slice(0, 2)).toEqual(['Claude Opus 5.6', 'Claude Sonnet 5.5']);
    });

    // Real ids: Grok 4.20 came out before Grok 4.3, and `0905` is the date of a Kimi K2 snapshot.
    it.each([
      { newest: 'Grok 4.7', ids: ['x-ai/grok-4.20', 'x-ai/grok-4.3', 'x-ai/grok-4.7'] },
      { newest: 'Kimi K2.6', ids: ['moonshotai/kimi-k2-0905', 'moonshotai/kimi-k2.5', 'moonshotai/kimi-k2.6'] },
      { newest: 'Kimi K3.1 Pro', ids: ['moonshotai/kimi-k2.6', 'moonshotai/kimi-k3', 'moonshotai/kimi-k3.1-pro'] },
      // The gateway serves Qwen under its maker's name too.
      { newest: 'Qwen4 Max', ids: ['qwen/qwen3.7-max', 'alibaba/qwen3.8-max', 'alibaba/qwen4-max'] },
    ])('features $newest out of $ids', ({ newest, ids }) => {
      expect(optionNames(open(undated(...ids)))[0]).toBe(newest);
    });

    it('lists the rest of a family newest version first', () => {
      const list = open(
        undated('anthropic/claude-opus-4', 'anthropic/claude-opus-4.1', 'anthropic/claude-opus-5', 'openai/gpt-6-sol'),
      );
      fireEvent.click(within(list).getByRole('option', { name: /^Show all/ }));

      expect(optionNames(list).slice(3, 5)).toEqual(['Claude Opus 4.1', 'Claude Opus 4']);
    });
  });

  it('given a featured lab with none of its families, features its newest few so it stays in the list', () => {
    const list = openPicker([gateway], {
      featured: { anthropic: [/^claude-opus-[\d-]+$/], openai: [/^gpt-[\d-]+-astra$/] },
    });

    expect(groupHeadings(list)).toEqual(['Anthropic', 'OpenAI']);
    expect(optionNames(list)).toEqual(['Claude Opus 4.7', 'GPT-6 Sol', 'GPT-5 Mini', 'GPT-4.1', 'Show all 13 models']);
  });

  it('given little to fold away, lists everything with no "Show all" row', () => {
    const small = { ...gateway, models: gateway.models.slice(0, 7) };
    const list = openPicker([small]);

    expect(within(list).queryByRole('option', { name: /^Show all/ })).toBeNull();
    expect(groupHeadings(list)).toEqual(['Anthropic', 'OpenAI', 'Acme']);
    expect(optionNames(list)).toEqual([
      'Claude Opus 4.7',
      'Claude Sonnet 4.6',
      'Claude Opus 4.6',
      'GPT-6 Sol',
      'GPT-5 Mini',
      'Widget 1',
    ]);
  });

  it('given a provider of one lab, lists all its models with no heading or "Show all", featured families first', () => {
    const direct: ModelPickerProvider = {
      id: 'anthropic',
      name: 'Anthropic',
      models: [
        { id: 'claude-3-5-sonnet', releaseDate: '2024-10-22' },
        { id: 'claude-opus-4-1', releaseDate: '2025-08-05' },
        { id: 'claude-sonnet-4-6', releaseDate: '2026-02-17' },
        { id: 'claude-opus-4-7', releaseDate: '2026-04-16' },
        { id: '~claude-opus-latest' },
        ...Array.from({ length: 12 }, (_, index) => ({ id: `claude-legacy-${index}`, releaseDate: '2024-01-01' })),
      ],
    };
    const list = openPicker([direct], { value: { provider: 'anthropic', model: 'claude-sonnet-4-6' } });

    expect(groupHeadings(list)).toEqual([]);
    expect(within(list).queryByRole('option', { name: /^Show all/ })).toBeNull();
    const names = optionNames(list);
    expect(names).toHaveLength(16);
    expect(names.slice(0, 4)).toEqual(['Claude Opus 4.7', 'Claude Sonnet 4.6', 'Claude Opus 4.1', 'Claude 3.5 Sonnet']);
    expect(names).not.toContain('Claude Opus Latest');
  });

  it('given a small list, keeps featured families in their order within each lab', () => {
    const small = {
      ...gateway,
      models: [
        { id: 'anthropic/claude-opus-4-1', releaseDate: '2025-08-05' },
        { id: 'anthropic/claude-sonnet-4-6', releaseDate: '2026-02-17' },
        { id: 'openai/gpt-6-sol', releaseDate: '2026-05-01' },
      ],
    };
    const list = openPicker([small]);

    expect(optionNames(list)).toEqual(['Claude Opus 4.1', 'Claude Sonnet 4.6', 'GPT-6 Sol']);
  });

  it("doesn't count a picked alias toward folding the list", () => {
    const twelve = { ...gateway, models: gateway.models.filter(model => model.id !== 'acme/widget-3') };
    const alias = { provider: 'mastra', model: '~anthropic/claude-opus-latest' };
    const list = openPicker([twelve], { value: alias }, { trigger: /Claude Opus Latest/ });

    expect(within(list).queryByRole('option', { name: /^Show all/ })).toBeNull();
    expect(optionNames(list)).toContain('Claude Opus Latest');
  });

  it('shows the id each model is saved as, without the alias mark', () => {
    const list = openPicker([gateway]);

    expect(within(list).getByRole('option', { name: /Claude Opus 4\.7/ }).textContent).toContain(
      'anthropic/claude-opus-4-7',
    );
  });

  it('lists a `latest` alias only while it is the picked model', () => {
    const alias = { provider: 'mastra', model: '~anthropic/claude-opus-latest' };
    const list = openPicker([gateway], { value: alias }, { trigger: /Claude Opus Latest/ });
    fireEvent.click(within(list).getByRole('option', { name: /^Show all/ }));

    expect(within(list).getByRole('option', { name: 'Claude Opus Latest' }).getAttribute('aria-current')).toBe('true');
    cleanup();

    const unpicked = openPicker([gateway]);
    fireEvent.click(within(unpicked).getByRole('option', { name: /^Show all/ }));
    expect(optionNames(unpicked)).not.toContain('Claude Opus Latest');
  });

  describe('given a deprecated model', () => {
    const retiring = {
      ...gateway,
      models: gateway.models.map(model =>
        model.id === 'anthropic/claude-opus-4-1' ? { ...model, deprecated: true } : model,
      ),
    };
    const opus41 = { provider: 'mastra', model: 'anthropic/claude-opus-4-1' };

    it('keeps it out of the list, the count and search', () => {
      const list = openPicker([retiring]);
      // One fewer than the full list, which is then short enough to show whole.
      expect(within(list).queryByRole('option', { name: /^Show all/ })).toBeNull();
      expect(optionNames(list)).toContain('Claude Opus 4.6');
      expect(optionNames(list)).not.toContain('Claude Opus 4.1');

      fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'opus 4' } });
      expect(optionNames(list)).toContain('Claude Opus 4.7');
      expect(optionNames(list)).not.toContain('Claude Opus 4.1');
    });

    it.each([
      { when: 'it is the picked model', props: { value: opus41 }, trigger: /Claude Opus 4\.1/ },
      { when: 'it is the default', props: { defaultModel: opus41 }, trigger: undefined },
    ])('still lists it while $when', ({ props, trigger }) => {
      const list = openPicker([retiring], props, trigger && { trigger });
      fireEvent.click(within(list).getByRole('option', { name: 'Show all 13 models' }));

      expect(within(list).getByRole('option', { name: /Claude Opus 4\.1/ })).toBeTruthy();
    });
  });

  it('given a host order, features its models instead', () => {
    const list = openPicker([gateway], { featured: { openai: [/^gpt-5-mini$/] } });

    expect(groupHeadings(list)).toEqual(['OpenAI']);
    expect(optionNames(list)).toEqual(['GPT-5 Mini', 'Show all 13 models']);
  });

  it('given nothing featured, lists every model by lab', () => {
    const list = openPicker([gateway], { featured: {} });

    expect(within(list).queryByRole('option', { name: /^Show all/ })).toBeNull();
    expect(optionNames(list)).toHaveLength(13);
  });

  it('searches the provider in view, an exact id first, and starts fresh the next time it opens', () => {
    const list = openPicker([gateway]);
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'opus' } });

    expect(optionNames(list)).toEqual(['Claude Opus 4.7', 'Claude Opus 4.6', 'Claude Opus 4.1', 'Claude Opus 4']);

    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'claude-opus-4-6' } });
    expect(optionNames(list)[0]).toBe('Claude Opus 4.6');

    fireEvent.keyDown(screen.getByPlaceholderText('Search models'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/ }));
    expect((screen.getByPlaceholderText('Search models') as HTMLInputElement).value).toBe('');
  });

  it('puts the exact path a row shows first, ahead of newer models that match part of it', () => {
    const many = {
      ...openai,
      models: [
        { id: 'gpt-5', releaseDate: '2025-08-07' },
        ...Array.from({ length: 60 }, (_, index) => ({ id: `gpt-5-variant-${index}`, releaseDate: '2026-01-01' })),
      ],
    };
    const list = openPicker([many], { value: { provider: 'openai', model: 'gpt-5' } }, { trigger: /GPT-5/ });
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'openai/gpt-5' } });

    expect(optionNames(list)[0]).toBe('GPT-5');
  });

  it('finds a row by the exact path it shows, even with a provider id the lab lacks', () => {
    const codex: ModelPickerProvider = {
      id: 'openai-codex',
      name: 'OpenAI',
      models: [{ id: 'gpt-5.5' }, { id: 'gpt-5' }],
    };
    const list = openPicker([codex], { value: { provider: 'openai-codex', model: 'gpt-5' } }, { trigger: /GPT-5/ });
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'openai-codex/gpt-5.5' } });

    expect(optionNames(list)).toEqual(['GPT-5.5']);
  });

  it('given the provider in view leaves the list while open, shows one still listed', () => {
    const props = { value: picked, onValueChange: () => {} };
    const { rerender } = render(<ModelPicker providers={[gateway, openai]} {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/ }));
    fireEvent.click(screen.getByRole('button', { name: /Provider.*Mastra Gateway/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /OpenAI/ }));

    rerender(<ModelPicker providers={[gateway]} {...props} />);

    expect(screen.getByText('Provider').parentElement?.textContent).toContain('Mastra Gateway');
    expect(optionNames(screen.getByRole('listbox'))).toContain('Claude Opus 4.7');
  });

  it("opens on the picked model's provider and picks on the provider in view", () => {
    const onValueChange = vi.fn();
    const list = openPicker([openai, gateway], { onValueChange });

    expect(screen.getByRole('button', { name: /Provider.*Mastra Gateway/ })).toBeTruthy();
    fireEvent.click(within(list).getByRole('option', { name: /GPT-6 Sol/ }));

    expect(onValueChange).toHaveBeenCalledWith({ provider: 'mastra', model: 'openai/gpt-6-sol' });
  });

  it('switches provider from the menu under the list: Mastra Gateway first, then the ones with a key', () => {
    const onValueChange = vi.fn();
    openPicker([anthropic, openai, gateway], { onValueChange });

    fireEvent.click(screen.getByRole('button', { name: /Provider.*Mastra Gateway/ }));
    const items = screen.getAllByRole('menuitem');
    expect(items.map(item => item.textContent)).toEqual(['Mastra Gateway', 'OpenAI', 'AnthropicNeeds a key']);

    fireEvent.click(screen.getByRole('menuitem', { name: /OpenAI/ }));
    const list = screen.getByRole('listbox');
    // Two models: nothing to fold away.
    expect(optionNames(list)).toEqual(['GPT-6 Sol', 'GPT-5']);

    fireEvent.click(within(list).getByRole('option', { name: /GPT-6 Sol/ }));
    expect(onValueChange).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-6-sol' });
  });

  it('given one provider, names it under the list with no menu', () => {
    openPicker([gateway]);

    expect(screen.queryByRole('button', { name: /Provider/ })).toBeNull();
    expect(screen.getByText('Provider').parentElement?.textContent).toContain('Mastra Gateway');
  });

  it('keeps the connect link beside search, and marks the default model', () => {
    const list = openPicker([gateway], {
      defaultModel: { provider: 'mastra', model: 'anthropic/claude-opus-4-7' },
      addProvider: { label: 'Connect a provider', render: <a href="#connect" /> },
    });

    const search = screen.getByPlaceholderText('Search models');
    const connect = screen.getByRole('link', { name: 'Connect a provider' });
    expect(search.parentElement?.contains(connect)).toBe(true);
    expect(within(list).getByRole('option', { name: /Claude Opus 4\.7/ }).textContent).toContain('Default');
  });

  it('given a reset, offers it and closes the picker once it runs', () => {
    const onClick = vi.fn();
    const list = openPicker([gateway], { reset: { label: 'Reset to your default', onClick } });

    fireEvent.click(within(list).getByRole('option', { name: 'Reset to your default' }));

    expect(onClick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  describe('notices', () => {
    const blocked: ModelPickerProvider = {
      ...gateway,
      connected: false,
      notice: { message: 'No API key', action: <a href="#guide">How to set it up?</a> },
    };

    it("given the picked model can't run, says so on the trigger and under the list, with its fix", () => {
      openPicker([blocked, openai]);

      expect(screen.getByRole('button', { name: 'Model: Claude Sonnet 4.6', description: "Can't run" })).toBeTruthy();
      const status = screen.getByRole('status');
      expect(status.textContent).toContain('No API key');

      fireEvent.click(within(status).getByRole('link', { name: 'How to set it up?' }));
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it("given its own label, still says the picked model can't run", () => {
      render(<ModelPicker aria-label="Model" providers={[blocked]} value={picked} onValueChange={() => {}} />);

      expect(screen.getByRole('button', { name: 'Model', description: "Can't run" })).toBeTruthy();
    });

    it('given a provider that runs, shows no notice', () => {
      openPicker([gateway, openai]);

      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByRole('button', { description: "Can't run" })).toBeNull();
    });
  });

  it('opens the same list from a full-width field trigger', () => {
    const onValueChange = vi.fn();
    render(
      <ModelPicker
        appearance="field"
        aria-label="Model"
        providers={[gateway]}
        value={picked}
        onValueChange={onValueChange}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Model' });
    expect(trigger.getAttribute('data-variant')).toBeNull();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /GPT-6 Sol/ }));

    expect(onValueChange).toHaveBeenCalledWith({ provider: 'mastra', model: 'openai/gpt-6-sol' });
  });

  it('keeps the field look and explains itself when models are unavailable', () => {
    render(
      <ModelPicker
        appearance="field"
        aria-label="Model"
        providers={[gateway]}
        value={picked}
        onValueChange={() => {}}
        unavailableReason="Couldn’t load models."
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Model. Couldn’t load models.' });
    expect(trigger.getAttribute('tabindex')).toBe('0');
    expect(trigger.querySelector('button[data-variant]')).toBeNull();
  });
});

describe('a model picker in a required field', () => {
  const renderInField = (value?: ModelPickerProps['value'], required = true) =>
    render(
      <Field>
        <FieldLabel required={required}>Model</FieldLabel>
        <ModelPicker appearance="field" providers={[anthropic, openai]} value={value} onValueChange={() => {}} />
      </Field>,
    );

  it('says the field is required while nothing is picked', () => {
    renderInField();

    expect(screen.getByRole('button', { name: /Select model/, description: '(required)' })).toBeTruthy();
  });

  it('still says it once a model is picked', () => {
    renderInField({ provider: 'anthropic', model: 'claude-sonnet-4-6' });

    expect(screen.getByRole('button', { name: /^Model:/, description: '(required)' })).toBeTruthy();
  });

  it('adds nothing when the field is optional', () => {
    renderInField(undefined, false);

    expect(screen.getByRole('button', { name: /Select model/ }).getAttribute('aria-describedby')).toBeNull();
  });
});
