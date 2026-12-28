import { randomUUID } from 'node:crypto';
import type { MastraProject, PlatformAgent } from '@mastra/platform';
import { errorState, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { Screen } from './components/screen.js';
import type { Env } from './components/screen.js';
import { block, columns, fitLine, paint } from './components/style.js';
import { describeError, safeText } from './conversation.js';
import { askPrompt } from './editor/editor-session.js';
import type { SandboxExec } from './editor/exec.js';
import { threadSandboxWorkspace } from './editor/sandbox.js';
import { readChanges } from './follow/disk.js';
import type { FollowState } from './follow/view.js';
import type { MemoryLink, TraceLink } from './navigation.js';
import { AgentConfig } from './screens/agent-config.js';
import type { EditorSource, EditorView } from './screens/editor.js';
import { Schedules } from './screens/schedules.js';
import type { SchedulesHandlers } from './screens/schedules.js';
import { Thread } from './thread.js';

type Threads = Awaited<ReturnType<PlatformAgent['listThreads']>>['threads'];

/** The thread list starts under the "Threads" heading, the agent's name and a blank line. */
const THREAD_ROWS_TOP = 3;

export interface WorkspaceHandlers {
  onBack: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
  onMemory?: (link: Omit<MemoryLink, 'id'>) => void;
  openDialog: SchedulesHandlers['openDialog'];
  /** The name of another of the project's agents, for notes it sends this one. */
  agentName?: (agentId: string) => string | undefined;
  /**
   * Neovim over the source `build` returns, for the sandbox the agent works in for a thread; `build`
   * gets the sandbox commands Neovim runs with. Without it Ctrl+O says so.
   */
  editor?: (
    build: (reach: Pick<EditorSource, 'exec'>) => Omit<EditorSource, 'exec' | 'connect' | 'nvim' | 'nvimConfig'>,
  ) => EditorView;
  /** Runs a command in a sandbox, for following what an agent changes in its thread's sandbox. */
  exec?: (sandboxId: string) => SandboxExec;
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
  /** Neovim in each thread's sandbox once opened, kept so unsaved buffers survive going back to the chat. */
  #editors = new Map<string, EditorView>();
  /** The open thread's editor, rather than the conversation, has the content area. */
  #editing = false;
  /** Where the last render put the thread list, so clicks can land on a thread. */
  #listLayout?: { start: number; count: number; sideWidth: number };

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
          // The list is newest first, so a reload can reorder it: the cursor stays on its thread.
          const at = this.#choices()[this.#cursor]?.id;
          this.#threads = result.threads;
          this.#hasMore = result.hasMore;
          const index = at === undefined ? -1 : this.#choices().findIndex(choice => choice.id === at);
          if (index >= 0) this.#cursor = index;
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
        agentName: this.handlers.agentName,
        ...(this.handlers.exec ? { changes: this.#changes(agent, threadId, this.handlers.exec) } : {}),
      });
      this.#thread = thread;
      return () => thread.dispose();
    });
  }

  /** The open agent's name, once it has loaded. */
  get agentName(): string | undefined {
    return this.#agent?.name;
  }

  /**
   * Reads what the agent has changed on its sandbox's disk in one thread. The sandbox is looked up until
   * the agent has one, then kept; a read that fails looks it up again, since the sandbox may be gone.
   */
  #changes(agent: PlatformAgent, threadId: string, exec: (sandboxId: string) => SandboxExec) {
    const find = threadSandboxWorkspace({ agent, exec, resourceId: this.resourceId, threadId });
    let found: { sandboxId: string; cwd: string } | undefined;
    return async (): Promise<FollowState> => {
      found ??= await find();
      if (!found) return { status: 'no-sandbox' };
      try {
        return await readChanges(exec(found.sandboxId), found.cwd);
      } catch (error) {
        found = undefined;
        throw error;
      }
    };
  }

  /** Whether the configuration editor, rather than the conversation, has the content area. */
  get configuring(): boolean {
    return this.#configOpen;
  }

  /** The open thread's editor while it, rather than the conversation, has the content area. */
  get editor(): EditorView | undefined {
    return this.#editing ? this.#editors.get(this.#threadId) : undefined;
  }

  /** Back from the thread's editor to its conversation; Neovim keeps running. */
  closeEditor() {
    this.#editing = false;
    this.changed();
  }

  /** See `EditorView.settleUnsaved`, for every thread's editor. */
  settleUnsaved(): Promise<void> | undefined {
    const settling = [...this.#editors.values()].flatMap(editor => editor.settleUnsaved() ?? []);
    return settling.length ? Promise.all(settling).then(() => undefined) : undefined;
  }

  /** Opens Neovim in the sandbox the agent works in for the open thread. */
  #openEditor(agent: PlatformAgent) {
    const thread = this.#thread;
    if (!thread) return;
    const create = this.handlers.editor;
    if (!create) return thread.notify('The editor is not available here.');
    const threadId = this.#threadId;
    let editor = this.#editors.get(threadId);
    if (!editor) {
      editor = create(({ exec }) => ({
        workspace: threadSandboxWorkspace({
          agent,
          exec,
          resourceId: this.resourceId,
          threadId,
        }),
        label: `${agent.name}'s sandbox`,
        missing: `${agent.name} hasn't run a command in this thread yet, so it has no sandbox to open. Enter looks again.`,
        dirtyKey: `editor:${agent.id}:${threadId}`,
        ask: ask => {
          const { prompt, notice } = askPrompt(ask, 'your sandbox');
          this.#editing = false;
          if (this.#threadId === threadId) this.#thread?.prefill(prompt, notice);
          this.changed();
        },
      }));
      this.#editors.set(threadId, editor);
    }
    this.#editing = true;
    editor.open();
    this.changed();
  }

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
    this.#editing = false;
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
    if (this.editor) return this.editor.handleKey(data);
    if (isKey(data, 'ctrl+o')) return (this.#openEditor(this.#agent), true);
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

  /** A click on a thread opens it; a click on the conversation hands it the keys. */
  click(row: number, col: number): boolean {
    const layout = this.#listLayout;
    if (!layout || this.#schedules || this.#configOpen || this.editor) return false;
    if (col >= layout.sideWidth) {
      this.#sidebar = false;
      this.#thread?.click(row, col - layout.sideWidth);
      this.changed();
      return true;
    }
    const index = layout.start + row - THREAD_ROWS_TOP;
    const choice = row >= THREAD_ROWS_TOP && row - THREAD_ROWS_TOP < layout.count ? this.#choices()[index] : undefined;
    if (!choice) return false;
    this.#cursor = index;
    this.#open(choice.id || randomUUID());
    return true;
  }

  /** The wheel over the threads moves the selection through them; over the conversation it scrolls it. */
  wheel(direction: 1 | -1, _row: number, col: number): boolean {
    const layout = this.#listLayout;
    if (!layout || this.#schedules || this.#configOpen || this.editor) return false;
    if (col >= layout.sideWidth) return this.#thread?.wheel(direction) ?? false;
    const last = this.#choices().length - 1;
    this.#cursor = Math.max(0, Math.min(last, Math.min(this.#cursor, last) + direction));
    this.#sidebar = true;
    this.changed();
    return true;
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    this.#listLayout = undefined;
    const agent = this.#agent;
    if (!agent || !this.#thread) return stateView(theme, width, this.#state);
    if (this.#schedules) return this.#schedules.render(width, height, focused);
    if (this.#configOpen) return this.#configScreen(agent).render(width, height, focused);
    if (this.editor) return this.editor.render(width, height, focused);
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
    this.#listLayout = { start, count, sideWidth };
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
    for (const editor of this.#editors.values()) editor.dispose();
    this.#editors.clear();
    this.#closeSchedules();
    super.dispose();
  }
}
