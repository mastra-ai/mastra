// @vitest-environment jsdom
import { MastraClientError } from '@mastra/client-js';
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DatasetBreadcrumbs } from '../dataset-breadcrumbs';
import { DatasetHeaderActions } from '../dataset-header-actions';
import { DatasetPageError } from '../dataset-page-error';
import { DatasetPageLayout } from '../dataset-page-layout';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const httpError = (status: number) => new MastraClientError(status, `Status ${status}`, `HTTP ${status}`);

describe('DatasetPageLayout', () => {
  describe('when the host fills its slots', () => {
    it('places the heading, breadcrumbs, actions, body and item panel', () => {
      renderWithProviders(
        <DatasetPageLayout
          title="Refund questions"
          breadcrumbs={<nav aria-label="Breadcrumb" />}
          headerActions={<button type="button">Schema</button>}
          itemPanel={<aside aria-label="Item" />}
        >
          <p>Items</p>
        </DatasetPageLayout>,
      );

      expect(screen.getByRole('heading', { level: 1, name: 'Refund questions' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Schema' })).toBeTruthy();
      expect(screen.getByText('Items')).toBeTruthy();
      expect(screen.getByRole('complementary', { name: 'Item' })).toBeTruthy();
    });
  });
});

describe('DatasetPageError', () => {
  const renderError = (error: unknown) =>
    renderWithProviders(
      <TestLinkProvider>
        <DatasetPageError error={error} datasetId="ds-1" datasetsHref="/datasets" />
      </TestLinkProvider>,
    );

  describe('when the dataset does not exist', () => {
    it('says so with a way back to the datasets', () => {
      renderError(httpError(404));

      expect(screen.getByText('Dataset not found')).toBeTruthy();
      expect(screen.getByRole('link', { name: /Back to datasets/ }).getAttribute('href')).toBe('/datasets');
    });
  });

  describe('when the user may not read it', () => {
    it('says so', () => {
      renderError(httpError(403));

      expect(screen.getByText(/permission to access datasets/)).toBeTruthy();
    });
  });

  describe('when it failed for another reason', () => {
    it('says it failed to load and why', () => {
      renderError(new Error('Storage offline'));

      expect(screen.getByText('Failed to load dataset')).toBeTruthy();
      expect(screen.getByText('Storage offline')).toBeTruthy();
    });
  });
});

describe('DatasetHeaderActions', () => {
  describe('when the user picks an action', () => {
    it('reports it to the host and renders the host actions first', async () => {
      const onDuplicate = vi.fn();
      const onOpenSchema = vi.fn();
      renderWithProviders(
        <DatasetHeaderActions onOpenSchema={onOpenSchema} onEdit={vi.fn()} onDuplicate={onDuplicate} onDelete={vi.fn()}>
          <button type="button">New experiment</button>
        </DatasetHeaderActions>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Schema' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dataset actions menu' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: /Duplicate dataset/ }));

      expect(onOpenSchema).toHaveBeenCalledTimes(1);
      expect(onDuplicate).toHaveBeenCalledTimes(1);
      const buttons = screen.getAllByRole('button').map(button => button.textContent);
      expect(buttons.indexOf('New experiment')).toBeLessThan(buttons.indexOf('Schema'));
    });
  });
});

describe('DatasetBreadcrumbs', () => {
  describe('when the host has the dataset', () => {
    it('links back to the datasets and names the dataset with its switcher, without a request', () => {
      const requests = recordRequests();
      renderWithProviders(
        <TestLinkProvider>
          <DatasetBreadcrumbs datasetsHref="/datasets">
            <DatasetBreadcrumbs.Dataset
              name="Refund questions"
              switcher={<button type="button">Switch dataset</button>}
            />
            <DatasetBreadcrumbs.Version label="Latest (v3)" />
          </DatasetBreadcrumbs>
        </TestLinkProvider>,
      );

      const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
      expect(
        within(breadcrumb)
          .getByRole('link', { name: /Datasets/ })
          .getAttribute('href'),
      ).toBe('/datasets');
      expect(within(breadcrumb).getByText('Refund questions', { ignore: '.sr-only' })).toBeTruthy();
      expect(within(breadcrumb).getByRole('button', { name: 'Switch dataset' })).toBeTruthy();
      expect(within(breadcrumb).getByText('Latest (v3)', { ignore: '.sr-only' })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });
});
