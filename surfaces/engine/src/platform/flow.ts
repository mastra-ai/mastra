import { randomUUID } from 'node:crypto';
import type { MastraPlatform, PlatformProject } from '@mastra/platform';

import { AgentChatSession } from '../session';
import { listAgentThreads } from '../threads';
import type { ThreadSummary } from '../threads';
import type { Credentials, PlatformAuth } from './auth';

export type PlatformAgent = Awaited<ReturnType<ReturnType<MastraPlatform['getProject']>['getAgent']>>;
export interface AgentSummary {
  id: string;
  name: string;
}
export interface Conversation {
  creds: Credentials;
  project: PlatformProject;
  agent: PlatformAgent;
}

/** What the surface should show. Surfaces render each step and call the matching `PlatformFlow` action. */
export type PlatformStep =
  | {
      name: 'loading';
      task: 'restore' | 'projects' | 'create-project' | 'agents' | 'create-agent' | 'threads' | 'chat';
      label?: string;
    }
  | { name: 'error'; message: string }
  | { name: 'home'; saved: Credentials | null }
  | { name: 'sign-in'; url: string }
  | { name: 'projects'; creds: Credentials; projects: PlatformProject[] }
  | { name: 'new-project'; error?: string }
  | { name: 'agents'; project: PlatformProject; agents: AgentSummary[] }
  | { name: 'new-agent'; project: PlatformProject; hasAgents: boolean; agentName?: string; error?: string }
  | {
      name: 'threads';
      conversation: Conversation;
      threads: ThreadSummary[];
      /** The chat `/threads` was opened from; esc returns to it. */
      from: { threadId: string; resourceId: string };
    }
  | { name: 'chat'; conversation: Conversation; session: AgentChatSession };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Renderer-free Platform navigation: home → sign in → project → agent → chat.
 * Opening an agent resumes its latest thread; `showThreads()` lists the rest.
 */
export class PlatformFlow {
  step: PlatformStep = { name: 'loading', task: 'restore' };
  private creds?: Credentials;
  private cancelLogin?: () => void;
  private readonly listeners = new Set<(step: PlatformStep) => void>();

  constructor(private readonly auth: PlatformAuth) {}

  subscribe(listener: (step: PlatformStep) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start() {
    await this.guard(async () => {
      this.set({ name: 'home', saved: await this.auth.restore() });
    });
  }

  /** From home: continue with saved credentials, or sign in when there are none (or `switchAccount`). */
  async enter({ switchAccount = false } = {}) {
    const step = this.step;
    if (step.name !== 'home') return;
    await this.guard(() => (step.saved && !switchAccount ? this.showProjects(step.saved) : this.signIn()));
  }

  async pickProject(project: PlatformProject | 'new') {
    if (project === 'new') return this.set({ name: 'new-project' });
    await this.guard(() => this.showAgents(project));
  }

  async createProject(name: string) {
    const creds = this.requireCreds();
    this.set({ name: 'loading', task: 'create-project', label: name });
    try {
      const created = await this.auth.platform(creds).projects.create({ name });
      await this.showAgents(created);
    } catch (e) {
      this.set({ name: 'new-project', error: message(e) });
    }
  }

  async pickAgent(agentId: string | 'new') {
    const step = this.step;
    if (step.name !== 'agents') return;
    if (agentId === 'new') return this.set({ name: 'new-agent', project: step.project, hasAgents: true });
    await this.guard(async () => {
      this.set({ name: 'loading', task: 'threads' });
      const creds = this.requireCreds();
      const agent = await this.api(creds).getProject(step.project.id).getAgent(agentId);
      const [latest] = await listAgentThreads(agent, creds.user.id, 1);
      await this.openThread({ creds, project: step.project, agent }, latest?.id);
    });
  }

  /** New-agent wizard: first call names the agent, second supplies instructions and creates it. */
  async submitAgent(value: string) {
    const step = this.step;
    if (step.name !== 'new-agent') return;
    if (step.agentName === undefined) return this.set({ ...step, agentName: value, error: undefined });
    const creds = this.requireCreds();
    this.set({ name: 'loading', task: 'create-agent', label: step.agentName });
    try {
      const agent = await this.api(creds)
        .getProject(step.project.id)
        .createAgent({ name: step.agentName, instructions: value });
      await this.openThread({ creds, project: step.project, agent });
    } catch (e) {
      this.set({ ...step, error: message(e) });
    }
  }

  async showThreads() {
    const step = this.step;
    if (step.name !== 'chat') return;
    await this.guard(async () => {
      const conversation = step.conversation;
      const from = { threadId: step.session.threadId, resourceId: step.session.resourceId };
      this.set({ name: 'loading', task: 'threads' });
      const threads = await listAgentThreads(conversation.agent, conversation.creds.user.id);
      if (threads.length === 0) return this.openThread(conversation);
      this.set({ name: 'threads', conversation, threads, from });
    });
  }

  /** Opens `threadId`, or a fresh thread when omitted. `resourceId` opens a teammate's shared thread. */
  async openThread(
    conversation: Conversation,
    threadId: string = randomUUID(),
    resourceId: string = conversation.creds.user.id,
  ) {
    await this.guard(async () => {
      this.set({ name: 'loading', task: 'chat' });
      const session = new AgentChatSession({
        agent: conversation.agent,
        resourceId,
        threadId,
      });
      await session.start();
      this.set({ name: 'chat', conversation, session });
    });
  }

  /** Signs out and returns home with no saved account. */
  async logout() {
    await this.guard(async () => {
      await this.auth.logout();
      this.creds = undefined;
      this.set({ name: 'home', saved: null });
    });
  }

  organizations() {
    return this.auth.organizations(this.requireCreds());
  }

  /** Switches the current organization and shows its projects. */
  async switchOrganization(orgId: string) {
    const creds = this.requireCreds();
    await this.guard(async () => {
      await this.auth.switchOrganization(creds, orgId);
      await this.showProjects(creds);
    });
  }

  /** Steps back one screen; no-op where there is nowhere to go. */
  async back() {
    const step = this.step;
    const creds = this.creds;
    if (!creds) return;
    await this.guard(async () => {
      switch (step.name) {
        case 'new-project':
        case 'agents':
          return this.showProjects(creds);
        case 'new-agent':
          if (step.agentName !== undefined) return this.set({ ...step, agentName: undefined, error: undefined });
          return step.hasAgents ? this.showAgents(step.project) : this.showProjects(creds);
        case 'threads':
          return this.openThread(step.conversation, step.from.threadId, step.from.resourceId);
      }
    });
  }

  dispose() {
    this.cancelLogin?.();
    this.closeSession();
    this.listeners.clear();
  }

  private async signIn() {
    const login = await this.auth.startLogin();
    this.cancelLogin = login.cancel;
    this.set({ name: 'sign-in', url: login.url });
    const creds = await login.credentials;
    this.cancelLogin = undefined;
    await this.showProjects(creds);
  }

  private async showProjects(creds: Credentials) {
    this.creds = creds;
    this.set({ name: 'loading', task: 'projects' });
    const projects = await this.api(creds).projects.list();
    this.set({ name: 'projects', creds, projects });
  }

  private async showAgents(project: PlatformProject) {
    const creds = this.requireCreds();
    this.set({ name: 'loading', task: 'agents', label: project.name });
    const platformProject = this.api(creds).getProject(project.id);
    // Repairs projects missing what agents need to run code (e.g. a production environment).
    await platformProject.setupAgents();
    const agents = Object.entries(await platformProject.listAgents()).map(([id, a]) => ({
      id,
      name: a.name || id,
    }));
    this.set(
      agents.length === 0 ? { name: 'new-agent', project, hasAgents: false } : { name: 'agents', project, agents },
    );
  }

  private api(creds: Credentials) {
    return this.auth.platform(creds);
  }

  /** Link to an organization settings page in the Platform web app. */
  orgSettingsLink(page: string): string {
    const creds = this.requireCreds();
    const org = creds.currentOrgId ?? creds.organizationId;
    const app = process.env.MASTRA_PROJECTS_URL || 'https://projects.mastra.ai';
    return `${app}/orgs/${encodeURIComponent(org)}/settings/${encodeURIComponent(page)}`;
  }

  /** Link to a project page in the Platform web app, e.g. `traces`. */
  projectLink(projectId: string, page: string): string {
    const creds = this.requireCreds();
    const org = creds.currentOrgId ?? creds.organizationId;
    const app = process.env.MASTRA_PROJECTS_URL || 'https://projects.mastra.ai';
    return `${app}/orgs/${encodeURIComponent(org)}/projects/${encodeURIComponent(projectId)}/${page}`;
  }

  /** Link that opens a thread in the Platform web app. Set `MASTRA_PROJECTS_URL` for a non-production app. */
  threadLink(projectId: string, agentId: string, threadId: string): string {
    const creds = this.requireCreds();
    const org = creds.currentOrgId ?? creds.organizationId;
    const app = process.env.MASTRA_PROJECTS_URL || 'https://projects.mastra.ai';
    const e = encodeURIComponent;
    return `${app}/orgs/${e(org)}/projects/${e(projectId)}/agents/${e(agentId)}/chat?threadId=${e(threadId)}`;
  }

  /** Platform client for the signed-in user. */
  platform(): MastraPlatform {
    return this.api(this.requireCreds());
  }

  private requireCreds() {
    if (!this.creds) throw new Error('Not signed in');
    return this.creds;
  }

  private async guard(task: () => Promise<void>) {
    try {
      await task();
    } catch (e) {
      this.set({ name: 'error', message: message(e) });
    }
  }

  private set(step: PlatformStep) {
    if (this.step.name === 'chat' && this.step !== step) this.closeSession();
    this.step = step;
    for (const listener of this.listeners) listener(step);
  }

  private closeSession() {
    if (this.step.name === 'chat') this.step.session.close();
  }
}
