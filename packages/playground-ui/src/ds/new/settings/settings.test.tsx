// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SettingsContainer,
  SettingsDescription,
  SettingsEmptyRow,
  SettingsItem,
  SettingsListHeader,
  SettingsNoticeRow,
  SettingsFieldsetRow,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  SettingsSkeleton,
  SettingsTitle,
} from './index';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Switch } from '@/ds/components/Switch';
import { TooltipProvider } from '@/ds/components/Tooltip';

afterEach(cleanup);

describe('Settings', () => {
  it('uses the Marvin text hierarchy and row layout', () => {
    render(
      <SettingsGroup>
        <SettingsHeader action={<button type="button">Save</button>}>
          <SettingsTitle>General</SettingsTitle>
          <SettingsDescription>Stored in this browser.</SettingsDescription>
        </SettingsHeader>
        <SettingsContainer>
          <SettingsRow label="Theme" description="Color scheme for the interface" />
        </SettingsContainer>
      </SettingsGroup>,
    );

    expect(screen.getByRole('heading', { name: 'General' }).classList).toContain('text-subheading');
    expect(screen.getByText('Stored in this browser.').classList).toContain('text-caption');
    expect(screen.getByText('Theme').classList).toContain('text-label');
    expect(screen.getByText('Color scheme for the interface').classList).toContain('text-caption');
    expect(document.querySelector('[data-slot="settings-row"]')?.classList).toContain('sm:flex-row');
    expect(document.querySelector('header')?.classList).toContain('sm:items-center');
  });

  describe('when multiple groups render on the same page', () => {
    it('names each group with its own heading', () => {
      render(
        <>
          <SettingsGroup>
            <SettingsHeader>
              <SettingsTitle>General</SettingsTitle>
            </SettingsHeader>
          </SettingsGroup>
          <SettingsGroup>
            <SettingsHeader>
              <SettingsTitle>Connection</SettingsTitle>
            </SettingsHeader>
          </SettingsGroup>
        </>,
      );

      expect(
        screen.getByRole('region', { name: 'General' }).contains(screen.getByRole('heading', { name: 'General' })),
      ).toBe(true);
      expect(
        screen
          .getByRole('region', { name: 'Connection' })
          .contains(screen.getByRole('heading', { name: 'Connection' })),
      ).toBe(true);
    });
  });

  describe('when a row labels an editable setting', () => {
    it('keeps the control accessible and includes its edited value in form data', () => {
      render(
        <Form aria-label="Connection settings">
          <SettingsContainer>
            <SettingsRow label="API prefix" description="Applied to API requests.">
              <Input name="apiPrefix" defaultValue="/api" />
            </SettingsRow>
          </SettingsContainer>
        </Form>,
      );

      fireEvent.change(screen.getByRole('textbox', { name: 'API prefix' }), { target: { value: '/custom-api' } });

      expect(
        new FormData(screen.getByRole<HTMLFormElement>('form', { name: 'Connection settings' })).get('apiPrefix'),
      ).toBe('/custom-api');
    });

    it('toggles a switch when its label is clicked', () => {
      render(
        <SettingsRow label="Notifications">
          <Switch />
        </SettingsRow>,
      );

      fireEvent.click(screen.getByText('Notifications'));

      expect(screen.getByRole('switch', { name: 'Notifications' }).getAttribute('aria-checked')).toBe('true');
    });
  });

  describe('when a setting is required', () => {
    it('marks the label and announces the requirement on the control', () => {
      render(
        <SettingsRow label="Model" required>
          <Input />
        </SettingsRow>,
      );

      expect(document.querySelector('[data-slot=field-required-mark]')).not.toBeNull();
      expect(screen.getByRole('textbox', { name: 'Model' }).getAttribute('aria-required')).toBe('true');
    });
  });

  describe('when a setting has an error', () => {
    it('shows the message as an alert the control can describe itself with', () => {
      render(
        <SettingsRow label="Model" errorMsg="Choose the model this agent runs on.">
          <Input />
        </SettingsRow>,
      );

      expect(screen.getByRole('alert').textContent).toBe('Choose the model this agent runs on.');
      const control = screen.getByRole('textbox', { name: 'Model' });
      expect(control.getAttribute('aria-invalid')).toBe('true');
      expect(control.getAttribute('aria-describedby')).toContain(screen.getByRole('alert').id);
    });

    it.each([false, ''])('renders no alert when the message is %j', errorMsg => {
      render(
        <SettingsRow label="Model" errorMsg={errorMsg}>
          <Input />
        </SettingsRow>,
      );

      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('when one row holds several controls', () => {
    it('names the group by the row and keeps each control apart', () => {
      render(
        <SettingsFieldsetRow label="Add label route" description="Pick a label and a board.">
          <Input aria-label="Label" />
          <Input aria-label="Board" />
        </SettingsFieldsetRow>,
      );

      screen.getByRole('group', { name: 'Add label route', description: 'Pick a label and a board.' });
      const label = screen.getByRole('textbox', { name: 'Label' });
      const board = screen.getByRole('textbox', { name: 'Board' });
      expect(label.id).not.toBe(board.id);
    });
  });

  describe('when a setting is inherited', () => {
    it('identifies its value as view only', () => {
      render(
        <SettingsRow label="Project access" viewOnly>
          Viewer
        </SettingsRow>,
      );

      expect(screen.getByText('View only:')).toBeTruthy();
      expect(screen.getByText('Viewer')).toBeTruthy();
      expect(screen.queryByRole('textbox')).toBeNull();
    });
  });

  describe('where a row places its control', () => {
    function rowOf(label: string) {
      return screen.getByText(label).closest('[data-slot="settings-row"]');
    }

    it('puts it beside the label by default, and under it when placed below', () => {
      render(
        <>
          <SettingsRow label="Name">
            <Input aria-label="Name" />
          </SettingsRow>
          <SettingsRow label="Email" controlPlacement="below">
            <Input aria-label="Email" />
          </SettingsRow>
        </>,
      );

      expect(rowOf('Name')?.getAttribute('data-orientation')).toBe('responsive');
      expect(rowOf('Email')?.getAttribute('data-orientation')).toBe('vertical');
    });
  });

  describe('when a title has info', () => {
    it('describes the title with it', () => {
      render(
        <SettingsGroup>
          <SettingsHeader>
            <SettingsTitle info="Stored in this browser.">General</SettingsTitle>
          </SettingsHeader>
        </SettingsGroup>,
      );

      screen.getByRole('heading', { name: 'General' });
      expect(screen.getByText('General').closest('[aria-describedby]')).toBeTruthy();
      expect(screen.getByText('Stored in this browser.')).toBeTruthy();
    });

    it('opens the tooltip when the title is focused from the keyboard', async () => {
      render(
        <TooltipProvider delay={0}>
          <SettingsGroup>
            <SettingsTitle info="Stored in this browser.">General</SettingsTitle>
          </SettingsGroup>
        </TooltipProvider>,
      );

      await userEvent.setup().tab();

      expect(document.activeElement?.textContent).toBe('General');
      expect((await screen.findByRole('tooltip')).textContent).toBe('Stored in this browser.');
      // The info icon sits inside the same trigger, hidden from assistive tech: the heading's name stays the title.
      const icon = document.activeElement?.querySelector('[data-slot="icon"]');
      expect(icon?.getAttribute('aria-hidden')).toBe('true');
      expect(icon?.querySelector('svg')).toBeTruthy();
      screen.getByRole('heading', { name: 'General' });
    });
  });

  describe('when a list sits in a container', () => {
    function renderList(onAdd: () => void = () => {}) {
      return render(
        <SettingsContainer>
          <SettingsListHeader
            action={
              <button type="button" onClick={onAdd}>
                Add account
              </button>
            }
          >
            1 account
          </SettingsListHeader>
          <SettingsItem title="mastra-ai" description="GitHub" />
        </SettingsContainer>,
      );
    }

    it('shows the count and action in a header above the items', () => {
      const { container } = renderList();

      const list = within(container);
      const count = list.getByText('1 account');
      list.getByRole('button', { name: 'Add account' });
      expect(
        count.compareDocumentPosition(list.getByText('mastra-ai')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it('runs the header action', () => {
      let added = 0;
      renderList(() => (added += 1));

      fireEvent.click(screen.getByRole('button', { name: 'Add account' }));

      expect(added).toBe(1);
    });

    it('keeps a truncated title readable in full on hover', () => {
      renderList();

      expect(screen.getByText('mastra-ai').getAttribute('title')).toBe('mastra-ai');
    });

    it('shows an empty list as its empty text and action', () => {
      const { container } = render(
        <SettingsContainer>
          <SettingsEmptyRow action={<button type="button">Add header</button>}>No request headers</SettingsEmptyRow>
        </SettingsContainer>,
      );

      const list = within(container);
      list.getByText('No request headers');
      list.getByRole('button', { name: 'Add header' });
    });
  });

  describe('when a list has notices and other controls', () => {
    it('shows them in the list, and renders nothing for an empty notice row', () => {
      const { container } = render(
        <SettingsContainer>
          <SettingsListHeader action={<button type="button">Refresh</button>}>2 accounts</SettingsListHeader>
          <SettingsNoticeRow>Couldn’t load accounts</SettingsNoticeRow>
          <SettingsNoticeRow data-testid="empty-notices" />
        </SettingsContainer>,
      );

      const list = within(container);
      list.getByText('Couldn’t load accounts');
      list.getByRole('button', { name: 'Refresh' });
      expect(screen.getByTestId('empty-notices').textContent).toBe('');
    });
  });

  describe('SettingsSkeleton', () => {
    it('announces one loading status with the requested number of hidden placeholder rows', () => {
      render(
        <SettingsContainer>
          <SettingsSkeleton label="Loading members" variant="item" rows={3} />
        </SettingsContainer>,
      );

      const status = screen.getByRole('status', { name: 'Loading members' });
      expect(status.children).toHaveLength(3);
      for (const row of status.children) expect(row.getAttribute('aria-hidden')).toBe('true');
    });
  });
});
