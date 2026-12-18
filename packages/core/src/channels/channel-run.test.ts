import { describe, expect, it } from 'vitest';

import { RequestContext } from '../request-context';
import { getChannelRun, markChannelRunContext } from './channel-run';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from './output-processor';
import type { ChannelRunRenderContext } from './output-processor';

describe('getChannelRun', () => {
  const render = () =>
    ({
      platform: 'slack',
      chatThread: { id: 'slack:C1:1' },
      actor: { userId: 'U_ALICE' },
      actorResourceId: 'team:alice',
    }) as unknown as ChannelRunRenderContext;

  it('reads the run from a context channels built', () => {
    const requestContext = new RequestContext();
    const built = markChannelRunContext(render());
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, built);
    expect(getChannelRun(requestContext)).toEqual({
      platform: 'slack',
      thread: built.chatThread,
      actor: { userId: 'U_ALICE' },
      actorResourceId: 'team:alice',
    });
  });

  it('ignores the same data when it came from somewhere else, such as a request body', () => {
    const requestContext = new RequestContext();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render());
    expect(getChannelRun(requestContext)).toBeUndefined();
    // A copy of a context channels built, e.g. one read back from a snapshot.
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, { ...markChannelRunContext(render()) });
    expect(getChannelRun(requestContext)).toBeUndefined();
  });

  it('is undefined outside a channel run', () => {
    expect(getChannelRun(new RequestContext())).toBeUndefined();
    expect(getChannelRun(undefined)).toBeUndefined();
  });
});
