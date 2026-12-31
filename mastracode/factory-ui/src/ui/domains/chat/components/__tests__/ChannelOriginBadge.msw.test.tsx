import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ChannelOriginBadge } from '@mastra/playground-ui/domains/chat/transcript/components/MessageSender';

describe('ChannelOriginBadge', () => {
  it('renders Discord with its name and logo', () => {
    render(<ChannelOriginBadge origin={{ platform: 'discord' }} />);

    const badge = screen.getByLabelText('Sent from Discord');
    expect(badge).toHaveTextContent('via Discord');
    expect(badge.querySelector('svg')).not.toBeNull();
  });

  it('renders an unknown platform by its id without an icon', () => {
    render(<ChannelOriginBadge origin={{ platform: 'teams' }} />);

    const badge = screen.getByLabelText('Sent from Teams');
    expect(badge).toHaveTextContent('via Teams');
    expect(badge.querySelector('svg')).toBeNull();
  });
});
