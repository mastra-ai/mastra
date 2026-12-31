// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TRACE_COLUMN_PREFERENCES, TRACE_COLUMN_CATALOGS } from '../../trace-list-columns';
import type { TraceColumnPreferences } from '../../trace-list-columns';
import { TraceColumnsMenu } from '../trace-columns-menu';

const CATALOG = TRACE_COLUMN_CATALOGS.traces;
const NO_KEYS: readonly string[] = [];
const onChange = vi.fn<(next: TraceColumnPreferences) => void>();
/** The selection the menu handed back last. */
const lastSelection = () => onChange.mock.lastCall?.[0];

type MenuProps = {
  value?: TraceColumnPreferences;
  usageDisabledReason?: string;
  metadataKeys?: readonly string[];
};

/** The traces list's picker, composed from its sections as a host does. */
function Menu({ value = DEFAULT_TRACE_COLUMN_PREFERENCES, usageDisabledReason, metadataKeys = NO_KEYS }: MenuProps) {
  return (
    <TraceColumnsMenu
      value={value}
      onChange={onChange}
      dialog={<TraceColumnsMenu.MetadataDialog keys={metadataKeys} />}
    >
      <TraceColumnsMenu.Standard columns={CATALOG.standardColumns} />
      <TraceColumnsMenu.Usage disabledReason={usageDisabledReason} />
      <TraceColumnsMenu.Custom />
      <TraceColumnsMenu.Metadata canAdd />
      <TraceColumnsMenu.Reset defaults={CATALOG.defaults} />
    </TraceColumnsMenu>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TraceColumnsMenu', () => {
  describe('when it renders', () => {
    it('shows an icon-only trigger named Columns', () => {
      render(<Menu />);

      const trigger = screen.getByRole('button', { name: 'Columns' });
      expect(trigger.textContent).toBe('');
    });

    it('explains the trigger in a tooltip on hover', async () => {
      render(<Menu />);

      await userEvent.hover(screen.getByRole('button', { name: 'Columns' }));

      expect((await screen.findByRole('tooltip')).textContent).toBe('Columns');
    });
  });

  describe('when usage metrics are unavailable', () => {
    it('explains why the usage columns are disabled', async () => {
      render(<Menu usageDisabledReason="Metrics are unavailable." />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      const inputTokens = await screen.findByRole('menuitemcheckbox', { name: 'Input tokens' });
      expect(inputTokens.getAttribute('data-disabled')).not.toBeNull();
      expect(screen.getByRole('note').textContent).toBe('Metrics are unavailable.');
    });
  });

  describe('the standard columns', () => {
    it('ticks the ones already showing and leaves the rest clear', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      const checked = async (name: string) =>
        (await screen.findByRole('menuitemcheckbox', { name })).getAttribute('aria-checked');

      expect(await checked('Primitive type')).toBe('true');
      expect(await checked('Input')).toBe('true');
      expect(await checked('Output')).toBe('true');
      expect(await checked('Duration')).toBe('true');
      expect(await checked('Estimated cost')).toBe('true');
      expect(await checked('Input tokens')).toBe('false');
      expect(screen.queryByRole('menuitemcheckbox', { name: 'Entity' })).toBeNull();
    });

    it('hands back the selection without the column the user unticked', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
      fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Duration' }));

      expect(lastSelection()?.visibleColumns).not.toContain('duration');
    });

    it('resets on request', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Reset to defaults' }));

      expect(onChange).toHaveBeenLastCalledWith(CATALOG.defaults);
    });
  });

  describe('when opened', () => {
    it('lists the environment and end time columns alongside the standard ones', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      expect(await screen.findByRole('menuitemcheckbox', { name: 'End' })).toBeTruthy();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Environment' })).toBeTruthy();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Total tokens' })).toBeTruthy();
    });
  });

  describe('the custom columns', () => {
    it('offers every pinnable trace property and adds the one ticked', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      const threadId = await screen.findByRole('menuitemcheckbox', { name: 'Thread ID' });
      expect(threadId.getAttribute('aria-checked')).toBe('false');
      expect(screen.getByRole('menuitemcheckbox', { name: 'Resource ID' })).toBeTruthy();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Trace ID' })).toBeTruthy();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Primitive ID' })).toBeTruthy();
      // Start is already a fixed column, so it is not offered again as a custom one.
      expect(screen.queryByRole('menuitemcheckbox', { name: /start/i })).toBeNull();

      fireEvent.click(threadId);
      expect(lastSelection()?.customColumns).toContain('threadId');
    });

    it('ticks the ones already showing and removes one on click', async () => {
      render(<Menu value={{ visibleColumns: [], customColumns: ['threadId'], metadataKeys: [] }} />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      const threadId = await screen.findByRole('menuitemcheckbox', { name: 'Thread ID' });
      expect(threadId.getAttribute('aria-checked')).toBe('true');

      fireEvent.click(threadId);
      expect(lastSelection()?.customColumns).not.toContain('threadId');
    });
  });

  describe('the usage columns', () => {
    it('offers them freely, and says nothing, when metrics are available', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      const inputTokens = await screen.findByRole('menuitemcheckbox', { name: 'Input tokens' });
      expect(inputTokens.getAttribute('data-disabled')).toBeNull();
      expect(screen.queryByRole('note')).toBeNull();

      fireEvent.click(inputTokens);
      expect(lastSelection()?.visibleColumns).toContain('inputTokens');
    });

    it('names every usage column it can show', async () => {
      render(<Menu />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      expect(await screen.findByRole('menuitemcheckbox', { name: 'Input tokens' })).toBeTruthy();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Output tokens' })).toBeTruthy();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Estimated cost' })).toBeTruthy();
    });
  });

  describe('the metadata columns', () => {
    const openAddDialog = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Add metadata column' }));
      return screen.getByRole<HTMLInputElement>('combobox', { name: 'Metadata key' });
    };

    // The key field searches in itself: a click opens the list, typing filters it.
    const openKeyList = async () => {
      const field = screen.getByRole('combobox', { name: 'Metadata key' });
      await userEvent.click(field);
      return field;
    };

    const pickOption = async (name: string) => {
      const option = await screen.findByRole('option', { name });
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });
    };

    const typeCustomKey = async (text: string) => {
      await openKeyList();
      await userEvent.keyboard(text);
      await pickOption(`Use “${text.trim()}”`);
    };

    it('lists the keys already showing, ticked, and removes one on click', async () => {
      render(<Menu value={{ visibleColumns: ['input'], customColumns: [], metadataKeys: ['tenantId', 'region'] }} />);

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      const tenantId = await screen.findByRole('menuitemcheckbox', { name: 'tenantId' });
      expect(tenantId.getAttribute('aria-checked')).toBe('true');
      // The full key is on the item, so a truncated label still reads in a tooltip.
      expect(tenantId.getAttribute('title')).toBe('tenantId');
      expect(screen.getByRole('menuitemcheckbox', { name: 'region' })).toBeTruthy();

      fireEvent.click(tenantId);
      expect(lastSelection()?.metadataKeys).toEqual(['region']);
    });

    describe('when metadata keys were discovered', () => {
      it('lists the discovered keys as options', async () => {
        render(<Menu metadataKeys={['region', 'tenantId']} />);

        await openAddDialog();
        await openKeyList();

        expect(await screen.findByRole('option', { name: 'region' })).toBeTruthy();
        expect(screen.getByRole('option', { name: 'tenantId' })).toBeTruthy();
      });

      it('hides keys that are already visible columns', async () => {
        render(
          <Menu
            metadataKeys={['region', 'tenantId']}
            value={{ visibleColumns: [], customColumns: [], metadataKeys: ['tenantId'] }}
          />,
        );

        await openAddDialog();
        await openKeyList();

        expect(await screen.findByRole('option', { name: 'region' })).toBeTruthy();
        expect(screen.queryByRole('option', { name: 'tenantId' })).toBeNull();
      });

      it('adds the selected key', async () => {
        render(<Menu metadataKeys={['region', 'tenantId']} />);

        await openAddDialog();
        await openKeyList();
        await pickOption('region');
        fireEvent.click(screen.getByRole('button', { name: 'Add column' }));

        expect(lastSelection()?.metadataKeys).toContain('region');
      });
    });

    describe('when no metadata keys were discovered', () => {
      it('still lets the user type a custom key', async () => {
        render(<Menu />);

        await openAddDialog();
        await typeCustomKey('tenantId');
        fireEvent.click(screen.getByRole('button', { name: 'Add column' }));

        expect(lastSelection()?.metadataKeys).toContain('tenantId');
      });

      it('shows the typed key in the field before it is added', async () => {
        render(<Menu />);

        const field = await openAddDialog();
        await typeCustomKey('tenantId');

        await waitFor(() => expect(field.value).toBe('tenantId'));
      });
    });

    it('refuses a key that is already showing', async () => {
      render(<Menu value={{ visibleColumns: ['input'], customColumns: [], metadataKeys: ['tenantId'] }} />);

      await openAddDialog();
      await typeCustomKey('tenantId');
      fireEvent.click(screen.getByRole('button', { name: 'Add column' }));

      expect(screen.getByRole('alert').textContent).toBe('That metadata column is already visible.');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('refuses an empty key', async () => {
      render(<Menu />);

      await openAddDialog();
      fireEvent.click(screen.getByRole('button', { name: 'Add column' }));

      expect(screen.getByRole('alert').textContent).toBe('Enter a metadata key.');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('points the field at its own error message while one stands', async () => {
      render(<Menu />);

      const field = await openAddDialog();
      expect(field.getAttribute('aria-describedby')).toBeNull();
      expect(field.getAttribute('aria-invalid')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Add column' }));
      const invalidField = screen.getByRole('combobox', { name: 'Metadata key' });
      expect(invalidField.getAttribute('aria-describedby')?.split(' ')).toContain(screen.getByRole('alert').id);
      expect(invalidField.getAttribute('aria-invalid')).toBe('true');
    });

    it('clears the error as soon as a key is picked', async () => {
      render(<Menu metadataKeys={['region']} />);

      await openAddDialog();
      fireEvent.click(screen.getByRole('button', { name: 'Add column' }));
      expect(screen.getByRole('alert')).toBeTruthy();

      await openKeyList();
      await pickOption('region');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('closes the dialog once the column is added', async () => {
      render(<Menu metadataKeys={['region']} />);

      await openAddDialog();
      await openKeyList();
      await pickOption('region');
      fireEvent.click(screen.getByRole('button', { name: 'Add column' }));

      await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Metadata key' })).toBeNull());
    });

    it('forgets the complaint it made when the dialog is dismissed', async () => {
      render(<Menu />);

      await openAddDialog();
      fireEvent.click(screen.getByRole('button', { name: 'Add column' }));
      expect(screen.getByRole('alert')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Metadata key' })).toBeNull());

      const field = await openAddDialog();

      // A fresh attempt starts without last time's complaint still standing.
      expect(screen.queryByRole('alert')).toBeNull();
      expect(field.getAttribute('aria-describedby')).toBeNull();
    });

    it('forgets what was picked when the dialog is dismissed', async () => {
      render(<Menu metadataKeys={['region']} />);

      await openAddDialog();
      await openKeyList();
      await pickOption('region');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Metadata key' })).toBeNull());

      const field = await openAddDialog();

      expect(field.textContent).not.toContain('region');
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});
