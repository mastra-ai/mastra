import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname } from 'node:path';

import { Input, matchesKey } from '@earendil-works/pi-tui';
import type { Component, TUI } from '@earendil-works/pi-tui';
import { MastraPlatformError } from '@mastra/platform';
import type { PlatformEnvironmentOptions, PlatformProject } from '@mastra/platform';
import { createGitHubBotInBrowser, installGitHubBotInBrowser, openBrowser } from '@mastra/platform/auth';

import { agentModelLabel, timeAgo } from '@mastra/surface-engine';
import { PlatformFlow } from '@mastra/surface-engine/platform';
import type { PlatformAuth, PlatformStep } from '@mastra/surface-engine/platform';
import { ChatView } from '../chat';
import { theme } from '../theme';
import {
  editBuiltinTools,
  editConnectionLimits,
  editDeploys,
  editInstructionBlocks,
  editMcpServers,
  editSkills,
} from './agent-capabilities';
import { Frame, picker, VCenter } from './screens';

const NEW = 'new' as const;

const SECTIONS = {
  instructionBlocks: editInstructionBlocks,
  builtinTools: editBuiltinTools,
  connections: editConnectionLimits,
  mcpServers: editMcpServers,
  deploys: editDeploys,
  skills: editSkills,
};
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
      info: () => [`Project: ${conversation.project.name}`, `Thread: ${session.state.title ?? session.threadId}`],
      location: conversation.project.name,
      onExit: this.onExit,
      commands: {
        threads: { description: 'Switch to another conversation', run: () => void this.flow.showThreads() },
        new: { description: 'Start a new conversation', run: () => void this.flow.openThread(conversation) },
        logout: { description: 'Sign out of Mastra', run: () => void this.flow.logout() },
        org: {
          description: 'Switch organization',
          run: async (_args, chat) => {
            chat.notice('Loading organizations…');
            const orgs = await this.flow.organizations();
            chat.notice(null);
            const current = conversation.creds.currentOrgId ?? conversation.creds.organizationId;
            const index = orgs.findIndex(o => o.id === current);
            const orgId = await chat.pick(
              'Organizations',
              orgs.map(o => ({
                label: `${o.id === current ? '● ' : '○ '}${o.name}`,
                description: o.role ?? undefined,
                value: o.id,
              })),
              index >= 0 ? index : undefined,
            );
            if (!orgId) return;
            if (orgId === current) return chat.notice('Already in this organization');
            void this.flow.switchOrganization(orgId);
          },
        },
        rename: {
          description: 'Rename this conversation',
          run: async (args, chat) => {
            if (!args) return chat.notice('Usage: /rename <title>');
            await conversation.agent.renameThread(session.threadId, args);
            void session.refreshMeta();
            chat.notice(`Renamed to "${args}"`);
          },
        },
        share: {
          description: 'Share this conversation with the project (/share off to make private)',
          run: async (args, chat) => {
            const visibility = args === 'off' ? 'private' : 'project';
            await conversation.agent.setThreadVisibility(session.threadId, visibility);
            chat.notice(visibility === 'project' ? 'Shared with the project' : 'Conversation is now private');
          },
        },
        channels: {
          description: 'Connect this agent to Slack, Telegram, and other channels',
          run: async (_args, chat) => {
            const agent = conversation.agent;
            chat.notice('Loading channels…');
            const [platforms, installs] = await Promise.all([agent.listChannelPlatforms(), agent.listChannels()]);
            chat.notice(null);
            if (!platforms.length) return chat.notice('No channel platforms are configured for this project');
            const connected = new Set(installs.map(i => i.platform));
            const platform = await chat.pick(
              'Channels',
              platforms.map(p => ({
                label: `${connected.has(p.id) ? '● ' : '○ '}${p.name}`,
                description: connected.has(p.id) ? 'connected · enter to disconnect' : 'enter to connect',
                value: p.id,
              })),
            );
            if (!platform) return;
            if (connected.has(platform)) {
              await agent.disconnectChannel(platform);
              return chat.notice(`Disconnected from ${platform}`);
            }
            const result = await agent.connectChannel(platform);
            if (result.type === 'immediate') return chat.notice(`Connected to ${platform}`);
            const url = result.type === 'oauth' ? result.authorizationUrl : result.url;
            openBrowser(url);
            chat.notice(`Finish connecting in your browser: ${url}`);
          },
        },
        link: {
          description: 'Copy a link to this conversation in the Platform web app',
          run: (_args, chat) => {
            const url = this.flow.threadLink(conversation.project.id, conversation.agent.id, session.threadId);
            // OSC 52 asks the terminal to put the text on the clipboard; terminals without it ignore it.
            this.tui.terminal.write(`\x1b]52;c;${Buffer.from(url).toString('base64')}\x07`);
            chat.notice(`Copied: ${url}`);
          },
        },
        observability: {
          description: "Open this project's traces in the Platform web app",
          run: async (_args, chat) => {
            const url = this.flow.projectLink(conversation.project.id, 'traces');
            await openBrowser(url);
            chat.notice(`Opened ${url}`);
          },
        },
        github: {
          description: 'Let this agent act on GitHub through one of your GitHub bots',
          run: async (_args, chat) => {
            const bots = this.flow.platform().githubBots;
            chat.notice('Loading GitHub bots…');
            let list: Awaited<ReturnType<typeof bots.list>>;
            let record: Awaited<ReturnType<typeof conversation.agent.record>>;
            try {
              [list, record] = await Promise.all([bots.list(), conversation.agent.record()]);
            } catch (error) {
              if (!String(error).includes('(401)')) throw error;
              await openBrowser(this.flow.orgSettingsLink('vault-bots'));
              return chat.notice('GitHub bots are managed in the web app; opened it in your browser');
            }
            chat.notice(null);
            const current = (record as { githubBotAppId?: string | null }).githubBotAppId ?? null;
            const picked = await chat.pick('GitHub bot', [
              ...list
                .filter(b => !b.disabledAt)
                .map(b => ({
                  label: `${b.githubAppId === current ? '● ' : '○ '}${b.name}`,
                  description: `${b.githubOrgLogin ?? b.accountLogin ?? ''} · ${b.installationState}`,
                  value: b.id,
                })),
              { label: '+ Create a new GitHub bot', value: '__new' },
              ...(current ? [{ label: '× Stop using a GitHub bot', value: '__none' }] : []),
            ]);
            if (!picked) return;
            if (picked === '__none') {
              await conversation.agent.update({ githubBotAppId: null });
              return chat.notice('This agent no longer uses a GitHub bot');
            }
            let bot = list.find(b => b.id === picked);
            if (picked === '__new') {
              const name = await chat.ask('Bot name');
              if (!name) return;
              const githubOrg = await chat.ask('GitHub organization that will own it');
              if (!githubOrg) return;
              chat.notice('Finish creating the bot on GitHub in your browser…');
              bot = await createGitHubBotInBrowser(bots, { name, githubOrg });
            }
            if (!bot) return;
            if (bot.installationState !== 'installed') {
              chat.notice(`Install ${bot.name} on your repositories in your browser…`);
              bot = await installGitHubBotInBrowser(bots, bot);
            }
            await conversation.agent.update({ githubBotAppId: bot.githubAppId });
            chat.notice(`${conversation.agent.name} now acts on GitHub as ${bot.name}`);
          },
        },
        shared: {
          description: "Open a teammate's shared conversation",
          run: async (_args, chat) => {
            chat.notice('Loading shared conversations…');
            const threads = await conversation.agent.listSharedThreads();
            chat.notice(null);
            if (!threads.length) return chat.notice('Nobody has shared a conversation with this agent yet');
            const picked = await chat.pick(
              'Shared conversations',
              threads.map(t => ({
                label: t.title || t.id,
                description: timeAgo(new Date(t.updatedAt)),
                value: t,
              })),
            );
            if (picked) void this.flow.openThread(conversation, picked.id, picked.resourceId);
          },
        },
        delete: {
          description: 'Delete this conversation',
          run: async (args, chat) => {
            if (args !== 'confirm') return chat.notice('This cannot be undone. Run /delete confirm');
            await conversation.agent.deleteThread(session.threadId);
            void this.flow.openThread(conversation);
          },
        },
        goal: {
          description: 'Show, set, or clear (/goal clear) the thread goal',
          run: async (args, chat) => {
            if (args === 'clear') {
              await session.clearGoal();
              return chat.notice('Goal cleared');
            }
            if (!args) {
              const goal = await session.getGoal();
              return chat.notice(
                goal
                  ? `Goal (${goal.status}, ${goal.runsUsed}/${goal.maxRuns ?? 50} runs): ${goal.objective}`
                  : 'No goal. Set one with /goal <objective>',
              );
            }
            await session.setGoal(args);
            chat.notice(`Goal set: ${args}`);
            await session.send(args);
          },
        },
        agent: {
          description: "Edit the agent's settings",
          run: async (_args, chat) => {
            const agent = conversation.agent;
            let result: string | null = null;
            let last: string | undefined;
            for (;;) {
              chat.notice('Loading settings…');
              const r = await agent.record();
              chat.notice(result);
              result = null;
              const on = (v: unknown, dflt = false) => (v === undefined ? dflt : v === true);
              const { enabled, maxRuns, prompt } = (r.goal ?? {}) as {
                enabled?: boolean;
                maxRuns?: number;
                prompt?: string;
              };
              const goal = { enabled, maxRuns, prompt };
              const flag = (b: boolean) => (b ? 'on' : 'off');
              const count = (v: unknown) => (Array.isArray(v) && v.length ? String(v.length) : 'none');
              const clip = (s: unknown) => {
                const text = typeof s === 'string' ? s.replace(/\s+/g, ' ') : '';
                return text.length > 50 ? `${text.slice(0, 50)}…` : text || '—';
              };
              const toggles = {
                codeMode: on(r.codeMode, true),
                browser: on(r.browser, true),
                codingPrompt: on(r.codingPrompt),
                repositoryInstructions: on(r.repositoryInstructions),
                deployMcp: on(r.deployMcp),
              };
              const choice = await chat.pick(
                `${r.name} settings`,
                [
                  { label: 'Name', description: r.name, value: 'name' },
                  { label: 'Description', description: clip(r.description), value: 'description' },
                  {
                    label: 'Instructions',
                    description: Array.isArray(r.instructions)
                      ? `${r.instructions.length} blocks`
                      : clip(r.instructions),
                    value: 'instructionBlocks',
                  },
                  { label: 'Avatar', description: r.avatarUrl ? 'set' : '—', value: 'avatarUrl' },
                  { label: 'Built-in tools', description: count(r.builtinTools), value: 'builtinTools' },
                  { label: 'Connection tool limits', description: count(r.connectionIds), value: 'connections' },
                  { label: 'MCP servers', description: count(r.mcpServers), value: 'mcpServers' },
                  { label: 'Processors & scorers', description: count(r.deploys), value: 'deploys' },
                  { label: 'Skills', description: count(r.skillIds), value: 'skills' },
                  { label: 'Model', description: 'use /model', value: 'model' },
                  { label: 'Code mode', description: flag(toggles.codeMode), value: 'codeMode' },
                  { label: 'Hosted browser', description: flag(toggles.browser), value: 'browser' },
                  { label: 'Coding prompt', description: flag(toggles.codingPrompt), value: 'codingPrompt' },
                  {
                    label: 'Repository instructions',
                    description: flag(toggles.repositoryInstructions),
                    value: 'repositoryInstructions',
                  },
                  { label: 'Expose as MCP server', description: flag(toggles.deployMcp), value: 'deployMcp' },
                  { label: 'Thread goals', description: flag(goal.enabled ?? true), value: 'goalEnabled' },
                  { label: 'Goal run budget', description: String(goal.maxRuns ?? 50), value: 'goalRuns' },
                ] as const,
                last,
              );
              if (choice) last = choice;
              if (!choice) return;
              if (choice === 'model') return chat.notice('Use /model to change the model');
              const section = SECTIONS[choice as keyof typeof SECTIONS];
              if (section) {
                chat.notice('Loading…');
                const outcome = await section(agent, r, chat);
                if (outcome) result = outcome === true ? 'Saved' : outcome;
                continue;
              }
              if (choice === 'avatarUrl') {
                const value = await chat.ask('Avatar image file — png, jpeg, webp or gif (empty to remove)');
                if (value === undefined) continue;
                const path = value.trim().replace(/^~(?=\/)/, homedir());
                const type = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', gif: 'gif' }[
                  extname(path).slice(1).toLowerCase()
                ];
                if (path && !type) {
                  result = 'Avatar must be a png, jpeg, webp or gif file';
                  continue;
                }
                const avatarUrl = path
                  ? `data:image/${type};base64,${(await readFile(path).catch(() => undefined))?.toString('base64') ?? ''}`
                  : null;
                if (avatarUrl?.endsWith(',')) {
                  result = `Couldn't read ${value.trim()}`;
                  continue;
                }
                await agent.update({ avatarUrl });
                result = 'Saved';
                continue;
              }
              if (choice === 'name' || choice === 'description') {
                const value = await chat.ask(`Agent ${choice}`, typeof r[choice] === 'string' ? r[choice] : '');
                if (value === undefined || (choice !== 'description' && !value.trim())) continue;
                await agent.update({ [choice]: value.trim() });
              } else if (choice === 'goalEnabled') {
                await agent.update({ goal: { ...goal, enabled: !(goal.enabled ?? true) } });
              } else if (choice === 'goalRuns') {
                const value = await chat.ask('Goal run budget (1-200)', String(goal.maxRuns ?? 50));
                const runs = Number(value);
                if (!value || !Number.isInteger(runs) || runs < 1 || runs > 200) continue;
                await agent.update({ goal: { ...goal, maxRuns: runs } });
              } else {
                const key = choice as keyof typeof toggles;
                await agent.update({ [key]: !toggles[key] });
              }
              result = 'Saved';
            }
          },
        },
        env: {
          description: "Edit the agent's coding environment",
          run: async (_args, chat) => {
            const agent = conversation.agent;
            let note: string | null = null;
            // Agents use the project environment unless they override it; edits go to whichever is in effect.
            let scope: PlatformEnvironmentOptions | undefined;
            for (;;) {
              chat.notice('Loading environment…');
              if (!scope) scope = (await agent.environment()).source === 'factory' ? { scope: 'project' } : {};
              const [env, vars] = await Promise.all([agent.environment(scope), agent.listEnvVars(scope)]);
              chat.notice(note);
              note = null;
              type Choice =
                | { kind: 'setup' | 'workdir' | 'build' | 'addVar' | 'addRepo' | 'override' }
                | { kind: 'repo'; id: string; on: boolean; name: string }
                | { kind: 'var'; name: string };
              const options: { label: string; description?: string; value: Choice }[] = [
                ...(scope.scope === 'project'
                  ? [
                      {
                        label: 'Project environment',
                        description: 'shared by the project and its agents · enter to override for this agent',
                        value: { kind: 'override' } as Choice,
                      },
                    ]
                  : []),
                { label: 'Setup command', description: env.workspaceSetupCommand ?? '—', value: { kind: 'setup' } },
                {
                  label: 'Working directory',
                  description: env.sandboxWorkingDirectory ?? '—',
                  value: { kind: 'workdir' },
                },
                ...env.repositories.map(r => ({
                  label: `Repo ${r.slug ?? r.projectRepositoryId}`,
                  description: r.inEnvironment ? 'in environment' : 'off',
                  value: {
                    kind: 'repo',
                    id: r.projectRepositoryId,
                    on: r.inEnvironment,
                    name: r.slug ?? r.projectRepositoryId,
                  } as Choice,
                })),
                { label: '+ Add a GitHub repository', value: { kind: 'addRepo' } },
                ...vars.envs.map(v => ({
                  label: `$${v.name}`,
                  description: `${v.appliesTo} · enter to delete`,
                  value: { kind: 'var', name: v.name } as Choice,
                })),
              ];
              if (vars.writable) options.push({ label: '+ Add environment variable', value: { kind: 'addVar' } });
              if (env.sandbox.capabilities.builds.available) {
                options.push({
                  label: 'Rebuild sandbox',
                  description: env.build?.status ?? 'never built',
                  value: { kind: 'build' },
                });
              }
              const choice = await chat.pick(
                scope.scope === 'project' ? 'Project environment' : 'Agent environment',
                options,
              );
              if (!choice) return;
              if (choice.kind === 'override') {
                const ok = await chat.pick('Override the project environment for this agent?', [
                  { label: 'Yes, give this agent its own environment', value: true },
                  { label: 'No, keep using the project environment', value: false },
                ]);
                if (ok) {
                  scope = { scope: 'agent' };
                  note = 'Editing this agent’s own environment; it takes effect on your first change';
                }
                continue;
              }
              if (choice.kind === 'setup' || choice.kind === 'workdir') {
                const key = choice.kind === 'setup' ? 'workspaceSetupCommand' : 'sandboxWorkingDirectory';
                const value = await chat.ask(
                  choice.kind === 'setup' ? 'Setup command' : 'Working directory',
                  env[key] ?? '',
                );
                if (value === undefined) continue;
                await agent.updateEnvironment({ [key]: value.trim() || null }, scope);
              } else if (choice.kind === 'repo') {
                const action = await chat.pick(choice.name, [
                  { label: choice.on ? 'Take out of the environment' : 'Put in the environment', value: 'toggle' },
                  { label: 'Remove repository', value: 'remove' },
                ]);
                if (!action) continue;
                if (action === 'remove') await agent.unlinkRepository(choice.id, scope);
                else
                  await agent.updateEnvironment(
                    {
                      repositories: [{ projectRepositoryId: choice.id, inEnvironment: !choice.on }],
                    },
                    scope,
                  );
              } else if (choice.kind === 'addRepo') {
                const github = this.flow.platform().githubRepositories;
                chat.notice('Loading GitHub installations…');
                const installations = (await github.installations()).filter(i => i.usable);
                chat.notice(null);
                const INSTALL = -1;
                const installationId = await chat.pick('GitHub account', [
                  ...installations.map(i => ({
                    label: i.accountLogin,
                    description: `${i.accountType} · ${i.repositorySelection} repositories`,
                    value: i.installationId,
                  })),
                  { label: '+ Install the Mastra GitHub App on another account', value: INSTALL },
                ]);
                if (installationId === undefined) continue;
                if (installationId === INSTALL) {
                  await openBrowser(await github.installUrl());
                  note = 'Finish installing in your browser, then add the repository again';
                  continue;
                }
                chat.notice('Loading repositories…');
                const linked = new Set(env.repositories.map(r => r.slug));
                const all = await github.list(installationId).catch(async (error: unknown) => {
                  if (!(error instanceof MastraPlatformError) || error.status !== 403) throw error;
                  await openBrowser(await github.connectUrl());
                  return undefined;
                });
                if (!all) {
                  note = 'Connect your GitHub account in your browser, then add the repository again';
                  continue;
                }
                const repos = all.filter(r => !linked.has(r.fullName));
                chat.notice(null);
                if (!repos.length) {
                  note = 'No more repositories on that account; grant the app access to more on GitHub';
                  continue;
                }
                const repo = await chat.pick(
                  'Repository',
                  repos.map(r => ({ label: r.fullName, description: r.private ? 'private' : 'public', value: r })),
                );
                if (!repo) continue;
                await agent.linkRepository({ installationId, repositoryId: repo.id, fullName: repo.fullName }, scope);
              } else if (choice.kind === 'var') {
                await agent.deleteEnvVar(choice.name, scope);
              } else if (choice.kind === 'addVar') {
                const name = (await chat.ask('Variable name'))?.trim();
                if (!name) continue;
                const value = await chat.ask(`Value for ${name}`);
                if (value === undefined) continue;
                await agent.setEnvVar(name, value, scope);
              } else {
                await agent.buildEnvironment(scope);
                return chat.notice('Sandbox build started');
              }
              note = 'Saved';
            }
          },
        },
        model: {
          description: "Change the agent's model",
          run: async (args, chat) => {
            const agent = conversation.agent;
            let model: string | undefined = args;
            if (!model) {
              chat.notice('Loading models…');
              const models = await agent.listModels();
              chat.notice(null);
              model = await chat.pick(
                'Choose a model',
                models.map(m => ({ label: m.id, description: m.releaseDate, value: m.id })),
              );
            }
            if (!model) return;
            await agent.update({ model });
            chat.setModel(model);
            chat.notice(`Model set to ${model}`);
          },
        },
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
