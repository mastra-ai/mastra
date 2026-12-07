import { afterEach, describe, expect, it } from 'vitest';

import { launch } from './harness';
import type { Session } from './harness';

let session: Session | undefined;
afterEach(() => {
  session?.close();
  session = undefined;
});

describe('Platform TUI journeys', () => {
  it('signs in, opens a project and agent, and lands in the latest thread', async () => {
    session = await launch({ saved: null });
    await session.see('Press Enter to sign in');
    await session.press('enter');

    await session.see('Support Agents');
    await session.press('down');
    await session.press('enter');

    await session.see('Billing Bot');
    await session.press('down');
    await session.press('enter');

    const chat = await session.see('Thread: Refund question');
    expect(chat).toContain('Billing Bot · mastra-platform/platform-default');
    expect(session.auth.loginCount).toBe(1);
  });

  it('suggests slash commands as you type', async () => {
    session = await launch();
    await session.see('jump back in');
    await session.press('enter');
    await session.see('Support Agents');
    await session.press('down');
    await session.press('enter');
    await session.see('Billing Bot');
    await session.press('down');
    await session.press('enter');
    await session.see('Thread: Refund question');

    await session.type('/thr');
    await session.see('threads     Switch to another conversation');
  });

  it('creates a project and agent from empty', async () => {
    session = await launch();
    await session.see('jump back in');
    await session.press('enter');
    await session.see('Create a new project');
    await session.press('enter');
    await session.see('call your new project');
    await session.type('Fresh');
    await session.press('enter');

    await session.see('call your agent');
    expect(session.auth.server.created).toEqual([{ name: 'Fresh' }]);
  });
});
