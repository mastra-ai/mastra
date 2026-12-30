// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Button } from '../Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../Select';
import { TooltipProvider } from '../Tooltip';
import { DataPanel } from './data-panel';

// Base UI's Select synthesizes PointerEvents on interaction, which jsdom does
// not implement. Polyfill it with the available MouseEvent constructor.

afterEach(() => cleanup());

describe('DataPanel', () => {
  describe('when the header has metadata', () => {
    const renderHeader = () =>
      render(
        <TooltipProvider>
          <DataPanel title="Trace">
            <DataPanel.Header>
              <DataPanel.HeaderContent>
                <DataPanel.Heading>Trace</DataPanel.Heading>
                <DataPanel.Metadata>
                  <DataPanel.Meta as="a" href="/agents/weather" tooltip="Agent">
                    weather-agent
                  </DataPanel.Meta>
                  <DataPanel.Meta tooltip="Started at 2024-01-01">2 min ago</DataPanel.Meta>
                  <DataPanel.Meta>plain</DataPanel.Meta>
                </DataPanel.Metadata>
              </DataPanel.HeaderContent>
            </DataPanel.Header>
          </DataPanel>
        </TooltipProvider>,
      );

    it('renders each meta as a list item', () => {
      renderHeader();
      expect(screen.getAllByRole('listitem')).toHaveLength(3);
    });

    it('renders a link meta with its href and keeps its text as the accessible name', () => {
      renderHeader();
      expect(screen.getByRole('link', { name: 'weather-agent' }).getAttribute('href')).toBe('/agents/weather');
    });

    it('exposes the tooltip as the accessible name of a static meta', () => {
      renderHeader();
      expect(screen.getByLabelText('Started at 2024-01-01').textContent).toBe('2 min ago');
      expect(screen.getByText('plain').closest('[aria-label]')).toBe(screen.getByRole('region', { name: 'Trace' }));
    });

    it('renders metadata in the same row as the heading', () => {
      renderHeader();
      const heading = screen.getByRole('heading', { name: 'Trace' });
      const list = screen.getByRole('list');
      expect(heading.parentElement).toBe(list.parentElement);
    });
  });

  describe('when the header has actions', () => {
    const renderHeader = () =>
      render(
        <TooltipProvider>
          <DataPanel title="Trace">
            <DataPanel.Header>
              <DataPanel.Heading>Trace</DataPanel.Heading>
              <DataPanel.HeaderActions>
                <Button size="sm" variant="ghost" aria-label="Score trace">
                  Score
                </Button>
                <DataPanel.CloseButton onClick={() => {}} />
              </DataPanel.HeaderActions>
            </DataPanel.Header>
          </DataPanel>
        </TooltipProvider>,
      );

    it('renders actions after the heading', () => {
      renderHeader();
      const heading = screen.getByRole('heading', { name: 'Trace' });
      const action = screen.getByRole('button', { name: 'Score trace' });
      expect(heading.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('renders the close button after the actions', () => {
      renderHeader();
      const action = screen.getByRole('button', { name: 'Score trace' });
      const close = screen.getByRole('button', { name: 'Close panel' });
      expect(action.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('keeps the divider between the heading and the metadata out of the accessibility tree', () => {
      render(
        <TooltipProvider>
          <DataPanel title="Trace">
            <DataPanel.Header>
              <DataPanel.HeaderContent>
                <DataPanel.Heading>Trace</DataPanel.Heading>
                <DataPanel.Metadata>
                  <DataPanel.Meta>weather-agent</DataPanel.Meta>
                </DataPanel.Metadata>
              </DataPanel.HeaderContent>
            </DataPanel.Header>
          </DataPanel>
        </TooltipProvider>,
      );
      const heading = screen.getByRole('heading', { name: 'Trace' });
      const list = screen.getByRole('list');
      expect(screen.queryByRole('separator')).toBeNull();
      const separator = heading.parentElement?.querySelector('[aria-hidden="true"]');
      if (!separator) throw new Error('decorative divider not rendered');
      expect(heading.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(separator.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('puts a divider between every block that follows the heading', () => {
      render(
        <TooltipProvider>
          <DataPanel title="Span">
            <DataPanel.Header>
              <DataPanel.HeaderContent>
                <DataPanel.Heading>Span</DataPanel.Heading>
                <span>Run id</span>
                <DataPanel.Metadata>
                  <DataPanel.Meta>12:28 PM</DataPanel.Meta>
                </DataPanel.Metadata>
              </DataPanel.HeaderContent>
            </DataPanel.Header>
          </DataPanel>
        </TooltipProvider>,
      );
      const content = screen.getByRole('heading', { name: 'Span' }).parentElement;
      if (!content) throw new Error('header content not rendered');
      const order = Array.from(content.children).map(el =>
        el.getAttribute('aria-hidden') === 'true' ? '|' : el.textContent,
      );
      expect(order).toEqual(['Span', '|', 'Run id', '|', '12:28 PM']);
    });

    it('does not render a separator when there is no metadata', () => {
      render(
        <TooltipProvider>
          <DataPanel title="Trace">
            <DataPanel.Header>
              <DataPanel.HeaderContent>
                <DataPanel.Heading>Trace</DataPanel.Heading>
              </DataPanel.HeaderContent>
            </DataPanel.Header>
          </DataPanel>
        </TooltipProvider>,
      );
      const content = screen.getByRole('heading', { name: 'Trace' }).parentElement;
      expect(content?.querySelector('[aria-hidden="true"]')).toBeNull();
    });
  });

  describe('the card', () => {
    it('renders a named region in place', () => {
      const { container } = render(
        <DataPanel title="Span details">
          <DataPanel.Content>Panel body</DataPanel.Content>
        </DataPanel>,
      );

      const region = screen.getByRole('region', { name: 'Span details' });
      expect(container.contains(region)).toBe(true);
      expect(region.contains(screen.getByText('Panel body'))).toBe(true);
    });

    it('rounds the card like the app frame it sits beside', () => {
      render(
        <DataPanel title="Span details">
          <DataPanel.Content>Panel body</DataPanel.Content>
        </DataPanel>,
      );

      const { className } = screen.getByRole('region', { name: 'Span details' });
      expect(className).toContain('rounded-studio-frame');
      expect(className).not.toContain('rounded-xl');
    });

    it('applies className to the card and exposes the description', () => {
      render(
        <DataPanel title="Span details" description="Details of the selected span" className="w-96">
          <DataPanel.Content>Panel body</DataPanel.Content>
        </DataPanel>,
      );

      const region = screen.getByRole('region', { name: 'Span details' });
      expect(region.className).toContain('w-96');
      const describedBy = region.getAttribute('aria-describedby');
      expect(describedBy && document.getElementById(describedBy)?.textContent).toBe('Details of the selected span');
    });

    it('opens a nested Select', async () => {
      render(
        <DataPanel title="Span details">
          <DataPanel.Content>
            <Select defaultValue="apple">
              <SelectTrigger>
                <SelectValue placeholder="Pick one" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="apple">Apple</SelectItem>
                <SelectItem value="banana">Banana</SelectItem>
              </SelectContent>
            </Select>
          </DataPanel.Content>
        </DataPanel>,
      );

      fireEvent.click(screen.getByRole('combobox'));

      expect(await screen.findByRole('option', { name: 'Banana' })).toBeDefined();
    });
  });
});
