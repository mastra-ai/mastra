import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { screen } from '@testing-library/react';
import { http } from 'msw';
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import CmsPromptBlocksEditPage from '../prompt-blocks/edit';
import CmsScorersEditPage from '../scorers/edit';
import { StubLink, stubLinkPaths } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

// The records never arrive, so the pages stay in their loading state.
const holdStoredRecords = () =>
  server.use(
    http.get('*/api/stored/scorers/*', () => new Promise<never>(() => {})),
    http.get('*/api/stored/prompt-blocks/*', () => new Promise<never>(() => {})),
  );

const renderAt = (path: string, entry: string, page: ReactElement) =>
  renderWithProviders(
    <LinkComponentProvider Link={StubLink} navigate={() => {}} paths={stubLinkPaths}>
      <Routes>
        <Route path={path} element={page} />
      </Routes>
    </LinkComponentProvider>,
    { router: { initialEntries: [entry] } },
  );

describe('CMS edit pages while the record loads', () => {
  it('shows the scorer edit layout with skeleton fields', async () => {
    holdStoredRecords();
    renderAt('/cms/scorers/:scorerId/edit', '/cms/scorers/scorer-1/edit', <CmsScorersEditPage />);

    const status = await screen.findByRole('status', { name: 'Loading scorer' });
    expect(status.querySelectorAll('[aria-hidden] .bg-muted').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'scorer-1' })).not.toBeNull();
  });

  it('shows the prompt block edit layout with skeleton fields', async () => {
    holdStoredRecords();
    renderAt('/cms/prompts/:promptBlockId/edit', '/cms/prompts/block-1/edit', <CmsPromptBlocksEditPage />);

    const status = await screen.findByRole('status', { name: 'Loading prompt block' });
    expect(status.querySelectorAll('[aria-hidden] .bg-muted').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'block-1' })).not.toBeNull();
  });
});
