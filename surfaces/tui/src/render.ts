import { randomUUID } from 'node:crypto';
import { ProcessTerminal, TUI } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';

import { AgentChatSession, agentModelLabel } from '@mastra/surface-engine';
import type { ThreadAgent } from '@mastra/surface-engine';
import { ChatView } from './chat';
import { applyTerminalTheme } from './detect-theme';

export interface RenderTUIOptions {
  /** A local `Agent` or a `PlatformAgent`. */
  agent: ThreadAgent & { name: string };
  resourceId: string;
  /** Thread to attach to. A new thread is created when omitted. */
  threadId?: string;
  /** Defaults to the process terminal. */
  terminal?: Terminal;
}

export interface RenderedTUI {
  session: AgentChatSession;
  tui: TUI;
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
  if (!options.terminal) await applyTerminalTheme();
  const tui = new TUI(options.terminal ?? new ProcessTerminal());

  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => (resolveClosed = resolve));
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    view.dispose();
    session.close();
    tui.stop();
    resolveClosed();
  };

  const view = new ChatView(tui, { session, title: options.agent.name, onExit: stop });
  tui.addChild(view);
  void agentModelLabel(options.agent).then(model => view.setModel(model));
  tui.start();
  try {
    await session.start();
  } catch (error) {
    stop();
    throw error;
  }
  return { session, tui, closed, stop };
}
