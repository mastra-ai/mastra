// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTabs } from './agent-tabs';

afterEach(cleanup);

describe('AgentTabs', () => {
  it('shows Versions only when the host has a versions page', () => {
    const { rerender } = render(<AgentTabs active="chat" chatHref="/chat" tracesHref="/traces" />);
    expect(screen.queryByRole('link', { name: 'Versions' })).toBeNull();

    rerender(<AgentTabs active="chat" chatHref="/chat" tracesHref="/traces" versionsHref="/versions" />);
    expect(screen.getByRole('link', { name: 'Versions' })).toBeTruthy();
  });
});
