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
  // jsdom has no layout; without a sized scroll container the log's virtualized list renders no rows.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const size = [{ inlineSize: 1200, blockSize: 800 }];
        this.callback(
          [
            {
              target,
              contentRect: new DOMRect(0, 0, 1200, 800),
              borderBoxSize: size,
              contentBoxSize: size,
              devicePixelContentBoxSize: size,
            },
          ],
          this,
        );
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
  Element.prototype.getAnimations ??= () => [];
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
    expect(screen.getByRole('region', { name: 'Build log' }).textContent).toContain('1 line');
  });

  it("doesn't call a running build's last workspace setup command done", () => {
    render(
      <TooltipProvider>
        <EnvironmentBuildHistory
          error={undefined}
          builds={[
            {
              buildId: 'bld-1',
              status: 'building',
              logs: [
                '[builder 1/2] RUN sh .mastra-sandbox/mastra-repo clone site https://github.com/acme/site.git',
                "[builder 2/2] RUN mkdir -p .mastra-sandbox && printf '%s' 'sha256:abc' > \".mastra-sandbox/workspace-setup\" && pnpm test",
              ],
            },
          ]}
        />
      </TooltipProvider>,
    );

    expect(screen.getByRole('button', { name: 'Build bld-1' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByText(/pnpm test/).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Setup succeeded')).toBeNull();
    expect(screen.getByLabelText('Running setup')).not.toBeNull();
  });
});
