import { randomUUID } from 'node:crypto';
import type { MastraProject, PlatformAgent } from '@mastra/platform';
import { errorState, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { Screen } from './components/screen.js';
import type { Env } from './components/screen.js';
import { block, columns, fitLine, paint } from './components/style.js';
import { describeError, safeText } from './conversation.js';
import type { MemoryLink, TraceLink } from './navigation.js';
import { AgentConfig } from './screens/agent-config.js';
import { Schedules } from './screens/schedules.js';
import type { SchedulesHandlers } from './screens/schedules.js';
import { Thread } from './thread.js';

type Threads = Awaited<ReturnType<PlatformAgent['listThreads']>>['threads'];

export interface WorkspaceHandlers {
  onBack: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
  onMemory?: (link: Omit<MemoryLink, 'id'>) => void;
  openDialog: SchedulesHandlers['openDialog'];
}

/**
 * An agent's threads beside the open conversation. Drafts are kept per thread, and only the open
 * thread is subscribed; switching away detaches its observer without stopping a run.
 */
export class Workspace extends Screen {
  #agent?: PlatformAgent;
  #state: ViewState = { kind: 'loading', message: 'Loading agent…' };
  #threads: Threads = [];
  #threadId: string = randomUUID();
  #drafts: Record<string, string> = {};
  #cursor = 0;
  #sidebar = false;
  #revision = 0;
  #error = '';
  #hasMore = false;
  #perPage = 50;
  #thread?: Thread;
  /** Kept while the agent is open, so an unsaved draft survives going back to the chat. */
  #config?: AgentConfig;
  #configOpen: boolean;
  /** The agent's schedules in place of the conversation; read again each time they are opened. */
  #schedules?: Schedules;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    readonly agentId: string,
    private readonly resourceId: string,
    private readonly handlers: WorkspaceHandlers,
    options: { configure?: boolean; threadId?: string } = {},
  ) {
    super(env);
    this.#configOpen = options.configure ?? false;
    if (options.threadId) this.#threadId = options.threadId;
    this.changed();
  }

  protected override effects(): void {
    this.effect('agent', [], () => {
      let disposed = false;
      void this.project
        .getAgent(this.agentId)
        .then(agent => {
          if (disposed) return;
          this.#agent = agent;
          this.changed();
        })
        .catch(error => {
          if (disposed) return;
          this.#state = errorState(error);
          this.changed();
        });
      return () => {
        disposed = true;
      };
    });
    const agent = this.#agent;
    if (!agent) return;
    const unsent = Object.values(this.#drafts).filter(draft => draft.trim()).length;
    this.env.dirty.set(
      `drafts:${agent.id}`,
      unsent ? `${unsent} unsent ${unsent === 1 ? 'message' : 'messages'}` : undefined,
    );
    this.effect('threads', [agent, this.#revision, this.#perPage, this.refreshes], () => {
      let disposed = false;
      void agent
        .listThreads({ resourceId: this.resourceId, perPage: this.#perPage })
        .then(result => {
          if (disposed) return;
          this.#threads = result.threads;
          this.#hasMore = result.hasMore;
          this.#error = '';
          this.changed();
        })
        .catch(error => {
          if (disposed) return;
          this.#error = `${describeError(error)} · Showing the last loaded threads.`;
          this.changed();
        });
      return () => {
        disposed = true;
      };
    });
    this.effect('thread', [agent, this.#threadId], () => {
      const threadId = this.#threadId;
      const thread = new Thread(this.env, agent, this.resourceId, threadId, this.#drafts[threadId] ?? '', {
        onDraft: draft => {
          this.#drafts = { ...this.#drafts, [threadId]: draft };
          this.changed();
        },
        onSent: () => {
          this.#revision++;
          this.changed();
        },
        onDeleted: () => this.handlers.onBack(),
        onTrace: this.handlers.onTrace,
        onMemory: this.handlers.onMemory,
        onConfig: () => this.#openConfig(),
      });
      this.#thread = thread;
      return () => thread.dispose();
    });
  }

  /** Whether the configuration editor, rather than the conversation, has the content area. */
  get configuring(): boolean {
    return this.#configOpen;
  }

  /** Whether the agent's schedules, rather than the conversation, have the content area. */
  get scheduling(): boolean {
    return Boolean(this.#schedules);
  }

  #openConfig() {
    this.#closeSchedules();
    this.#configOpen = true;
    this.changed();
  }

  #openSchedules(agent: PlatformAgent) {
    this.#configOpen = false;
    this.#schedules ??= new Schedules(this.env, this.project, agent, this.resourceId, {
      openDialog: this.handlers.openDialog,
      onThread: threadId => this.openThread(threadId),
    });
    this.changed();
  }

  #closeSchedules() {
    this.#schedules?.dispose();
    this.#schedules = undefined;
  }

  #configScreen(agent: PlatformAgent): AgentConfig {
    this.#config ??= new AgentConfig(this.env, this.project, agent, {
      onSaved: () => {
        this.#revision++;
        this.changed();
      },
    });
    return this.#config;
  }

  #choices() {
    return [{ id: '', title: '+ New thread' as string | undefined }, ...this.#threads];
  }

  /** Shows one of the agent's threads with the person, in the conversation rather than the configuration. */
  openThread(threadId: string) {
    this.#configOpen = false;
    this.#closeSchedules();
    // It may be newer than the list: a delegation just made it.
    this.#revision++;
    this.#open(threadId);
  }

  #open(threadId: string) {
    this.#threadId = threadId;
    this.#sidebar = false;
    this.changed();
  }

  handleKey(data: string): boolean {
    if (!this.#agent) return false;
    if (this.#schedules) {
      if (this.#schedules.handleKey(data)) return true;
      if (!isKey(data, 'escape')) return false;
      this.#closeSchedules();
      this.changed();
      return true;
    }
    if (this.#configOpen) {
      if (this.#configScreen(this.#agent).handleKey(data)) return true;
      if (!isKey(data, 'escape')) return false;
      this.#configOpen = false;
      this.changed();
      return true;
    }
    if (isKey(data, 'ctrl+e')) return (this.#openConfig(), true);
    if (isKey(data, 'ctrl+t')) return (this.#openSchedules(this.#agent), true);
    if (isKey(data, 'ctrl+n')) {
      this.#open(randomUUID());
      return true;
    }
    // Tab moves chat → threads → navigation rail; Escape returns from threads to the chat.
    if (isKey(data, 'tab')) {
      const wasOpen = this.#sidebar;
      this.#sidebar = !wasOpen;
      this.changed();
      return !wasOpen;
    }
    if (!this.#sidebar) return this.#thread?.handleKey(data) ?? false;
    const choices = this.#choices();
    const selected = Math.min(this.#cursor, choices.length - 1);
    if (isKey(data, 'escape')) this.#sidebar = false;
    else if (isKey(data, 'up')) this.#cursor = Math.max(0, selected - 1);
    else if (isKey(data, 'down')) this.#cursor = Math.min(choices.length - 1, selected + 1);
    else if (data === 'm' && this.#hasMore) this.#perPage += 50;
    else if (isKey(data, 'enter')) return (this.#open(choices[selected]?.id || randomUUID()), true);
    else return false;
    this.changed();
    return true;
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const agent = this.#agent;
    if (!agent || !this.#thread) return stateView(theme, width, this.#state);
    if (this.#schedules) return this.#schedules.render(width, height, focused);
    if (this.#configOpen) return this.#configScreen(agent).render(width, height, focused);
    const choices = this.#choices();
    const selected = Math.min(this.#cursor, choices.length - 1);
    const count = Math.max(1, height - 5);
    const start = Math.max(0, selected - count + 1);
    const sideWidth = Math.min(32, Math.floor(width / 3));
    const sideActive = this.#sidebar && focused;
    const inner = sideWidth - 2;
    const rows = choices.slice(start, start + count).map((item, index) => {
      const isCursor = selected === start + index;
      const isOpen = item.id === this.#threadId;
      const text = `${isCursor ? '▸ ' : '  '}${this.#drafts[item.id]?.trim() ? '✎ ' : ''}${safeText(item.title || item.id)}`;
      return paint(fitLine(text, inner, sideActive && isCursor), {
        color: this.#sidebar && isCursor ? theme.accent : isOpen ? theme.text : theme.secondary,
        background: sideActive && isCursor ? theme.selectedBackground : undefined,
        bold: isOpen,
      });
    });
    const side = [
      paint('Threads', { color: sideActive ? theme.accent : theme.text, bold: true }),
      fitLine(paint(safeText(agent.name), { color: theme.muted }), inner),
      '',
      ...block(rows, count),
      fitLine(paint(this.#error, { color: theme.error }), inner),
      paint(
        this.#hasMore ? 'm more threads' : `${this.#threads.length} thread${this.#threads.length === 1 ? '' : 's'}`,
        { color: theme.muted },
      ),
    ];
    const border = paint('│', { color: sideActive ? theme.accent : theme.borderMuted });
    const sideLines = block(side, height).map(line => `${fitLine(line, inner, true)} ${border}`);
    const threadLines = this.#thread.render(width - sideWidth, height, focused && !this.#sidebar);
    return columns(
      [
        { lines: sideLines, width: sideWidth },
        { lines: threadLines, width: width - sideWidth },
      ],
      height,
    );
  }

  override dispose(): void {
    if (this.#agent) this.env.dirty.set(`drafts:${this.#agent.id}`, undefined);
    if (this.#agent) this.env.dirty.set(`config:${this.#agent.id}`, undefined);
    this.#config?.dispose();
    this.#closeSchedules();
    super.dispose();
  }
}
