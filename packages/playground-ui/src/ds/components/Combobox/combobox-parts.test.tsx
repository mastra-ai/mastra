// @vitest-environment jsdom
// ComboboxChips observes the field's size to round it once chips wrap.
import '@/test/inert-resize-observer';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Field, FieldLabel } from '../Field';
import {
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxRoot,
  ComboboxSearch,
  ComboboxTrigger,
  ComboboxValue,
} from './combobox-parts';

afterEach(() => {
  cleanup();
});

type Provider = { value: string; label: string };

const openai: Provider = { label: 'OpenAI', value: 'openai' };
const anthropic: Provider = { label: 'Anthropic', value: 'anthropic' };
const google: Provider = { label: 'Google', value: 'google' };
const providers = [openai, anthropic, google];

const groups = [
  { value: 'Hosted', items: [openai, anthropic] },
  { value: 'Cloud', items: [google] },
];

function Items() {
  return (
    <>
      <ComboboxEmpty>No providers found.</ComboboxEmpty>
      <ComboboxList>
        {(item: Provider) => (
          <ComboboxItem key={item.value} value={item}>
            {item.label}
          </ComboboxItem>
        )}
      </ComboboxList>
    </>
  );
}

/** A field you search in, as a form uses it; uncontrolled, starting from `defaultValue`. */
function SearchField({
  disabled,
  defaultValue,
  onValueChange,
}: {
  disabled?: boolean;
  defaultValue?: Provider;
  onValueChange?: (value: Provider | null) => void;
}) {
  return (
    <Field>
      <FieldLabel>Provider</FieldLabel>
      <ComboboxRoot
        items={providers}
        defaultValue={defaultValue}
        onValueChange={onValueChange}
        disabled={disabled}
        autoHighlight
      >
        <ComboboxInput placeholder="Pick provider" />
        <ComboboxContent>
          <Items />
        </ComboboxContent>
      </ComboboxRoot>
    </Field>
  );
}

function ControlledSearchField({ initial }: { initial: Provider }) {
  const [value, setValue] = useState<Provider | null>(initial);
  return (
    <>
      <button type="button" onClick={() => setValue(google)}>
        Use Google
      </button>
      <Field>
        <FieldLabel>Provider</FieldLabel>
        <ComboboxRoot items={providers} value={value} onValueChange={setValue} autoHighlight>
          <ComboboxInput />
          <ComboboxContent>
            <Items />
          </ComboboxContent>
        </ComboboxRoot>
      </Field>
    </>
  );
}

function GroupedField() {
  return (
    <Field>
      <FieldLabel>Provider</FieldLabel>
      <ComboboxRoot items={groups} autoHighlight>
        <ComboboxInput />
        <ComboboxContent>
          <ComboboxEmpty>No providers found.</ComboboxEmpty>
          <ComboboxList>
            {(group: (typeof groups)[number]) => (
              <ComboboxGroup key={group.value} items={group.items}>
                <ComboboxLabel>{group.value}</ComboboxLabel>
                <ComboboxCollection>
                  {(item: Provider) => (
                    <ComboboxItem key={item.value} value={item}>
                      {item.label}
                    </ComboboxItem>
                  )}
                </ComboboxCollection>
              </ComboboxGroup>
            )}
          </ComboboxList>
        </ComboboxContent>
      </ComboboxRoot>
    </Field>
  );
}

function ChipsField({
  initial,
  disabled,
  onValueChange,
}: {
  initial: Provider[];
  disabled?: boolean;
  onValueChange?: (value: Provider[]) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <ComboboxRoot
      multiple
      items={providers}
      value={value}
      disabled={disabled}
      onValueChange={next => {
        setValue(next);
        onValueChange?.(next);
      }}
      autoHighlight
    >
      <ComboboxChips>
        <ComboboxValue>
          {(items: Provider[]) => (
            <>
              {items.map(item => (
                <ComboboxChip key={item.value}>{item.label}</ComboboxChip>
              ))}
              <ComboboxChipsInput aria-label="Providers" />
            </>
          )}
        </ComboboxValue>
      </ComboboxChips>
      <ComboboxContent>
        <Items />
      </ComboboxContent>
    </ComboboxRoot>
  );
}

const models: Provider[] = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'].map(label => ({
  label,
  value: label.toLowerCase(),
}));

/** Every model picked, each chip with a logo. */
function ModelsField({ initial = models, maxLines }: { initial?: Provider[]; maxLines?: number }) {
  const [value, setValue] = useState(initial);
  return (
    <ComboboxRoot multiple items={models} value={value} onValueChange={setValue} autoHighlight>
      <ComboboxChips maxLines={maxLines}>
        <ComboboxValue>
          {(items: Provider[]) => (
            <>
              {items.map(item => (
                <ComboboxChip key={item.value} icon={<svg data-testid={`${item.value}-logo`} />}>
                  {item.label}
                </ComboboxChip>
              ))}
              <ComboboxChipsInput aria-label="Models" />
            </>
          )}
        </ComboboxValue>
      </ComboboxChips>
      <ComboboxContent>
        <Items />
      </ComboboxContent>
    </ComboboxRoot>
  );
}

/**
 * jsdom has no layout. A 250px wide chips area, 100px chips and a 60px "+N more": two chips per line, so eight chips
 * take four lines, past the default three. The observer reports each element once it's observed, as browsers do.
 */
class ReportingResizeObserver implements ResizeObserver {
  static instances = new Set<ReportingResizeObserver>();
  /** Reports a resize to every observer, as after the field's column changes width. */
  static resizeAll() {
    act(() => ReportingResizeObserver.instances.forEach(observer => observer.callback([], observer)));
  }
  constructor(private callback: ResizeObserverCallback) {}
  observe() {
    ReportingResizeObserver.instances.add(this);
    queueMicrotask(() => act(() => this.callback([], this)));
  }
  unobserve() {}
  disconnect() {
    ReportingResizeObserver.instances.delete(this);
  }
}

const isChipsArea = (element: Element) => element.querySelector(':scope > [data-slot=combobox-chip-input]') !== null;

/** Lays the chips out; returns a function that changes the area's width (report it with `resizeAll`). */
function layOutChips({ areaWidth = 250, chipWidth = 100, moreWidth = 60, inputMinWidth = 0, gap = 0 } = {}) {
  let width = areaWidth;
  vi.stubGlobal('ResizeObserver', ReportingResizeObserver);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const isChip = this.getAttribute('data-slot') === 'combobox-chip';
    return new DOMRect(0, 0, isChip ? chipWidth : isChipsArea(this) ? width : moreWidth, 22);
  });
  const getComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => {
    const style = getComputedStyle(element);
    const isInput = element.getAttribute('data-slot') === 'combobox-chip-input';
    return new Proxy(style, {
      get(target, property) {
        if (property === 'minWidth' && isInput) return `${inputMinWidth}px`;
        if (property === 'columnGap' && isChipsArea(element)) return `${gap}px`;
        const value: unknown = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
  return (next: number) => {
    width = next;
  };
}

function CompactPicker({ onValueChange }: { onValueChange?: (value: Provider | null) => void }) {
  return (
    <ComboboxRoot items={providers} defaultValue={openai} onValueChange={onValueChange} autoHighlight>
      <ComboboxTrigger size="icon-md" aria-label="Provider">
        <ComboboxValue />
      </ComboboxTrigger>
      <ComboboxContent>
        <ComboboxSearch placeholder="Search providers" />
        <Items />
      </ComboboxContent>
    </ComboboxRoot>
  );
}

const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Provider' });
const optionNames = () => screen.queryAllByRole('option').map(option => option.textContent);
// While the list is open, Base UI hides everything outside it from assistive tech, the chips included.
const chipNames = () =>
  screen.queryAllByRole('button', { name: /^Remove /, hidden: true }).map(button => button.getAttribute('aria-label'));

describe('Combobox parts', () => {
  describe('when the search is in the field', () => {
    it('focuses the field when its label is clicked', async () => {
      render(<SearchField />);

      await userEvent.click(screen.getByText('Provider'));

      expect(document.activeElement).toBe(field());
    });

    it('opens from the keyboard, filters as you type and selects with Enter', async () => {
      const onValueChange = vi.fn();
      render(<SearchField onValueChange={onValueChange} />);
      const user = userEvent.setup();

      field().focus();
      await user.keyboard('{ArrowDown}');
      await screen.findByRole('option', { name: 'Anthropic' });
      await user.keyboard('goo');
      await waitFor(() => expect(optionNames()).toEqual(['Google']));
      await user.keyboard('{Enter}');

      expect(onValueChange).toHaveBeenCalledWith(google, expect.anything());
      await waitFor(() => expect(field().value).toBe('Google'));
    });

    it('opens from the chevron at the end of the field', async () => {
      render(<SearchField />);

      // Inside a Field, Base UI names the chevron after the field's label too.
      await userEvent.click(screen.getByRole('button', { name: 'Provider' }));

      expect(await screen.findByRole('option', { name: 'OpenAI' })).toBeTruthy();
    });

    it('closes with Escape and keeps the value and focus', async () => {
      render(<SearchField defaultValue={openai} />);
      const user = userEvent.setup();

      await user.click(field());
      await screen.findAllByRole('option');
      await user.keyboard('{Escape}');

      await waitFor(() => expect(screen.queryByRole('option')).toBeNull());
      expect(document.activeElement).toBe(field());
      expect(field().value).toBe('OpenAI');
    });

    it('says so when the search matches nothing', async () => {
      render(<SearchField />);

      await userEvent.type(field(), 'zzz');

      expect(await screen.findByText('No providers found.')).toBeTruthy();
      expect(screen.queryByRole('option')).toBeNull();
    });

    it('puts the caret at the end of the value on focus instead of selecting it', async () => {
      render(<SearchField defaultValue={anthropic} />);

      await userEvent.click(field());

      await waitFor(() => expect(field().selectionStart).toBe('Anthropic'.length));
      expect(field().selectionEnd).toBe('Anthropic'.length);
    });
  });

  describe('when an item never shows as picked', () => {
    it('leaves out the check that a picked item shows', async () => {
      render(
        <ComboboxRoot items={providers} defaultValue={openai} defaultOpen>
          <ComboboxInput placeholder="Pick provider" />
          <ComboboxContent>
            <ComboboxList>
              {(item: Provider) => (
                <ComboboxItem key={item.value} value={item} indicator={item !== openai}>
                  {item.label}
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </ComboboxRoot>,
      );

      const picked = await screen.findByRole('option', { name: 'OpenAI' });
      expect(picked.getAttribute('aria-selected')).toBe('true');
      expect(picked.querySelector('svg')).toBeNull();
    });
  });

  describe('when the root is uncontrolled', () => {
    it('starts from defaultValue and keeps the pick', async () => {
      render(<SearchField defaultValue={openai} />);
      const user = userEvent.setup();

      expect(field().value).toBe('OpenAI');
      await user.click(field());
      await user.click(await screen.findByRole('option', { name: 'Anthropic' }));

      await waitFor(() => expect(field().value).toBe('Anthropic'));
    });
  });

  describe('when the root is controlled', () => {
    it('follows the value its owner sets', async () => {
      render(<ControlledSearchField initial={openai} />);

      await userEvent.click(screen.getByRole('button', { name: 'Use Google' }));

      await waitFor(() => expect(field().value).toBe('Google'));
    });
  });

  describe('when items are grouped', () => {
    it('lists each group under its label', async () => {
      render(<GroupedField />);

      await userEvent.click(field());

      const hosted = await screen.findByRole('group', { name: 'Hosted' });
      const cloud = screen.getByRole('group', { name: 'Cloud' });
      expect(
        within(hosted)
          .getAllByRole('option')
          .map(option => option.textContent),
      ).toEqual(['OpenAI', 'Anthropic']);
      expect(
        within(cloud)
          .getAllByRole('option')
          .map(option => option.textContent),
      ).toEqual(['Google']);
    });

    it('drops a group whose items the search filters out', async () => {
      render(<GroupedField />);
      const user = userEvent.setup();

      await user.click(field());
      await user.keyboard('goo');

      await waitFor(() => expect(screen.queryByRole('group', { name: 'Hosted' })).toBeNull());
      expect(screen.getByRole('group', { name: 'Cloud' })).toBeTruthy();
      expect(optionNames()).toEqual(['Google']);
    });
  });

  describe('when the field shows chips', () => {
    const chipsInput = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Providers' });

    it('adds a chip for each pick', async () => {
      const onValueChange = vi.fn();
      render(<ChipsField initial={[openai]} onValueChange={onValueChange} />);
      const user = userEvent.setup();

      await user.type(chipsInput(), 'anth');
      await screen.findByRole('option', { name: 'Anthropic' });
      await user.keyboard('{Enter}');

      expect(onValueChange).toHaveBeenLastCalledWith([openai, anthropic]);
      expect(chipNames()).toEqual(['Remove OpenAI', 'Remove Anthropic']);
    });

    it('clears the search after a pick, so Backspace then removes the last chip', async () => {
      render(<ChipsField initial={[openai]} />);
      const user = userEvent.setup();

      await user.type(chipsInput(), 'anth');
      await screen.findByRole('option', { name: 'Anthropic' });
      await user.keyboard('{Enter}');
      await waitFor(() => expect(chipsInput().value).toBe(''));
      await user.keyboard('{Backspace}');

      expect(chipNames()).toEqual(['Remove OpenAI']);
    });

    it('removes a chip with its ×', async () => {
      const onValueChange = vi.fn();
      render(<ChipsField initial={[openai, google]} onValueChange={onValueChange} />);

      await userEvent.click(screen.getByRole('button', { name: 'Remove OpenAI' }));

      expect(onValueChange).toHaveBeenLastCalledWith([google]);
    });

    it('keeps its chips while disabled', async () => {
      render(<ChipsField initial={[openai]} disabled />);

      await userEvent.click(screen.getByRole('button', { name: 'Remove OpenAI' }));

      expect(chipNames()).toEqual(['Remove OpenAI']);
      expect(chipsInput().disabled).toBe(true);
    });
  });

  describe('when chips pass the line limit', () => {
    beforeEach(() => layOutChips());
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    const modelsInput = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Models' });
    const more = () => screen.getByRole('button', { name: /^Show \d+ more$/, hidden: true });
    // Folded chips are inert: out of reach for pointer, keyboard and assistive tech.
    const shownChips = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-slot=combobox-chip]'))
        .filter(chip => !chip.inert)
        .map(chip => chip.textContent);

    it('folds the chips past three lines into "+N more", named for what it does', async () => {
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });

      // Three lines: two chips, two chips, then one chip with "+3 more" and the input after it.
      expect(shownChips()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']);
      expect(more().textContent).toContain('+3 more');
      expect(screen.getByRole('button', { name: 'Show 3 more' })).toBe(more());
    });

    it('shows every chip while they fit', async () => {
      render(<ModelsField initial={models.slice(0, 4)} />);
      await act(async () => {});

      expect(shownChips()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);
      expect(screen.queryByRole('button', { name: /more$/ })).toBeNull();
    });

    it('recounts when a chip is removed', async () => {
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });

      await userEvent.click(screen.getByRole('button', { name: 'Remove Alpha' }));

      await waitFor(() => expect(more().textContent).toContain('+2 more'));
      expect(shownChips()).toEqual(['Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot']);
    });

    it('opens the list from "+N more"', async () => {
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });

      await userEvent.click(more());

      expect(await screen.findByRole('listbox')).toBeTruthy();
      expect(document.activeElement).toBe(modelsInput());
    });

    it('skips the folded chips with the arrow keys', async () => {
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });
      const user = userEvent.setup();

      await user.click(modelsInput());
      await user.keyboard('{Escape}{ArrowLeft}');
      // The last chip shown, not the last chip picked.
      expect(document.activeElement?.textContent).toBe('Echo');

      await user.keyboard('{ArrowLeft}');
      expect(document.activeElement?.textContent).toBe('Delta');

      await user.keyboard('{ArrowRight}{ArrowRight}');
      expect(document.activeElement).toBe(modelsInput());
    });

    it('wraps a chip that overflows the line by a fraction of a pixel', async () => {
      // Two 124.9px chips need 249.8px; a 249.6px line (rounded up to 250 by `clientWidth`) can't take them.
      vi.restoreAllMocks();
      layOutChips({ areaWidth: 249.6, chipWidth: 124.9 });
      render(<ModelsField />);

      await screen.findByRole('button', { name: 'Show 5 more' });
      expect(shownChips()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    });

    it('shortens "+N more" to "+N" when the field is too narrow for it and the input', async () => {
      // A 61px line, and "+8 more" alone takes 68px: the input would wrap below it.
      vi.restoreAllMocks();
      layOutChips({ areaWidth: 61, moreWidth: 68 });
      render(<ModelsField maxLines={1} />);

      const more = await screen.findByRole('button', { name: 'Show 8 more' });
      // "+8", then the screen reader name.
      expect(more.textContent).toBe('+8Show 8 more');
      expect(shownChips()).toEqual([]);

      await userEvent.click(more);
      expect(await screen.findByRole('listbox')).toBeTruthy();
    });

    it('reserves the input and gap beside "+N more" before shortening it', async () => {
      // "+8 more" 68px, then a 3px gap and the input's 48px minimum: 119px. One line, every chip folded.
      vi.restoreAllMocks();
      layOutChips({ areaWidth: 117, moreWidth: 68, inputMinWidth: 48, gap: 3 });
      const { unmount } = render(<ModelsField maxLines={1} />);
      expect((await screen.findByRole('button', { name: 'Show 8 more' })).textContent).toBe('+8Show 8 more');
      unmount();

      vi.restoreAllMocks();
      layOutChips({ areaWidth: 119, moreWidth: 68, inputMinWidth: 48, gap: 3 });
      render(<ModelsField maxLines={1} />);
      expect((await screen.findByRole('button', { name: 'Show 8 more' })).textContent).toBe('+8 moreShow 8 more');
    });

    it('moves focus to the last chip shown when a resize folds the focused chip', async () => {
      vi.restoreAllMocks();
      const resizeArea = layOutChips();
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });
      const user = userEvent.setup();
      await user.click(modelsInput());
      await user.keyboard('{Escape}{ArrowLeft}');
      expect(document.activeElement?.textContent).toBe('Echo');

      // 150px: one chip per line, so only Alpha and Bravo stay.
      resizeArea(150);
      ReportingResizeObserver.resizeAll();

      expect(shownChips()).toEqual(['Alpha', 'Bravo']);
      expect(document.activeElement?.textContent).toBe('Bravo');
    });

    it('leaves Shift+ArrowLeft to the search text', async () => {
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });
      const user = userEvent.setup();

      await user.click(modelsInput());
      await user.keyboard('{Escape}{Shift>}{ArrowLeft}{/Shift}');

      expect(document.activeElement).toBe(modelsInput());
    });

    it('moves focus to the chip that takes its place when Backspace removes the last chip shown', async () => {
      render(<ModelsField />);
      await screen.findByRole('button', { name: 'Show 3 more' });
      const user = userEvent.setup();

      await user.click(modelsInput());
      await user.keyboard('{Escape}{ArrowLeft}{Backspace}');

      await waitFor(() => expect(document.activeElement?.textContent).toBe('Foxtrot'));
      expect(more().textContent).toContain('+2 more');
      expect(screen.queryByRole('button', { name: 'Remove Echo', hidden: true })).toBeNull();
    });

    it("shows each chip's icon inside the chip, keeping the label and the × name", () => {
      render(<ModelsField initial={models.slice(0, 1)} />);

      const chip = screen.getByTestId('alpha-logo').closest('[data-slot=combobox-chip]');
      expect(chip?.textContent).toBe('Alpha');
      expect(screen.getByRole('button', { name: 'Remove Alpha' })).toBeTruthy();
    });
  });

  describe('when the field is disabled', () => {
    it('does not open', async () => {
      render(<SearchField disabled />);

      await userEvent.click(field());

      expect(field().disabled).toBe(true);
      expect(screen.queryByRole('option')).toBeNull();
    });
  });

  describe('when a compact trigger keeps the search in the popup', () => {
    const trigger = () => screen.getByRole('combobox', { name: 'Provider' });

    it('keeps the value for assistive tech on an icon trigger', () => {
      render(<CompactPicker />);

      expect(trigger().textContent).toContain('OpenAI');
    });

    it('filters as you type and selects with Enter', async () => {
      const onValueChange = vi.fn();
      render(<CompactPicker onValueChange={onValueChange} />);
      const user = userEvent.setup();

      await user.click(trigger());
      const search = await screen.findByPlaceholderText('Search providers');
      await waitFor(() => expect(document.activeElement).toBe(search));
      await user.keyboard('anth');
      await waitFor(() => expect(optionNames()).toEqual(['Anthropic']));
      await user.keyboard('{Enter}');

      expect(onValueChange).toHaveBeenCalledWith(anthropic, expect.anything());
    });

    it('closes with Escape', async () => {
      render(<CompactPicker />);
      const user = userEvent.setup();

      await user.click(trigger());
      await screen.findAllByRole('option');
      await user.keyboard('{Escape}');

      await waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    });
  });
});
