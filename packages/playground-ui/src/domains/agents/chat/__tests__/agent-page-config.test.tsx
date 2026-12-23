// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { AgentPageConfig } from '../agent-page-config';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ds/components/Dialog';

afterEach(cleanup);

const dock = { open: false, toggle: () => {}, Mount: ({ children }: { children: ReactNode }) => <>{children}</> };

describe('AgentPageConfig', () => {
  it('lets a dialog opened on the page draw its backdrop', async () => {
    render(
      <AgentPageConfig
        dock={dock}
        renderPage={() => (
          <Dialog>
            <DialogTrigger>Open guide</DialogTrigger>
            <DialogContent>
              <DialogTitle>Guide</DialogTitle>
            </DialogContent>
          </Dialog>
        )}
      >
        {() => <p>Config</p>}
      </AgentPageConfig>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Open guide' }));

    expect(await screen.findByRole('dialog', { name: 'Guide' })).toBeTruthy();
    // Inside the config drawer's root, Base UI took the dialog for a nested one and drew no backdrop.
    expect(document.querySelector('.dialog-backdrop-motion')).not.toBeNull();
  });
});
