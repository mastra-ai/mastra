import type { MastraPlatform, MastraProject } from '@mastra/platform';
import { useEffect, useRef, useState } from 'react';
import { describeError } from './conversation.js';
import { Picker } from './picker.js';
import type { Choice } from './picker.js';

export function Projects({
  platform,
  height,
  onSelect,
}: {
  platform: MastraPlatform;
  height: number;
  onSelect: (id: string) => void;
}) {
  const [items, setItems] = useState<Choice[]>([]);
  const [notice, setNotice] = useState('Loading projects…');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    void platform.projects
      .list()
      .then(projects => {
        if (disposed) return;
        setItems(projects);
        setNotice(projects.length ? 'Choose a project' : 'No projects. Create one with mastra studio projects create.');
      })
      .catch(error => {
        if (!disposed) setNotice(describeError(error));
      });
    return () => {
      disposed = true;
    };
  }, [platform, revision]);
  return (
    <Picker
      title="Projects"
      items={items}
      notice={notice}
      height={height}
      onSelect={onSelect}
      onCommand={command => {
        if (command === '/refresh') {
          setNotice('Loading projects…');
          setRevision(value => value + 1);
        } else setNotice('/refresh reloads projects. Type to filter, then Enter to open.');
      }}
    />
  );
}

export function Agents({
  project,
  height,
  onSelect,
}: {
  project: MastraProject;
  height: number;
  onSelect: (id: string) => void;
}) {
  const [items, setItems] = useState<Choice[]>([]);
  const [notice, setNotice] = useState('Loading agents…');
  const [revision, setRevision] = useState(0);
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
    void project
      .agentsSetupStatus()
      .then(async status => {
        if (disposed) return;
        if (status !== 'ready') {
          setNotice(`Agent setup: ${status}. /setup yes enables managed agents for this project.`);
          return;
        }
        const agents = await project.listAgents();
        if (disposed) return;
        setItems(
          Object.entries(agents).map(([id, agent]) => ({ id, name: agent.name, description: agent.description ?? id })),
        );
        setNotice('/create Name | Instructions · /refresh · Ctrl+P projects');
      })
      .catch(error => {
        if (!disposed) setNotice(describeError(error));
      });
    return () => {
      disposed = true;
    };
  }, [project, revision]);
  async function command(value: string) {
    if (busy.current) return;
    busy.current = true;
    try {
      if (value === '/refresh') {
        setNotice('Loading agents…');
        setRevision(value => value + 1);
      } else if (value === '/setup yes') {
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
      height={height}
      onSelect={onSelect}
      onCommand={value => {
        void command(value);
      }}
    />
  );
}
