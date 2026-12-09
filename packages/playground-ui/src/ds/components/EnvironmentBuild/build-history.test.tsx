// @vitest-environment jsdom
import '@/test/english-locale';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EnvironmentBuildHistory } from './build-history';
import { TooltipProvider } from '@/ds/components/Tooltip';

afterEach(cleanup);

beforeAll(() => {
  // jsdom has no IntersectionObserver, which the log's page edges use.
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

describe('EnvironmentBuildHistory', () => {
  it("shows a build's own error and log lines when the caller doesn't render the detail", () => {
    render(
      <TooltipProvider>
        <EnvironmentBuildHistory
          error={undefined}
          builds={[
            {
              buildId: 'bld-1',
              status: 'failed',
              error: 'Step 3 failed: npm ERR! missing script',
              logs: ['[builder 3/3] RUN npm run build'],
            },
          ]}
        />
      </TooltipProvider>,
    );

    // A failed newest build opens on its own.
    expect(screen.getByRole('button', { name: 'Build bld-1' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByText(/npm ERR! missing script/).length).toBeGreaterThan(0);
    // jsdom lays out no rows, so the log's line count stands for its lines.
    expect(screen.getByRole('region', { name: 'Build log' }).textContent).toContain('1 line');
  });
});
