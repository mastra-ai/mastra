import { Input, matchesKey } from '@earendil-works/pi-tui';
import type { Component, TUI } from '@earendil-works/pi-tui';
import type { PlatformProject } from '@mastra/platform';

import { agentModelLabel, timeAgo } from '@mastra/surface-engine';
import { PlatformFlow } from '@mastra/surface-engine/platform';
import type { PlatformAuth, PlatformStep } from '@mastra/surface-engine/platform';
import { ChatView } from '../chat';
import { theme } from '../theme';
import { Frame, picker, VCenter } from './screens';

const NEW = 'new' as const;
type Step<N extends PlatformStep['name']> = Extract<PlatformStep, { name: N }>;

/** Renders `PlatformFlow` steps with pi-tui. Navigation lives in the engine; this only draws and maps keys. */
export class PlatformApp {
  readonly flow: PlatformFlow;
  private onKey: (data: string) => boolean = () => false;
  private chat?: ChatView;
  private readonly removeListener: () => void;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly tui: TUI,
    auth: PlatformAuth,
    private readonly onExit: () => void,
  ) {
    this.flow = new PlatformFlow(auth);
    this.unsubscribe = this.flow.subscribe(step => this.render(step));
    this.removeListener = tui.addInputListener(data => {
      if (this.chat) return undefined;
      if (matchesKey(data, 'ctrl+c')) {
        this.onExit();
        return { consume: true };
      }
      return this.onKey(data) ? { consume: true } : undefined;
    });
  }

  async start() {
    this.render(this.flow.step);
    await this.flow.start();
  }

  dispose() {
    this.unsubscribe();
    this.removeListener();
    this.closeChat();
    this.flow.dispose();
  }

  private render(step: PlatformStep) {
    switch (step.name) {
      case 'loading':
        return this.show(new Frame([theme.fg('dim', loadingText(step))]));
      case 'error':
        return this.show(new Frame([theme.fg('error', `✗ ${step.message}`), theme.fg('dim', 'ctrl+c to quit')]));
      case 'home':
        return this.home(step);
      case 'sign-in':
        return this.show(
          new Frame([
            'We opened your browser so you can sign in.',
            theme.fg('dim', 'Nothing showed up? Open this link:'),
            theme.fg('accent', step.url),
            theme.fg('dim', "We'll take it from here once you're in… · ctrl+c to quit"),
          ]),
        );
      case 'projects': {
        const { frame, list } = picker<PlatformProject | typeof NEW>(
          `Hi ${step.creds.user.firstName ?? step.creds.user.email}! Which project are we working in?`,
          [
            { label: '＋ Create a new project', description: 'Start fresh with a name of your choosing', value: NEW },
            ...step.projects.map(p => ({ label: p.name, description: p.slug, value: p })),
          ],
          picked => void this.flow.pickProject(picked),
        );
        return this.show(frame, list);
      }
      case 'new-project':
        return this.prompt(
          [],
          'What should we call your new project?',
          name => this.flow.createProject(name),
          step.error,
        );
      case 'agents': {
        const { frame, list } = picker(
          `Who would you like to talk to in ${step.project.name}?`,
          [
            { label: '＋ Create a new agent', description: 'Give it a name and tell it what to do', value: NEW },
            ...step.agents.map(a => ({ label: a.name, description: a.id, value: a.id })),
          ],
          picked => void this.flow.pickAgent(picked),
          true,
        );
        return this.show(frame, list, this.escBack);
      }
      case 'new-agent': {
        const intro = step.hasAgents
          ? []
          : [theme.fg('dim', `${step.project.name} doesn't have any agents yet. Let's create one.`)];
        const question =
          step.agentName === undefined ? 'What should we call your agent?' : `What should ${step.agentName} do?`;
        return this.prompt(intro, question, value => this.flow.submitAgent(value), step.error);
      }
      case 'threads': {
        const { conversation } = step;
        const { frame, list } = picker(
          `Pick up where you left off with ${conversation.agent.name}?`,
          [
            { label: '＋ Start a new conversation', description: 'A fresh thread', value: NEW },
            ...step.threads.map(t => ({
              label: t.title ?? 'Untitled conversation',
              description: timeAgo(t.updatedAt),
              value: t.id,
            })),
          ],
          picked => void this.flow.openThread(conversation, picked === NEW ? undefined : picked),
          true,
        );
        return this.show(frame, list, this.escBack);
      }
      case 'chat':
        return this.openChat(step);
    }
  }

  private escBack = (data: string) => {
    if (!matchesKey(data, 'escape')) return false;
    void this.flow.back();
    return true;
  };

  private home(step: Step<'home'>) {
    const lines = step.saved
      ? [
          theme.fg('dim', 'Your agents are ready when you are.'),
          `Press ${theme.bold(theme.fg('accent', 'Enter'))} to jump back in as ${theme.bold(step.saved.user.email)}`,
          theme.fg('dim', 's to switch accounts · ctrl+c to quit'),
        ]
      : [
          theme.fg('dim', 'Talk to your agents, right from your terminal.'),
          `Press ${theme.bold(theme.fg('accent', 'Enter'))} to sign in and get started`,
          theme.fg('dim', 'ctrl+c to quit'),
        ];
    this.show(new Frame(lines, { hero: true }), null, data => {
      if (matchesKey(data, 'enter')) void this.flow.enter();
      else if (step.saved && data === 's') void this.flow.enter({ switchAccount: true });
      else return false;
      return true;
    });
  }

  private prompt(lines: string[], question: string, onSubmit: (value: string) => unknown, error?: string) {
    const input = new Input();
    input.onSubmit = value => value.trim() && void onSubmit(value.trim());
    const content: (Component | string)[] = [...lines, question, input];
    if (error) content.push(theme.fg('error', `✗ ${error}`));
    content.push(theme.fg('dim', 'enter to continue · esc to go back · ctrl+c to quit'));
    this.show(new Frame(content, { width: 60 }), input, this.escBack);
  }

  private show(screen: Component, focus: Component | null = null, onKey: (data: string) => boolean = () => false) {
    this.closeChat();
    this.onKey = onKey;
    this.tui.clear();
    this.tui.addChild(new VCenter(screen, () => this.tui.terminal.rows));
    this.tui.setFocus(focus);
    this.tui.requestRender(true);
  }

  private openChat({ conversation, session }: Step<'chat'>) {
    const view = new ChatView(this.tui, {
      session,
      title: conversation.agent.name,
      info: [`Project: ${conversation.project.name}`, `Thread: ${session.threadId}`],
      onExit: this.onExit,
      commands: {
        threads: { description: 'Switch to another conversation', run: () => void this.flow.showThreads() },
        new: { description: 'Start a new conversation', run: () => void this.flow.openThread(conversation) },
      },
    });
    this.closeChat();
    this.onKey = () => false;
    this.tui.clear();
    this.tui.addChild(view);
    this.tui.setFocus(view.editor);
    this.tui.requestRender(true);
    this.chat = view;
    void agentModelLabel(conversation.agent).then(model => {
      if (this.chat === view) view.setModel(model);
    });
  }

  private closeChat() {
    this.chat?.dispose();
    this.chat = undefined;
  }
}

function loadingText(step: Step<'loading'>): string {
  switch (step.task) {
    case 'restore':
      return 'Getting things ready…';
    case 'projects':
      return 'Finding your projects…';
    case 'create-project':
      return `Creating ${step.label}…`;
    case 'agents':
      return `Gathering the agents in ${step.label}…`;
    case 'create-agent':
      return `Bringing ${step.label} to life…`;
    case 'threads':
      return 'Looking up your conversations…';
    case 'chat':
      return 'Starting your conversation…';
  }
}
