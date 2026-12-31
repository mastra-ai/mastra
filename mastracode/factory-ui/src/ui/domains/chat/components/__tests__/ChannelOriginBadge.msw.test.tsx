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
});
