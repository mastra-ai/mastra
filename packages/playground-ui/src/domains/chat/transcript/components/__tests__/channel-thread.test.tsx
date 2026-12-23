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
