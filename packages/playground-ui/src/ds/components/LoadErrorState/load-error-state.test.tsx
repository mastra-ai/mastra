// @vitest-environment jsdom
import { MastraClientError } from '@mastra/client-js';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoadErrorState } from './load-error-state';

afterEach(cleanup);

function clientError(status: number, body?: unknown) {
  return new MastraClientError(status, 'Error', `HTTP error! status: ${status}`, body);
}

describe('LoadErrorState', () => {
  it('says a failing server in plain words, with Retry', () => {
    const onRetry = vi.fn();
    render(
      <LoadErrorState title="Couldn’t load workflows" error={new Error('HTTP error! status: 502')} onRetry={onRetry} />,
    );

    expect(screen.getByText('The server returned an error. Try again in a moment.')).toBeTruthy();
    expect(screen.queryByText(/HTTP error/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('shows the server’s own reason when it gave one', () => {
    render(
      <LoadErrorState
        title="Couldn’t load workflows"
        error={new Error('HTTP error! status: 500 - {"error":"Storage is not configured"}')}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('Storage is not configured')).toBeTruthy();
  });

  it('says an unreachable server, with Retry', () => {
    render(<LoadErrorState title="Couldn’t load tools" error={new TypeError('Failed to fetch')} onRetry={() => {}} />);

    expect(screen.getByText('The server could not be reached. Check your connection and try again.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('offers no Retry for a request the server refused', () => {
    render(
      <LoadErrorState
        title="Couldn’t load the dataset"
        error={clientError(400, { error: 'Invalid dataset id' })}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('Invalid dataset id')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('offers no Retry when the server doesn’t support the request, and keeps its reason', () => {
    render(
      <LoadErrorState
        title="Couldn’t load Knowledge"
        error={clientError(501, { error: 'The knowledge graph needs @mastra/core 1.40 or later' })}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('The knowledge graph needs @mastra/core 1.40 or later')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps a plain-text reason from an unsupported server', () => {
    render(
      <LoadErrorState
        title="Couldn’t load Knowledge"
        error={new MastraClientError(501, 'Not Implemented', 'HTTP error! status: 501 - Requires version 2')}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('Requires version 2')).toBeTruthy();
  });

  it('says an unsupported server needs an upgrade when its body gives no reason', () => {
    render(
      <LoadErrorState
        title="Couldn’t load Knowledge"
        error={new MastraClientError(501, 'Not Implemented', 'HTTP error! status: 501 - {}', {})}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('This server doesn’t support this yet. Upgrade it to use this page.')).toBeTruthy();
  });

  it.each([
    ['a blank reason', { error: '   ' }],
    ['an HTML page', { error: '<html><body>Not Implemented</body></html>' }],
  ])('says an unsupported server needs an upgrade when its body gives %s', (_, body) => {
    render(
      <LoadErrorState
        title="Couldn’t load Knowledge"
        error={new MastraClientError(501, 'Not Implemented', `HTTP error! status: 501 - ${JSON.stringify(body)}`, body)}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('This server doesn’t support this yet. Upgrade it to use this page.')).toBeTruthy();
  });

  it('names the resource a missing permission is for', () => {
    render(
      <LoadErrorState title="Couldn’t load agents" error={clientError(403)} resource="agents" onRetry={() => {}} />,
    );

    expect(
      screen.getByText('You don’t have permission to access agents. Contact your administrator for access.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows the host’s session expired state for a 401', () => {
    render(
      <LoadErrorState
        title="Couldn’t load agents"
        error={clientError(401)}
        sessionExpired={<p>Log in again</p>}
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('Log in again')).toBeTruthy();
    expect(screen.queryByText('Couldn’t load agents')).toBeNull();
  });
});
