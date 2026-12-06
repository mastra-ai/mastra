import { randomUUID } from 'node:crypto';
import type { MastraPlatform, PlatformProject } from '@mastra/platform';
import { useKeyboard } from '@opentui/react';
import { useEffect, useMemo, useState } from 'react';

import { ChatApp } from '../app';
import { AgentChatSession } from '../session';
import type { Credentials, PlatformAuth } from './auth';
import { ACCENT, LOGO } from './logo';

type Step =
  | { name: 'home'; saved: Credentials | null }
  | { name: 'loading'; message: string }
  | { name: 'login'; url: string }
  | { name: 'projects'; creds: Credentials; projects: PlatformProject[] }
  | { name: 'new-project'; creds: Credentials; error?: string }
  | { name: 'agents'; creds: Credentials; project: PlatformProject; agents: { id: string; name: string }[] }
  | {
      name: 'new-agent';
      creds: Credentials;
      project: PlatformProject;
      hasAgents: boolean;
      agentName?: string;
      error?: string;
    }
  | { name: 'chat'; session: AgentChatSession; title: string }
  | { name: 'error'; message: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const NEW_PROJECT = Symbol('new-project');
const NEW_AGENT = Symbol('new-agent');

export function PlatformApp({ auth, onExit }: { auth: PlatformAuth; onExit: () => void }) {
  const [step, setStep] = useState<Step>({ name: 'loading', message: 'Getting things ready…' });
  const fail = (e: unknown) => setStep({ name: 'error', message: message(e) });

  const showProjects = async (creds: Credentials) => {
    setStep({ name: 'loading', message: 'Finding your projects…' });
    setStep({ name: 'projects', creds, projects: await auth.platform(creds).projects.list() });
  };

  const createProject = async (creds: Credentials, name: string) => {
    if (!name.trim()) return;
    setStep({ name: 'loading', message: `Creating ${name.trim()}…` });
    try {
      const created = await auth.platform(creds).projects.create({ name: name.trim(), agents: true });
      await pickProject(creds, created);
    } catch (e) {
      setStep({ name: 'new-project', creds, error: message(e) });
    }
  };

  const [cancelLogin, setCancelLogin] = useState<() => void>();
  useEffect(() => {
    auth
      .restore()
      .then(saved => setStep({ name: 'home', saved }))
      .catch(fail);
  }, [auth]);
  useEffect(() => () => cancelLogin?.(), [cancelLogin]);

  const signIn = async () => {
    const login = await auth.startLogin();
    setCancelLogin(() => login.cancel);
    setStep({ name: 'login', url: login.url });
    await showProjects(await login.credentials);
  };

  const project = (creds: Credentials, projectId: string): ReturnType<MastraPlatform['getProject']> =>
    auth.platform(creds).getProject(projectId);

  const pickProject = async (creds: Credentials, picked: PlatformProject) => {
    setStep({ name: 'loading', message: `Gathering the agents in ${picked.name}…` });
    const agents = await project(creds, picked.id).listAgents();
    const list = Object.entries(agents).map(([id, agent]) => ({ id, name: agent.name || id }));
    if (list.length === 0) setStep({ name: 'new-agent', creds, project: picked, hasAgents: false });
    else setStep({ name: 'agents', creds, project: picked, agents: list });
  };

  const createAgent = async (
    step: Extract<Step, { name: 'new-agent' }> & { agentName: string },
    instructions: string,
  ) => {
    if (!instructions.trim()) return;
    setStep({ name: 'loading', message: `Bringing ${step.agentName} to life…` });
    try {
      const agent = await project(step.creds, step.project.id).createAgent({
        name: step.agentName,
        instructions: instructions.trim(),
      });
      await startChat(step.creds, step.project, agent);
    } catch (e) {
      setStep({ ...step, error: message(e) });
    }
  };

  const pickAgent = async (creds: Credentials, picked: PlatformProject, agentId: string) => {
    setStep({ name: 'loading', message: 'Starting your conversation…' });
    await startChat(creds, picked, await project(creds, picked.id).getAgent(agentId));
  };

  const startChat = async (
    creds: Credentials,
    picked: PlatformProject,
    agent: Awaited<ReturnType<ReturnType<MastraPlatform['getProject']>['getAgent']>>,
  ) => {
    setStep({ name: 'loading', message: 'Starting your conversation…' });
    const session = new AgentChatSession({ agent, resourceId: creds.user.id, threadId: randomUUID() });
    await session.start();
    setStep({ name: 'chat', session, title: `${picked.name} / ${agent.name}` });
  };

  useEffect(() => (step.name === 'chat' ? () => step.session.close() : undefined), [step]);

  useKeyboard(key => {
    if (step.name === 'chat') return;
    if (key.ctrl && key.name === 'c') return onExit();
    if (step.name === 'home' && key.name === 'return') {
      if (step.saved) showProjects(step.saved).catch(fail);
      else signIn().catch(fail);
    }
    if (step.name === 'home' && step.saved && key.name === 's') signIn().catch(fail);
    if (step.name === 'new-project' && key.name === 'escape') showProjects(step.creds).catch(fail);
    if (step.name === 'new-agent' && key.name === 'escape') {
      if (step.agentName) setStep({ ...step, agentName: undefined, error: undefined });
      else if (step.hasAgents) pickProject(step.creds, step.project).catch(fail);
      else showProjects(step.creds).catch(fail);
    }
  });

  switch (step.name) {
    case 'chat':
      return <ChatApp session={step.session} title={step.title} onExit={onExit} />;
    case 'home':
      return (
        <Frame hero>
          {step.saved ? (
            <box flexDirection="column" alignItems="center" gap={1}>
              <text fg="gray">Your agents are ready when you are.</text>
              <text>
                Press <b fg={ACCENT}>Enter</b> to jump back in as <b>{step.saved.user.email}</b>
              </text>
              <text fg="gray">s to switch accounts · ctrl+c to quit</text>
            </box>
          ) : (
            <box flexDirection="column" alignItems="center" gap={1}>
              <text fg="gray">Talk to your agents, right from your terminal.</text>
              <text>
                Press <b fg={ACCENT}>Enter</b> to sign in and get started
              </text>
              <text fg="gray">ctrl+c to quit</text>
            </box>
          )}
        </Frame>
      );
    case 'loading':
      return <Frame>{<text fg="gray">{step.message}</text>}</Frame>;
    case 'error':
      return (
        <Frame>
          <text fg="red">✗ {step.message}</text>
          <text fg="gray">ctrl+c to quit</text>
        </Frame>
      );
    case 'login':
      return (
        <Frame>
          <text>We opened your browser so you can sign in.</text>
          <text fg="gray">Nothing showed up? Open this link:</text>
          <text fg={ACCENT}>{step.url}</text>
          <text fg="gray">We'll take it from here once you're in… · ctrl+c to quit</text>
        </Frame>
      );
    case 'projects':
      return (
        <Picker
          key="projects"
          title={`Hi ${step.creds.user.firstName ?? step.creds.user.email}! Which project are we working in?`}
          empty=""
          options={[
            {
              name: '＋ Create a new project',
              description: 'Start fresh with a name of your choosing',
              value: NEW_PROJECT,
            },
            ...step.projects.map(p => ({ name: p.name, description: p.slug, value: p })),
          ]}
          onSelect={(picked: PlatformProject | typeof NEW_PROJECT) =>
            picked === NEW_PROJECT
              ? setStep({ name: 'new-project', creds: step.creds })
              : pickProject(step.creds, picked).catch(fail)
          }
        />
      );
    case 'new-project':
      return (
        <Frame>
          <text>What should we call your new project?</text>
          <box border borderColor={ACCENT} width={50} height={3}>
            <input focused placeholder="My project" onSubmit={(name: string) => createProject(step.creds, name)} />
          </box>
          {step.error && <text fg="red">✗ {step.error}</text>}
          <text fg="gray">enter to create · esc to go back · ctrl+c to quit</text>
        </Frame>
      );
    case 'agents':
      return (
        <Picker
          key={`agents-${step.project.id}`}
          title={`Who would you like to talk to in ${step.project.name}?`}
          empty=""
          options={[
            { name: '＋ Create a new agent', description: 'Give it a name and tell it what to do', value: NEW_AGENT },
            ...step.agents.map(a => ({ name: a.name, description: a.id, value: a.id })),
          ]}
          onSelect={(picked: string | typeof NEW_AGENT) =>
            picked === NEW_AGENT
              ? setStep({ name: 'new-agent', creds: step.creds, project: step.project, hasAgents: true })
              : pickAgent(step.creds, step.project, picked).catch(fail)
          }
        />
      );
    case 'new-agent': {
      const current = step;
      return (
        <Frame>
          {!current.hasAgents && (
            <text fg="gray">{current.project.name} doesn't have any agents yet. Let's create one.</text>
          )}
          {current.agentName === undefined ? (
            <>
              <text>What should we call your agent?</text>
              <box border borderColor={ACCENT} width={50} height={3}>
                <input
                  key="agent-name"
                  focused
                  placeholder="Support"
                  onSubmit={(name: string) =>
                    name.trim() && setStep({ ...current, agentName: name.trim(), error: undefined })
                  }
                />
              </box>
            </>
          ) : (
            <>
              <text>What should {current.agentName} do?</text>
              <box border borderColor={ACCENT} width={70} height={3}>
                <input
                  key="agent-instructions"
                  focused
                  placeholder="Answer billing questions politely and concisely."
                  onSubmit={(instructions: string) =>
                    createAgent({ ...current, agentName: current.agentName! }, instructions).catch(fail)
                  }
                />
              </box>
            </>
          )}
          {current.error && <text fg="red">✗ {current.error}</text>}
          <text fg="gray">enter to continue · esc to go back · ctrl+c to quit</text>
        </Frame>
      );
    }
  }
}

function Frame({ children, hero = false }: { children: React.ReactNode; hero?: boolean }) {
  return (
    <box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1} gap={1} padding={1}>
      <text fg={ACCENT}>{LOGO.join('\n')}</text>
      {hero && (
        <text>
          <b>Welcome to Mastra</b>
        </text>
      )}
      {children}
    </box>
  );
}

function Picker<T>({
  title,
  empty,
  options,
  onSelect,
}: {
  title: string;
  empty: string;
  options: { name: string; description: string; value: T }[];
  onSelect: (value: T) => void;
}) {
  const height = useMemo(() => Math.min(Math.max(options.length, 1) * 3, 21), [options]);
  return (
    <Frame>
      <text>{title}</text>
      {options.length === 0 ? (
        <text fg="gray">{empty}</text>
      ) : (
        <select
          focused
          width={50}
          height={height}
          itemSpacing={1}
          wrapSelection
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          textColor="#d4d4d8"
          focusedTextColor="#d4d4d8"
          descriptionColor="#71717a"
          selectedBackgroundColor="transparent"
          selectedTextColor={ACCENT}
          selectedDescriptionColor="#3f9d68"
          options={options}
          onSelect={(_, option) => option && onSelect(option.value as T)}
        />
      )}
      <text fg="gray">↑/↓ to browse · enter to choose · ctrl+c to quit</text>
    </Frame>
  );
}
