// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ChannelThreadStart } from '../ChannelThreadStart';
import { TranscriptSlotsProvider } from '../slots';
import { ToolFactory } from '../ToolFactory';

afterEach(cleanup);

const reply = (posted: boolean) => (
  <ToolFactory
    toolName="reply_in_thread"
    toolCallId="call-1"
    input={{ text: 'Lee, the pilot results are in.' }}
    output={{ posted }}
    status="done"
    fallback={() => null}
  />
);

describe('ChannelThreadStart', () => {
  it('names the platform the thread started on', () => {
    render(<ChannelThreadStart platform="slack" />);

    expect(screen.getByRole('note').textContent).toBe('Started in Slack');
  });

  it.each([
    ['discord', 'Started in Discord', true],
    ['teams', 'Started in Teams', false],
  ])('names %s, with its logo when there is one', (platform, text, logo) => {
    render(<ChannelThreadStart platform={platform} />);

    expect(screen.getByRole('note').textContent).toBe(text);
    expect(screen.getByRole('note').querySelector('svg') !== null).toBe(logo);
  });
});

it('says a reply went to Discord on a Discord thread', () => {
  render(<TranscriptSlotsProvider slots={{ replyPlatform: 'discord' }}>{reply(true)}</TranscriptSlotsProvider>);

  expect(screen.getByRole('group', { name: 'Reply in Discord thread' }).textContent).toContain('Sent to Discord');
});

describe('a Slack reply that failed to post', () => {
  it('draws the host’s recovery actions under it', () => {
    render(
      <TranscriptSlotsProvider
        slots={{ ChannelReplyError: ({ text }) => <button type="button">Try again: {text}</button> }}
      >
        {reply(false)}
      </TranscriptSlotsProvider>,
    );

    expect(screen.getByText('Error sending to Slack')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again: Lee, the pilot results are in.' })).toBeTruthy();
  });

  it('shows no recovery actions once the reply posted', () => {
    render(
      <TranscriptSlotsProvider slots={{ ChannelReplyError: () => <button type="button">Try again</button> }}>
        {reply(true)}
      </TranscriptSlotsProvider>,
    );

    expect(screen.getByText('Sent to Slack')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
