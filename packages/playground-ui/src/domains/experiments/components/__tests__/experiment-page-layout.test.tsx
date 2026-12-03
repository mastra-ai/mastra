// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ExperimentBreadcrumbs } from '../experiment-breadcrumbs';
import { ExperimentBreadcrumbsSkeleton } from '../experiment-breadcrumbs-skeleton';
import { ExperimentHeaderActions } from '../experiment-header-actions';
import { ExperimentPageLayout } from '../experiment-page-layout';
import {
  completedExperiment,
  experimentWithErrors,
  runningExperiment,
  unnamedExperiment,
} from './fixtures/experiments';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const renderLayout = ({ breadcrumbs, headerActions }: { breadcrumbs: ReactNode; headerActions?: ReactNode }) =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentPageLayout breadcrumbs={breadcrumbs} headerActions={headerActions}>
        <p>Experiment body</p>
      </ExperimentPageLayout>
    </TestLinkProvider>,
  );

const crumbsOf = (experiment = completedExperiment) => (
  <ExperimentBreadcrumbs experimentsHref="/experiments" experiment={experiment} />
);

const breadcrumb = () => screen.getByRole('navigation', { name: 'Breadcrumb' });

describe('ExperimentPageLayout', () => {
  describe('when the host has the experiment', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderLayout({ breadcrumbs: crumbsOf() });

      expect(screen.getByText('Experiment body')).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('links the first crumb back to the experiments list', () => {
      renderLayout({ breadcrumbs: crumbsOf() });

      const link = within(breadcrumb()).getByRole('link', { name: 'Experiments' });
      expect(link.getAttribute('href')).toBe('/experiments');
    });

    it('names the experiment as the current crumb with its item count', () => {
      renderLayout({ breadcrumbs: crumbsOf() });

      const current = within(breadcrumb()).getByText('entity-extraction / model-a');
      expect(current.closest('[aria-current="page"]')).not.toBeNull();
      expect(within(breadcrumb()).getByText('10 items')).toBeTruthy();
      expect(within(breadcrumb()).queryByText(/errored/)).toBeNull();
    });

    it('counts the errored items', () => {
      renderLayout({ breadcrumbs: crumbsOf(experimentWithErrors) });

      expect(within(breadcrumb()).getByText('3 errored')).toBeTruthy();
    });

    it('offers the actions the host handles in the actions menu', async () => {
      const onDeleteClick = vi.fn();
      renderLayout({
        breadcrumbs: crumbsOf(),
        headerActions: <ExperimentHeaderActions experiment={completedExperiment} onDeleteClick={onDeleteClick} />,
      });

      fireEvent.click(await screen.findByRole('button', { name: 'Experiment actions menu' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: /delete experiment/i }));

      expect(onDeleteClick).toHaveBeenCalledOnce();
      expect(screen.queryByRole('menuitem', { name: /rename experiment/i })).toBeNull();
    });
  });

  describe('when the experiment is still running', () => {
    it('leaves the item count out until it settles', () => {
      renderLayout({ breadcrumbs: crumbsOf(runningExperiment) });

      expect(within(breadcrumb()).getByText('entity-extraction / model-a')).toBeTruthy();
      expect(within(breadcrumb()).queryByText('10 items')).toBeNull();
    });
  });

  describe('when the experiment is unnamed', () => {
    it('names the current crumb by its short id', () => {
      renderLayout({ breadcrumbs: crumbsOf(unnamedExperiment) });

      expect(within(breadcrumb()).getByText('a1b2c3d4...')).toBeTruthy();
    });
  });

  describe('when the host is still loading the experiment, or cannot show it', () => {
    it('names the current crumb by the short id the host asked for, without actions', () => {
      renderLayout({
        breadcrumbs: (
          <ExperimentBreadcrumbsSkeleton experimentsHref="/experiments" experimentId={completedExperiment.id} />
        ),
      });

      expect(within(breadcrumb()).getByText('a1b2c3d4...')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Experiment actions menu' })).toBeNull();
    });
  });
});
