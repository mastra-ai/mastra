import { randomUUID } from 'node:crypto';
import { MastraPlatform } from '@mastra/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentChatSession } from './session';

// Drives AgentChatSession with a PlatformAgent against a real Platform (e.g. the dev monolith) and a real model.
// PLATFORM_AGENT_LIVE=1 MASTRA_PLATFORM_API_URL=... MASTRA_PLATFORM_ACCESS_TOKEN=... MASTRA_PROJECT_ID=... PLATFORM_AGENT_ID=... pnpm vitest run src/platform.live.test.ts
const live = !!process.env.PLATFORM_AGENT_LIVE;
const TIMEOUT = 120_000;

const agent = () =>
  new MastraPlatform({
    apiUrl: process.env.MASTRA_PLATFORM_API_URL,
    accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN,
  })
    .getProject(process.env.MASTRA_PROJECT_ID!)
    .getAgent(process.env.PLATFORM_AGENT_ID!);

const sessions: AgentChatSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

async function open(threadId: string, resourceId: string) {
  const session = new AgentChatSession({ agent: await agent(), resourceId, threadId });
  sessions.push(session);
  await session.start();
  return session;
}

const replies = (s: AgentChatSession) => s.state.items.filter(i => i.kind === 'assistant' && i.text.trim());

describe.skipIf(!live)('AgentChatSession on a PlatformAgent', () => {
  it(
    'two separate clients share one Platform thread',
    async () => {
      const threadId = randomUUID();
      const resourceId = `tui-${randomUUID()}`;
      const a = await open(threadId, resourceId);
      const b = await open(threadId, resourceId);

      await a.send('Reply with exactly the word: pineapple');

      await vi.waitFor(
        () =>
          expect(
            replies(b)
              .map(i => i.text.toLowerCase())
              .join(''),
          ).toContain('pineapple'),
        {
          timeout: 90_000,
          interval: 250,
        },
      );
      await vi.waitFor(() => expect(a.state.runId).toBeNull(), { timeout: 30_000 });
      expect(b.state.items.find(i => i.kind === 'user')).toMatchObject({
        text: 'Reply with exactly the word: pineapple',
      });

      const late = await open(threadId, resourceId);
      expect(replies(late).length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );

  it(
    'pauses for approval and resumes when the user approves',
    async () => {
      const threadId = randomUUID();
      const resourceId = `tui-${randomUUID()}`;
      const s = await open(threadId, resourceId);
      const watcher = await open(threadId, resourceId);

      await s.agent.sendMessage('Call the list_agents tool now, then summarize the result in one sentence.', {
        resourceId,
        threadId,
        ifIdle: { streamOptions: { requireToolApproval: true } },
      });

      await vi.waitFor(() => expect(watcher.state.pendingApproval).not.toBeNull(), { timeout: 90_000, interval: 250 });
      await watcher.respondToApproval(true);

      await vi.waitFor(() => expect(s.state.items.some(i => i.kind === 'tool' && i.status === 'done')).toBe(true), {
        timeout: 90_000,
        interval: 250,
      });
      expect(s.state.pendingApproval).toBeNull();
    },
    TIMEOUT,
  );
});
