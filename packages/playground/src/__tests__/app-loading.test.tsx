import { cleanup, render, screen } from '@testing-library/react';
import { delay, http } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';

import AppWrapper from '../App';
import { server } from '@/test/msw-server';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('Studio cold load', () => {
  it('shows the shell, with its brand and skeleton nav, while the instance probe is in flight', async () => {
    server.use(http.get('http://localhost:4111/api/auth/capabilities', () => delay('infinite')));

    render(<AppWrapper />);

    expect((await screen.findAllByRole('status', { name: 'Loading Studio' })).length).toBeGreaterThan(0);
    expect(screen.getByText('Mastra Studio')).toBeTruthy();
  });
});
