// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentEditMenu } from './agent-edit-menu';
import { AgentTabs } from './agent-tabs';

afterEach(cleanup);

describe('AgentTabs', () => {
  it('shows Versions only when the host has a versions page', () => {
    const { rerender } = render(<AgentTabs active="chat" chatHref="/chat" tracesHref="/traces" />);
    expect(screen.queryByRole('link', { name: 'Versions' })).toBeNull();

    rerender(<AgentTabs active="chat" chatHref="/chat" tracesHref="/traces" versionsHref="/versions" />);
    expect(screen.getByRole('link', { name: 'Versions' })).toBeTruthy();
  });

  it('opens and closes the threads list from the active Threads tab', () => {
    const onOpenChange = vi.fn();
    render(<AgentTabs active="chat" chatHref="/chat" tracesHref="/traces" threads={{ open: true, onOpenChange }} />);

    const chat = screen.getByRole('button', { name: 'Threads' });
    expect(chat.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(chat);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('opens channels in place when the host handles it', async () => {
    const onOpenChannels = vi.fn();
    render(
      <AgentEditMenu
        instructionsHref="/edit?section=instructions"
        toolsHref="/edit?section=tools"
        skillsHref="/edit?section=skills"
        onOpenChannels={onOpenChannels}
        settingsHref="/edit"
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const channels = await screen.findByRole('menuitem', { name: 'Channels and workspace' });
    expect(channels.getAttribute('href')).toBeNull();
    await userEvent.click(channels);
    expect(onOpenChannels).toHaveBeenCalledOnce();
  });
});
