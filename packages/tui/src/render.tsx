import { randomUUID } from 'node:crypto';
import { createCliRenderer } from '@opentui/core';
import type { CliRenderer } from '@opentui/core';
import { createRoot, flushSync } from '@opentui/react';

import { ChatApp } from './app';
import { AgentChatSession } from './session';
import type { ThreadAgent } from './session';

export interface RenderTUIOptions {
  /** A local `Agent` or a `PlatformAgent`. */
  agent: ThreadAgent & { name: string };
  resourceId: string;
  /** Thread to attach to. A new thread is created when omitted. */
  threadId?: string;
  /** Defaults to a renderer on the process terminal. */
  renderer?: CliRenderer;
}

export interface RenderedTUI {
  session: AgentChatSession;
  renderer: CliRenderer;
  /** Resolves when the user exits or `stop()` is called. */
  closed: Promise<void>;
  stop(): void;
}

/**
 * Renders a terminal chat for an agent thread. Works the same for a local `Agent` and a `PlatformAgent`:
 * every client attached to the thread sees the same messages, runs, and approvals.
 * Resolves once the thread history is loaded and the subscription is live.
 */
export async function renderTUI(options: RenderTUIOptions): Promise<RenderedTUI> {
  const session = new AgentChatSession({
    agent: options.agent,
    resourceId: options.resourceId,
    threadId: options.threadId ?? randomUUID(),
  });
  const renderer = options.renderer ?? (await createCliRenderer({ exitOnCtrlC: false }));
  const root = createRoot(renderer);

  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => (resolveClosed = resolve));
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    root.unmount();
    session.close();
    if (!options.renderer) renderer.destroy();
    resolveClosed();
  };

  flushSync(() => root.render(<ChatApp session={session} title={options.agent.name} onExit={stop} />));
  try {
    await session.start();
  } catch (error) {
    stop();
    throw error;
  }
  return { session, renderer, closed, stop };
}
