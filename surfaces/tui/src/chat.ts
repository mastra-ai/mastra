import {
  CombinedAutocompleteProvider,
  Container,
  matchesKey,
  Spacer,
  Text,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type { Component, TUI } from '@earendil-works/pi-tui';

import type { AgentChatSession, ChatItem, ChatState } from '@mastra/surface-engine';
import { AssistantMessageComponent } from './components/assistant-message';
import { HeaderComponent } from './components/banner';
import { getSpacingBetweenComponents } from './components/chat-spacing';
import { CustomEditor } from './components/custom-editor';
import { UserMessageComponent } from './components/user-message';
import { getEditorTheme, theme } from './theme';

type ToolItem = Extract<ChatItem, { kind: 'tool' }>;
const toolStatus: Record<ToolItem['status'], string> = {
  running: theme.fg('warning', 'running'),
  'awaiting-approval': theme.fg('accent', 'awaiting approval'),
  done: theme.fg('success', 'done'),
  error: theme.fg('error', 'failed'),
  declined: theme.fg('dim', 'declined'),
};

function preview(value: unknown) {
  const text = JSON.stringify(value) ?? '';
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

export interface ChatCommand {
  description: string;
  run: () => void;
}

export interface ChatViewOptions {
  session: AgentChatSession;
  title: string;
  /** Muted lines beside the header logo, e.g. project and agent. */
  info?: string[];
  onExit: () => void;
  /** Slash commands, e.g. `{ threads: { description, run } }` runs when the user sends `/threads`. */
  commands?: Record<string, ChatCommand>;
}

/** A chat transcript, status line, and editor for one agent thread. Call `dispose()` before dropping it. */
export class ChatView extends Container {
  readonly editor: CustomEditor;
  private readonly transcript = new Container();
  private readonly rendered = new Map<string, { component: Component; update: (item: ChatItem) => void }>();
  private readonly working = new Text('', 1, 0);
  private readonly status = new Text('', 1, 0);
  private readonly errorText = new Text('', 1, 0);
  private readonly cleanup: (() => void)[] = [];
  private model?: string;

  constructor(
    private readonly tui: TUI,
    private readonly options: ChatViewOptions,
  ) {
    super();
    const commands = options.commands ?? {};
    this.editor = new CustomEditor(tui, getEditorTheme());
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        Object.entries(commands).map(([name, command]) => ({ name, description: command.description })),
        process.cwd(),
      ),
    );
    this.editor.onSubmit = text => this.submit(text);

    this.addChild(new Spacer(1));
    this.addChild(new HeaderComponent({ appName: options.title, info: options.info ?? [] }));
    this.addChild(new Spacer(1));
    this.addChild(this.transcript);
    this.addChild(this.errorText);
    this.addChild(new Spacer(1));
    this.addChild(this.working);
    this.addChild(this.editor);
    this.addChild(this.status);

    this.cleanup.push(
      options.session.onChange(() => this.sync()),
      tui.addInputListener(data => this.handleKey(data)),
    );
    tui.setFocus(this.editor);
    this.sync();
  }

  /** Shows the agent's model, e.g. `openai/gpt-5`, in the status line. */
  setModel(model: string | undefined) {
    this.model = model;
    this.sync();
  }

  dispose() {
    for (const fn of this.cleanup.splice(0)) fn();
  }

  private get state(): ChatState {
    return this.options.session.state;
  }

  private handleKey(data: string) {
    if (matchesKey(data, 'ctrl+c')) {
      this.options.onExit();
      return { consume: true };
    }
    if (this.state.pendingApproval && (data === 'y' || data === 'n')) {
      this.options.session.respondToApproval(data === 'y').catch(e => this.fail(e));
      return { consume: true };
    }
    if (this.state.pendingApproval) return { consume: true };
    if (matchesKey(data, 'escape') && this.state.runId && !this.editor.isShowingAutocomplete()) {
      this.options.session.abort();
      return { consume: true };
    }
    return undefined;
  }

  private submit(text: string) {
    const message = text.trim();
    if (!message) return;
    this.fail(null);
    this.editor.addToHistory(message);
    const command = message.startsWith('/') ? this.options.commands?.[message.slice(1)] : undefined;
    if (command) return command.run();
    if (message.startsWith('/') && !message.includes(' ')) return this.fail(`Unknown command ${message}`);
    this.options.session.send(message).catch(e => this.fail(e));
  }

  private fail(e: unknown) {
    this.errorText.setText(e == null ? '' : theme.fg('error', `✗ ${e instanceof Error ? e.message : String(e)}`));
    this.tui.requestRender();
  }

  private sync() {
    const { items } = this.state;
    this.transcript.clear();
    for (const item of items) {
      let entry = this.rendered.get(item.id);
      if (!entry) {
        entry = this.create(item);
        this.rendered.set(item.id, entry);
      }
      entry.update(item);
      const prev = this.transcript.children.at(-1);
      if (prev && getSpacingBetweenComponents(prev, entry.component)) this.transcript.addChild(new Spacer(1));
      this.transcript.addChild(entry.component);
    }
    this.working.setText(this.workingLine());
    this.status.setText(this.statusLine());
    this.tui.requestRender();
  }

  private create(item: ChatItem) {
    if (item.kind === 'assistant') {
      const message = new AssistantMessageComponent();
      return {
        component: message,
        update: (i: ChatItem) => message.updateRenderParts([{ kind: 'text', text: (i as typeof item).text }]),
      };
    }
    if (item.kind === 'user') return { component: new UserMessageComponent(item.text), update: () => {} };
    const text = new Text('', 1, 0);
    const line = (i: ChatItem) => {
      switch (i.kind) {
        case 'tool':
          return `${theme.fg('dim', '⚙ ')}${theme.bold(i.toolName)} ${theme.fg('dim', preview(i.args))} ${toolStatus[i.status]}`;
        case 'error':
          return theme.fg('error', `✗ ${i.text}`);
        default:
          return '';
      }
    };
    return { component: text, update: (i: ChatItem) => text.setText(line(i)) };
  }

  /** Row above the prompt: approval request or run progress. */
  private workingLine() {
    const { pendingApproval, runId } = this.state;
    if (pendingApproval) {
      return theme.fg(
        'accent',
        `Allow ${theme.bold(pendingApproval.toolName)} ${preview(pendingApproval.args)}? ${theme.bold('[y]es / [n]o')}`,
      );
    }
    if (runId)
      return `${theme.fg('warning', '• ')}${theme.bold(theme.fg('secondary', 'Working'))}${theme.fg('dim', ' · esc to stop')}`;
    return '';
  }

  /** Row under the prompt: agent · thread on the left, key hints on the right. */
  private statusLine() {
    const sep = theme.fg('dim', ' · ');
    const left = [
      theme.fg('accent', theme.bold(this.options.title)),
      ...(this.model ? [theme.fg('text', this.model)] : []),
      theme.fg('muted', this.options.session.threadId),
    ].join(sep);
    const names = Object.keys(this.options.commands ?? {});
    const right = theme.fg('dim', [...names.map(c => `/${c}`), 'ctrl+c exit'].join('  '));
    const width = this.tui.terminal.columns - 2;
    const gap = width - visibleWidth(left) - visibleWidth(right);
    return gap >= 2 ? left + ' '.repeat(gap) + right : left;
  }
}
