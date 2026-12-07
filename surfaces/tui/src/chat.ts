import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, resolve } from 'node:path';

import {
  CombinedAutocompleteProvider,
  Container,
  matchesKey,
  Spacer,
  Text,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type { Component, TUI } from '@earendil-works/pi-tui';

import type { AgentChatSession, ChatAttachment, ChatItem, ChatState } from '@mastra/surface-engine';
import { readClipboardImage } from './clipboard';
import { AssistantMessageComponent } from './components/assistant-message';
import { HeaderComponent } from './components/banner';
import { getSpacingBetweenComponents } from './components/chat-spacing';
import { CustomEditor } from './components/custom-editor';
import { PromptMenu, PromptQuestion } from './components/prompt-menu';
import { card } from './components/surface';
import { TaskProgressComponent } from './components/task-progress';
import { ToolCallComponent } from './components/tool-call';
import { UserMessageComponent } from './components/user-message';
import { detectFdPath } from './fd';
import { formatStatusDuration } from './status-duration';
import { getEditorTheme, theme } from './theme';

export interface ChatCommand {
  description: string;
  /** Runs with the text after the command name, e.g. `ship it` for `/goal ship it`. */
  run: (args: string, view: ChatView) => void | Promise<void>;
}

export interface ChatViewOptions {
  session: AgentChatSession;
  title: string;
  /** Muted lines beside the header logo, e.g. project and agent. */
  info?: string[] | (() => string[]);
  /** Shown at the end of the status line when the thread has no title yet, e.g. the project name. */
  location?: string;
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
  private readonly tasks = new TaskProgressComponent();
  private readonly status = new Text('', 1, 0);
  private readonly errorText = new Text('', 1, 0);
  private readonly cleanup: (() => void)[] = [];
  private model?: string;
  private progressNotice = false;
  private picking = false;
  private lastCtrlC = 0;
  private toolsExpanded = false;
  /** Holds the editor, or a menu opened in its place. */
  private readonly slot = new Container();

  constructor(
    private readonly tui: TUI,
    private readonly options: ChatViewOptions,
  ) {
    super();
    const commands = { ...options.commands, ...this.builtins };
    this.editor = new CustomEditor(tui, getEditorTheme());
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        Object.entries(commands).map(([name, command]) => ({ name, description: command.description })),
        process.cwd(),
        detectFdPath(),
      ),
    );
    this.editor.onSubmit = text => this.submit(text);

    this.addChild(new Spacer(1));
    this.addChild(
      new HeaderComponent(() => ({
        appName: options.title,
        info: typeof options.info === 'function' ? options.info() : (options.info ?? []),
      })),
    );
    this.addChild(new Spacer(1));
    this.addChild(this.transcript);
    this.addChild(this.errorText);
    this.addChild(new Spacer(1));
    this.addChild(this.tasks);
    this.addChild(this.working);
    this.slot.addChild(this.editor);
    this.addChild(this.slot);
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

  /** Redraws the Working timer each second while a run is active. */
  private ticker?: ReturnType<typeof setInterval>;

  private tick() {
    if (this.state.runId && !this.ticker) {
      this.ticker = setInterval(() => {
        this.working.setText(this.workingLine());
        this.tui.requestRender();
      }, 1000);
    } else if (!this.state.runId && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
  }

  dispose() {
    if (this.ticker) clearInterval(this.ticker);
    for (const fn of this.cleanup.splice(0)) fn();
  }

  private get state(): ChatState {
    return this.options.session.state;
  }

  private handleKey(data: string) {
    if (matchesKey(data, 'ctrl+c')) {
      const now = Date.now();
      if (now - this.lastCtrlC < 2000) {
        this.options.onExit();
      } else if (this.state.runId) {
        this.options.session.abort();
      } else if (this.editor.getText()) {
        this.editor.setText('');
      } else {
        this.notice('Press Ctrl+C again to exit');
      }
      this.lastCtrlC = now;
      return { consume: true };
    }
    if (this.picking) return undefined;
    if (matchesKey(data, 'ctrl+d')) {
      if (!this.editor.getText()) this.options.onExit();
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+t')) {
      this.hideReasoning = !this.hideReasoning;
      this.notice(this.hideReasoning ? 'Reasoning hidden' : 'Reasoning shown');
      this.sync();
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+f')) {
      const text = this.editor.getText();
      this.editor.setText('');
      this.submit(text, { followUp: true });
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+v') || matchesKey(data, 'alt+v')) {
      const image = readClipboardImage();
      if (!image) return undefined;
      this.attachments.push(image);
      this.notice(`Attached to your next message: ${this.attachments.map(a => a.filename).join(', ')}`);
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+e')) {
      this.toolsExpanded = !this.toolsExpanded;
      for (const { component } of this.rendered.values())
        if (component instanceof ToolCallComponent) component.expanded = this.toolsExpanded;
      this.tui.requestRender();
      return { consume: true };
    }
    if (this.state.pendingApproval && (data === 'y' || data === 'n' || matchesKey(data, 'escape'))) {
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

  private hideReasoning = false;

  private submit(text: string, options: { followUp?: boolean } = {}) {
    const message = text.trim();
    if (!message) return;
    this.fail(null);
    this.editor.addToHistory(message);
    const [, name = '', args = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(message) ?? [];
    const command = name ? (this.options.commands?.[name] ?? this.builtins[name]) : undefined;
    if (command) {
      void Promise.resolve()
        .then(() => command.run(args.trim(), this))
        .catch(e => this.fail(e));
      return;
    }
    if (name && !message.includes(' ')) return this.fail(`Unknown command ${message}`);
    const attachments = this.attachments;
    this.attachments = [];
    this.notice(null);
    this.options.session.send(message, attachments, options).catch(e => this.fail(e));
  }

  private attachments: ChatAttachment[] = [];

  private readonly builtins: Record<string, ChatCommand> = {
    answer: {
      description: "Reply to the agent's pending question",
      run: () => {
        if (!this.state.pendingSuspension) return this.notice('Nothing is waiting for an answer');
        void this.answerSuspension();
      },
    },
    help: {
      description: 'List commands and keys',
      run: (_args, chat) => {
        const commands = { ...this.options.commands, ...this.builtins };
        const keys: [string, string][] = [
          ['Enter', 'send (steers the run while the agent is working)'],
          ['Ctrl+F', 'queue a follow-up to run after the current run'],
          ['Ctrl+T', 'show / hide reasoning'],
          ['Ctrl+V', 'attach an image from the clipboard'],
          ['Ctrl+D', 'exit (when the prompt is empty)'],
          ['Shift+Enter', 'new line'],
          ['↑ / ↓', 'previous / next prompt'],
          ['@', 'mention a file'],
          ['Esc', 'stop the run, or close a menu'],
          ['Ctrl+E', 'expand / collapse tool output'],
          ['Ctrl+C', 'clear input or stop the run; twice to exit'],
          ['y / n', 'allow / deny a tool call'],
        ];
        const width = Math.max(...Object.keys(commands).map(n => n.length + 1), ...keys.map(([k]) => k.length)) + 2;
        chat.notice(
          [
            'Commands',
            ...Object.entries(commands)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, c]) => `  ${theme.fg('accent', `/${name}`.padEnd(width))}${c.description}`),
            '',
            'Keys',
            ...keys.map(([k, d]) => `  ${theme.fg('accent', k.padEnd(width))}${d}`),
          ].join('\n'),
        );
      },
    },
    cost: {
      description: 'Show token usage for this session',
      run: (_args, chat) => {
        const { usage } = this.state;
        const rows: [string, number][] = [
          ['Input', usage.input],
          ['  cached', usage.cached],
          ['Output', usage.output],
          ['  reasoning', usage.reasoning],
          ['Total', usage.input + usage.output],
          ['Last prompt', usage.context],
        ];
        chat.notice(
          [
            `Token usage · ${usage.steps} step${usage.steps === 1 ? '' : 's'}`,
            ...rows.map(([k, v]) => `  ${theme.fg('accent', k.padEnd(14))}${v.toLocaleString()}`),
          ].join('\n'),
        );
      },
    },
    attach: {
      description: 'Attach a file to your next message (/attach clear to drop them)',
      run: async (args, chat) => {
        if (args === 'clear') {
          this.attachments = [];
          return chat.notice('Attachments cleared');
        }
        if (!args) return chat.notice('Usage: /attach <path>');
        const path = resolve(args.replace(/^~(?=\/|$)/, homedir()));
        const data = await readFile(path);
        this.attachments.push({
          filename: basename(path),
          mediaType: mediaTypeOf(path),
          data: data.toString('base64'),
        });
        chat.notice(`Attached to your next message: ${this.attachments.map(a => a.filename).join(', ')}`);
      },
    },
    think: {
      description: 'Set reasoning effort: /think low|medium|high|default',
      run: async (args, chat) => {
        const settings = this.options.session.runSettings;
        let level = args.toLowerCase();
        if (!level) {
          const picked = await chat.pick(
            'Reasoning effort',
            [
              { label: 'Agent default', description: "the agent's own setting", value: 'default' },
              { label: 'Low', description: 'light reasoning', value: 'low' },
              { label: 'Medium', description: 'balanced reasoning', value: 'medium' },
              { label: 'High', description: 'deep reasoning', value: 'high' },
            ] as const,
            settings.thinking ?? 'default',
          );
          if (!picked) return;
          level = picked;
        }
        if (level === 'default') delete settings.thinking;
        else if (level === 'low' || level === 'medium' || level === 'high') settings.thinking = level;
        else return chat.notice('Usage: /think low|medium|high|default');
        chat.notice(`Thinking: ${settings.thinking ?? 'agent default'} — applies from your next message`);
        this.sync();
      },
    },
    settings: {
      description: 'Set tool approval, thinking, temperature, and max steps for your runs',
      run: async (_args, chat) => {
        const settings = this.options.session.runSettings;
        let last: 'temperature' | 'maxSteps' | 'approval' | 'thinking' | undefined;
        for (;;) {
          const choice = await chat.pick(
            'Run settings',
            [
              {
                label: 'Approve tools',
                description: settings.requireToolApproval ? 'ask before every tool call' : 'agent default',
                value: 'approval',
              },
              { label: 'Thinking', description: settings.thinking ?? 'agent default', value: 'thinking' },
              {
                label: 'Temperature',
                description: settings.temperature?.toString() ?? 'model default',
                value: 'temperature',
              },
              { label: 'Max steps', description: settings.maxSteps?.toString() ?? 'agent default', value: 'maxSteps' },
            ] as const,
            last,
          );
          if (!choice) return;
          last = choice;
          if (choice === 'approval') {
            settings.requireToolApproval = !settings.requireToolApproval;
            continue;
          }
          if (choice === 'thinking') {
            const order = [undefined, 'low', 'medium', 'high'] as const;
            settings.thinking = order[(order.indexOf(settings.thinking) + 1) % order.length];
            if (!settings.thinking) delete settings.thinking;
            continue;
          }
          const value = await chat.ask(
            `${choice === 'temperature' ? 'Temperature (0-2' : 'Max steps (1-1000'}, empty for default)`,
            settings[choice]?.toString() ?? '',
          );
          if (value === undefined) continue;
          const n = Number(value);
          const valid = choice === 'temperature' ? n >= 0 && n <= 2 : Number.isInteger(n) && n >= 1 && n <= 1000;
          if (!value.trim()) delete settings[choice];
          else if (valid) settings[choice] = n;
          else chat.notice(`Not a valid ${choice}`);
        }
      },
    },
  };

  /** Shows a short note under the transcript; `null` clears it. Progress notes ending in `…` clear when a menu opens. */
  notice(text: string | null) {
    this.progressNotice = text?.endsWith('…') ?? false;
    this.errorText.setText(text == null ? '' : theme.fg('muted', `› ${text}`));
    this.tui.requestRender();
  }

  /**
   * Opens a menu in the prompt's place; resolves with the chosen value, or `undefined` on esc.
   * `initial` puts the cursor on that option, so a menu reopened after an edit stays where it was.
   */
  pick<T>(title: string, options: { label: string; description?: string; value: T }[], initial?: unknown) {
    return new Promise<T | undefined>(resolve => {
      const start = options.findIndex(o => o.value === initial);
      const menu = new PromptMenu(
        title,
        options.map((o, i) => ({ value: String(i), label: o.label, description: o.description })),
        value => {
          this.closeSlot(menu);
          resolve(value === undefined ? undefined : options[Number(value)]!.value);
        },
        start === -1 ? undefined : String(start),
      );
      this.openSlot(menu);
    });
  }

  /** Opens a multi-select in the prompt's place; resolves with the final selection, or `undefined` on esc. */
  pickMany(title: string, options: { key: string; label: string; description?: string }[], selected: Set<string>) {
    const next = new Set(selected);
    const label = (o: { key: string; label: string }) => `${next.has(o.key) ? '● ' : '○ '}${o.label}`;
    return new Promise<Set<string> | undefined>(resolve => {
      const menu = new PromptMenu(
        title,
        options.map(o => ({ value: o.key, label: label(o), description: o.description })),
        value => {
          this.closeSlot(menu);
          resolve(value === undefined ? undefined : next);
        },
      );
      menu.onToggle = key => {
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return label(options.find(o => o.key === key)!);
      };
      this.openSlot(menu);
    });
  }

  /** Asks for a line of text in the prompt's place; resolves with it, or `undefined` on esc. */
  ask(title: string, initial = '') {
    return new Promise<string | undefined>(resolve => {
      const question = new PromptQuestion(title, initial, value => {
        this.closeSlot(question);
        resolve(value);
      });
      this.openSlot(question);
    });
  }

  private openSlot(component: Component) {
    this.picking = true;
    if (this.progressNotice) this.notice(null);
    this.slot.clear();
    this.slot.addChild(component);
    this.tui.setFocus(component);
    this.tui.requestRender();
  }

  private closeSlot(component: Component) {
    if (!this.slot.children.includes(component)) return;
    this.picking = false;
    this.slot.clear();
    this.slot.addChild(this.editor);
    this.tui.setFocus(this.editor);
    this.tui.requestRender();
  }

  private fail(e: unknown) {
    this.progressNotice = false;
    this.errorText.setText(e == null ? '' : theme.fg('error', `✗ ${e instanceof Error ? e.message : String(e)}`));
    this.tui.requestRender();
  }

  private answering: string | null = null;

  /** Prompts for a suspended tool's answer (ask_user, submit_plan, …) and resumes the run with it. */
  private async answerSuspension() {
    const pending = this.state.pendingSuspension;
    if (!pending || this.answering === pending.toolCallId) return;
    this.answering = pending.toolCallId;
    const payload = (pending.payload ?? {}) as { question?: string; options?: { label: string }[]; path?: string };
    let answer: unknown;
    if (pending.toolName === 'ask_user') {
      const question = payload.question ?? 'The agent has a question';
      answer = payload.options?.length
        ? await this.pick(
            question,
            payload.options.map(o => ({ value: o.label, label: o.label })),
          )
        : await this.ask(question);
    } else if (pending.toolName === 'submit_plan') {
      const written = this.state.items.findLast(
        i => i.kind === 'tool' && (i.args as { path?: string } | null)?.path === payload.path,
      );
      const plan = written?.kind === 'tool' ? (written.args as { content?: string }).content : undefined;
      if (plan) this.notice(plan.trim());
      const action = await this.pick(`Plan ready${payload.path ? `: ${payload.path}` : ''}`, [
        { value: 'approved', label: 'Approve' },
        { value: 'rejected', label: 'Request changes' },
      ]);
      if (action === 'rejected') {
        const feedback = await this.ask('What should change?');
        answer = { action, ...(feedback ? { feedback } : {}) };
      } else if (action) answer = { action };
    } else {
      const raw = await this.ask(`${pending.toolName} is waiting for input (JSON or text)`);
      if (raw !== undefined) {
        try {
          answer = JSON.parse(raw);
        } catch {
          answer = raw;
        }
      }
    }
    this.answering = null;
    if (answer === undefined) {
      this.notice('Answer skipped — esc again to stop the run, or /answer to reply');
      return;
    }
    await this.options.session.resume(answer).catch(e => this.fail(e));
  }

  private sync() {
    if (this.state.pendingSuspension && !this.answering && !this.picking) void this.answerSuspension();
    const { items } = this.state;
    this.tasks.tasks = this.state.tasks;
    this.transcript.clear();
    for (const item of items) {
      if (item.kind === 'reasoning' && this.hideReasoning) continue;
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
    this.tick();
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
    if (item.kind === 'tool') {
      const tool = new ToolCallComponent(item);
      tool.expanded = this.toolsExpanded;
      return { component: tool, update: (i: ChatItem) => tool.update(i as typeof item) };
    }
    const text = new Text('', 1, 0);
    const line = (i: ChatItem) => {
      if (i.kind === 'reasoning') return theme.italic(theme.fg('dim', i.text.trim()));
      if (i.kind === 'error') return theme.fg('error', `✗ ${i.text}`);
      return '';
    };
    return { component: text, update: (i: ChatItem) => text.setText(line(i)) };
  }

  /** Row above the prompt: approval request or run progress. */
  private workingLine() {
    const { pendingApproval, runId } = this.state;
    if (pendingApproval) {
      const key = (k: string, label: string) => `${theme.bold(theme.fg('warning', k))} ${theme.fg('muted', label)}`;
      return card(theme.getTheme().warning, [
        `${theme.bold(theme.fg('text', `Allow ${pendingApproval.toolName}?`))}   ${[key('y', 'yes'), key('n', 'no')].join(theme.fg('dim', '  ·  '))}`,
      ]).join('\n');
    }
    if (this.state.pendingSuspension)
      return theme.fg('warning', ` ? ${this.state.pendingSuspension.toolName} is waiting for your answer`);
    if (runId) {
      const started = this.state.runStartedAt;
      const elapsed = started
        ? theme.fg('dim', ` ${formatStatusDuration(Date.now() - started, { includeSeconds: true })}`)
        : '';
      const now = Date.now();
      const { lastChunkAt, streaming } = this.state;
      const quiet = lastChunkAt ? now - lastChunkAt : 0;
      let detail = '';
      if (quiet >= 10_000)
        detail = theme.fg('warning', ` · no output for ${formatStatusDuration(quiet, { includeSeconds: true })}`);
      else if (streaming && now - streaming.startedAt >= 1000)
        // ~4 characters per token.
        detail = theme.fg('dim', ` · ${Math.round(streaming.chars / 4 / ((now - streaming.startedAt) / 1000))} tok/s`);
      return `${theme.fg('warning', '• ')}${theme.bold(theme.fg('secondary', 'Working'))}${elapsed}${detail}${theme.fg('dim', ' · esc to stop')}`;
    }
    return '';
  }

  /**
   * Row under the prompt, like Mastra Code's: agent · model [last run] · goal · queued · tokens · title,
   * Parts drop from the right until the row fits.
   */
  private statusLine() {
    const { lastRun, goal, queued, usage, title, runId } = this.state;
    const parts: string[] = [theme.fg('accent', theme.bold(this.options.title))];
    if (this.model) {
      let model = theme.fg('text', this.model);
      if (lastRun && !runId) {
        const icon = lastRun.outcome === 'failed' ? ' ×' : lastRun.outcome === 'aborted' ? '' : ' ✓';
        const tone = lastRun.outcome === 'failed' ? 'error' : lastRun.outcome === 'aborted' ? 'warning' : 'success';
        model += ' ' + theme.fg(tone, formatStatusDuration(lastRun.durationMs, { includeSeconds: true }) + icon);
      }
      const { thinking } = this.options.session.runSettings;
      if (thinking) model += theme.fg('muted', ` think:${thinking}`);
      parts.push(model);
    }
    if (goal) {
      // Stored active time only advances between runs; add the run in progress, like Mastra Code.
      const running = this.state.runStartedAt ? Date.now() - this.state.runStartedAt : 0;
      const ms = goal.activeDurationMs === undefined ? Date.now() - goal.startedAt : goal.activeDurationMs + running;
      parts.push(theme.fg('success', `goal ${ms < 60_000 ? '<1m' : formatStatusDuration(ms)}`));
    }
    if (queued) parts.push(theme.fg('warning', `${queued} queued`));
    const { memory } = this.state;
    if (memory) {
      // Like Mastra Code: unobserved messages / observation threshold, and how full the window is overall.
      const used = memory.messageTokens + memory.observationTokens;
      const pct = Math.round((used / (memory.messageThreshold + memory.observationThreshold)) * 100);
      const tone = pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'muted';
      parts.push(
        `${theme.fg('text', tokens(memory.messageTokens))}${theme.fg('muted', `/${tokens(memory.messageThreshold)}↓`)} ${theme.fg(tone, `${pct}%`)}`,
      );
    } else {
      parts.push(theme.fg('muted', `${tokens(usage.context)} ctx · ${tokens(usage.output)} out`));
    }
    const place = title ?? this.options.location;
    if (place) parts.push(theme.fg('muted', place));
    const sep = theme.fg('dim', ' · ');
    const width = this.tui.terminal.columns - 2;
    while (parts.length > 1 && visibleWidth(parts.join(sep)) > width) parts.pop();
    return parts.join(sep);
  }
}

function tokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.html': 'text/html',
};

function mediaTypeOf(path: string) {
  return MEDIA_TYPES[extname(path).toLowerCase()] ?? 'text/plain';
}
