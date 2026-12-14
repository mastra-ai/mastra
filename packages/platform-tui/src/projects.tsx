import type { MastraPlatform, MastraProject } from '@mastra/platform';
import { useContext, useEffect, useRef, useState } from 'react';
import { errorState } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { describeError } from './conversation.js';
import { RefreshContext } from './navigation.js';
import { Picker } from './picker.js';
import type { Choice } from './picker.js';

function failed(error: unknown, items: Choice[]): ViewState {
  const state = errorState(error);
  return items.length ? { ...state, message: `${state.message} · Showing the last loaded list.` } : state;
}

export function Projects({
  platform,
  height,
  active,
  onSelect,
  onTheme,
}: {
  platform: MastraPlatform;
  height: number;
  active: boolean;
  onSelect: (project: Choice) => void;
  onTheme: () => void;
}) {
  const refresh = useContext(RefreshContext);
  const [items, setItems] = useState<Choice[]>([]);
  const [state, setState] = useState<ViewState | undefined>({ kind: 'loading', message: 'Loading projects…' });
  const [notice, setNotice] = useState('Choose a project · /refresh · /theme');
  const [revision, setRevision] = useState(0);
  const loaded = useRef<Choice[]>([]);
  useEffect(() => {
    let disposed = false;
    setState({ kind: 'loading', message: 'Loading projects…' });
    void platform.projects
      .list()
      .then(projects => {
        if (disposed) return;
        loaded.current = projects;
        setItems(projects);
        setState(
          projects.length
            ? undefined
            : { kind: 'empty', message: 'No projects. Create one with mastra studio projects create.' },
        );
      })
      .catch(error => {
        if (!disposed) setState(failed(error, loaded.current));
      });
    return () => {
      disposed = true;
    };
  }, [platform, revision, refresh]);
  return (
    <Picker
      title="Projects"
      items={items}
      notice={notice}
      state={state}
      height={height}
      active={active}
      onSelect={onSelect}
      onCommand={command => {
        if (command === '/refresh') setRevision(value => value + 1);
        else if (command === '/theme') onTheme();
        else setNotice('/refresh reloads projects · /theme switches light/dark · type to filter, Enter to open');
      }}
    />
  );
}

export function Agents({
  project,
  height,
  active,
  onSelect,
}: {
  project: MastraProject;
  height: number;
  active: boolean;
  onSelect: (id: string) => void;
}) {
  const refresh = useContext(RefreshContext);
  const [items, setItems] = useState<Choice[]>([]);
  const [state, setState] = useState<ViewState | undefined>({ kind: 'loading', message: 'Loading agents…' });
  const [notice, setNotice] = useState('/create Name | Instructions · /refresh');
  const [revision, setRevision] = useState(0);
  const loaded = useRef<Choice[]>([]);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    setState({ kind: 'loading', message: 'Loading agents…' });
    void project
      .agentsSetupStatus()
      .then(async status => {
        if (disposed) return;
        if (status !== 'ready') {
          loaded.current = [];
          setItems([]);
          setState({
            kind: 'empty',
            message: `Managed agents are not set up (${status}). /setup yes enables them for this project.`,
          });
          return;
        }
        const agents = await project.listAgents();
        if (disposed) return;
        const choices = Object.entries(agents).map(([id, agent]) => ({
          id,
          name: agent.name,
          description: agent.description ?? id,
        }));
        loaded.current = choices;
        setItems(choices);
        setState(choices.length ? undefined : { kind: 'empty', message: 'No agents yet. /create Name | Instructions' });
      })
      .catch(error => {
        if (!disposed) setState(failed(error, loaded.current));
      });
    return () => {
      disposed = true;
    };
  }, [project, revision, refresh]);
  async function command(value: string) {
    if (busy.current) return;
    busy.current = true;
    try {
      if (value === '/refresh') setRevision(value => value + 1);
      else if (value === '/setup yes') {
        setNotice('Provisioning managed agents…');
        await project.setupAgents();
        if (mounted.current) setRevision(value => value + 1);
      } else if (value.startsWith('/create ')) {
        const separator = value.indexOf('|');
        const name = value.slice(8, separator).trim();
        const instructions = value.slice(separator + 1).trim();
        if (separator < 0 || !name || !instructions) throw new Error('Usage: /create Name | Instructions');
        setNotice('Creating agent…');
        const agent = await project.createAgent({ name, instructions });
        if (mounted.current) onSelect(agent.id);
      } else setNotice('/create Name | Instructions · /setup yes · /refresh');
    } catch (error) {
      if (mounted.current) setNotice(describeError(error));
    } finally {
      busy.current = false;
    }
  }
  return (
    <Picker
      title="Managed agents"
      items={items}
      notice={notice}
      state={state}
      height={height}
      active={active}
      onSelect={choice => onSelect(choice.id)}
      onCommand={value => {
        void command(value);
      }}
    />
  );
}
