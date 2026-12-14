import type { MastraProject, PlatformEnvironment } from '@mastra/platform';
import { Box, Text, useInput } from 'ink';
import { useContext, useEffect, useState } from 'react';
import { Footer, Header, SectionTitle, StateView, errorState } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { Palette } from './components/palette.js';
import type { PaletteItem } from './components/palette.js';
import { Rail, railWidth } from './components/rail.js';
import {
  KeyRouter,
  KeyRouterContext,
  RefreshContext,
  ShellContext,
  domains,
  scopeLabel,
  scopeNote,
} from './navigation.js';
import type { DomainId, TraceLink, WorkspaceScope } from './navigation.js';
import { Agents } from './projects.js';
import { Traces } from './screens/traces.js';
import { useTheme } from './theme.js';
import { Workspace } from './workspace.js';

type Focus = 'rail' | 'content';
type Overlay = 'palette' | 'help' | undefined;

const keyHelp = [
  ['Ctrl+K', 'Go to a section, environment, theme or help'],
  ['Tab', 'Next pane: chat → threads → navigation → content'],
  ['Esc', 'Cancel, close details, then return to navigation'],
  ['↑↓ / 1-7', 'Choose a section in the navigation rail'],
  ['Enter', 'Open the focused item'],
  ['Ctrl+A', 'Managed agents'],
  ['Ctrl+N', 'New conversation in the open agent'],
  ['Ctrl+R', 'Refresh the visible data'],
  ['Ctrl+P', 'Switch project'],
  ['Ctrl+Q', 'Quit (runs keep going on Platform)'],
];

export function ProjectWorkspace({
  project,
  projectName,
  resourceId,
  width,
  height,
  active,
  notice,
  onTheme,
  onProjects,
}: {
  project: MastraProject;
  projectName: string;
  resourceId: string;
  width: number;
  height: number;
  /** False while the terminal is too small, so nothing hidden consumes keys. */
  active: boolean;
  notice?: string;
  onTheme: () => void;
  onProjects: () => void;
}) {
  const theme = useTheme();
  const refresh = useContext(RefreshContext);
  const shell = useContext(ShellContext);
  const [router] = useState(() => new KeyRouter());
  const [domain, setDomain] = useState<DomainId>('agents');
  const [focus, setFocus] = useState<Focus>('content');
  const [overlay, setOverlay] = useState<Overlay>();
  const [scope, setScope] = useState<WorkspaceScope>({});
  const [environments, setEnvironments] = useState<PlatformEnvironment[]>([]);
  const [environmentState, setEnvironmentState] = useState<ViewState | undefined>({
    kind: 'loading',
    message: 'Loading environments…',
  });
  const [agentId, setAgentId] = useState<string>();
  const [localNotice, setLocalNotice] = useState('');
  const [traceLink, setTraceLink] = useState<TraceLink>();
  // Sections mount on first visit and stay mounted, so their selection survives navigation.
  const [visited, setVisited] = useState<ReadonlySet<DomainId>>(() => new Set(['agents']));
  useEffect(() => {
    let disposed = false;
    setEnvironmentState({ kind: 'loading', message: 'Loading environments…' });
    void project.environments
      .list()
      .then(items => {
        if (disposed) return;
        setEnvironments(items);
        setEnvironmentState(items.length ? undefined : { kind: 'empty', message: 'This project has no environments.' });
      })
      .catch(error => {
        if (!disposed) setEnvironmentState(errorState(error));
      });
    return () => {
      disposed = true;
    };
  }, [project, refresh]);
  useEffect(() => {
    // A refreshed list that no longer has the selected environment drops back to project scope, visibly.
    if ((environmentState && environmentState.kind !== 'empty') || !scope.environmentId) return;
    if (environments.some(item => item.id === scope.environmentId)) return;
    setLocalNotice(`${scope.environmentName} no longer exists; showing project-wide data.`);
    setScope({});
  }, [environments, environmentState, scope]);

  const collapsed = width < 100;
  const bodyHeight = height - 3;
  const contentWidth = width - railWidth(width) - 2;
  const contentActive = active && focus === 'content' && !overlay && !shell.confirming;
  const domainIndex = domains.findIndex(item => item.id === domain);

  function choose(next: DomainId, focusContent = true) {
    setDomain(next);
    setVisited(current => (current.has(next) ? current : new Set([...current, next])));
    setOverlay(undefined);
    setLocalNotice('');
    if (focusContent) setFocus('content');
  }

  const paletteItems: PaletteItem[] = [
    ...domains.map((item, index) => ({
      id: `domain:${item.id}`,
      label: item.label,
      hint: `section ${index + 1}`,
      run: () => choose(item.id),
    })),
    {
      id: 'scope:project',
      label: 'Project-wide',
      hint: scope.environmentId ? 'scope' : 'scope · current',
      run: () => {
        setScope({});
        setOverlay(undefined);
      },
    },
    ...environments.map(environment => ({
      id: `scope:${environment.id}`,
      label: `Environment: ${environment.name}`,
      hint: [environment.type, environment.region, environment.id === scope.environmentId ? 'current' : undefined]
        .filter(Boolean)
        .join(' · '),
      run: () => {
        setScope({ environmentId: environment.id, environmentName: environment.name });
        setOverlay(undefined);
      },
    })),
    ...(environmentState && environmentState.kind !== 'empty'
      ? [{ id: 'scope:state', label: 'Environments', hint: environmentState.message, run: () => setOverlay(undefined) }]
      : []),
    {
      id: 'theme',
      label: `Switch to ${theme.name === 'dark' ? 'light' : 'dark'} theme`,
      run: () => {
        onTheme();
        setOverlay(undefined);
      },
    },
    { id: 'help', label: 'Keyboard help', run: () => setOverlay('help') },
    { id: 'projects', label: 'Switch project', hint: 'Ctrl+P', run: onProjects },
  ];

  useInput(
    (input, key) => {
      // The guard owns confirmation, so Ctrl+A must reach it while one is pending.
      if (key.ctrl && input === 'a') {
        const leave = () => {
          setAgentId(undefined);
          choose('agents');
        };
        if (agentId) shell.guard('a', 'return to agents', leave);
        else leave();
        return;
      }
      if (shell.confirming) return;
      if (key.ctrl && input === 'k') {
        setOverlay(value => (value === 'palette' ? undefined : 'palette'));
        return;
      }
      if (key.escape) {
        if (overlay) setOverlay(undefined);
        else if (focus === 'content' && !router.dispatch('escape')) setFocus('rail');
        return;
      }
      if (key.tab) {
        if (overlay) return;
        if (focus === 'rail') setFocus('content');
        else if (!router.dispatch('tab')) setFocus('rail');
        return;
      }
      if (focus !== 'rail' || overlay) return;
      if (key.upArrow) choose(domains[Math.max(0, domainIndex - 1)]!.id, false);
      if (key.downArrow) choose(domains[Math.min(domains.length - 1, domainIndex + 1)]!.id, false);
      const number = Number(input);
      if (number >= 1 && number <= domains.length) choose(domains[number - 1]!.id, false);
      if (key.return) setFocus('content');
      if (input === '?') setOverlay('help');
    },
    { isActive: active },
  );

  const hints = overlay
    ? 'Esc close'
    : focus === 'rail'
      ? '↑↓/1-7 section · Enter open · Tab content · Ctrl+K go to · ? help · Ctrl+P projects · Ctrl+Q quit'
      : domain === 'agents' && agentId
        ? 'Enter send · Tab threads · Ctrl+N new thread · Ctrl+A agents · Esc navigation · Ctrl+K go to'
        : domain === 'agents'
          ? 'Type to filter · Enter open · Esc navigation · Ctrl+K go to · Ctrl+R refresh · Ctrl+Q quit'
          : domain === 'traces'
            ? 'Esc back · Ctrl+K go to · Ctrl+R refresh · Ctrl+P projects · Ctrl+Q quit'
            : 'Esc navigation · Ctrl+K go to · Ctrl+R refresh · Ctrl+Q quit';
  const sectionHeight = bodyHeight - 3;
  const environmentContext =
    environmentState?.kind === 'error' || environmentState?.kind === 'denied' ? ' · environments unavailable' : '';

  return (
    <KeyRouterContext.Provider value={router}>
      <Box flexDirection="column" width={width} height={height}>
        <Header width={width} title={projectName} context={`${scopeLabel(scope)}${environmentContext}`} />
        <Box height={bodyHeight}>
          <Rail
            domain={domain}
            focused={active && focus === 'rail' && !overlay}
            collapsed={collapsed}
            height={bodyHeight}
          />
          <Box flexDirection="column" width={contentWidth} height={bodyHeight} paddingLeft={1}>
            {overlay === 'palette' && (
              <Palette items={paletteItems} height={bodyHeight} active={active && !shell.confirming} />
            )}
            {overlay === 'help' && <Help />}
            <Box display={overlay ? 'none' : 'flex'} flexDirection="column" height={bodyHeight}>
              <SectionTitle title={domains[domainIndex]!.label} note={scopeNote(domain, scope)} />
              <Box marginTop={1} display={domain === 'agents' ? 'flex' : 'none'} height={sectionHeight}>
                {agentId ? (
                  <Workspace
                    key={agentId}
                    project={project}
                    agentId={agentId}
                    resourceId={resourceId}
                    height={sectionHeight}
                    width={contentWidth - 1}
                    active={contentActive && domain === 'agents'}
                    onBack={() => setAgentId(undefined)}
                    onTrace={link => {
                      setTraceLink(current => ({ ...link, id: (current?.id ?? 0) + 1 }));
                      choose('traces');
                    }}
                  />
                ) : (
                  <Agents
                    project={project}
                    height={sectionHeight}
                    active={contentActive && domain === 'agents'}
                    onSelect={setAgentId}
                  />
                )}
              </Box>
              {visited.has('traces') && (
                <Box marginTop={1} display={domain === 'traces' ? 'flex' : 'none'} height={sectionHeight}>
                  <Traces
                    project={project}
                    scope={scope}
                    link={traceLink}
                    height={sectionHeight}
                    width={contentWidth - 1}
                    active={contentActive && domain === 'traces'}
                    visible={active && domain === 'traces'}
                  />
                </Box>
              )}
              {domain !== 'agents' && domain !== 'traces' && (
                <StateView
                  state={{
                    kind: 'not-implemented',
                    message: `${domains[domainIndex]!.label} inspection is not part of this build yet. Nothing has been loaded, so this is not an empty result.`,
                  }}
                />
              )}
            </Box>
          </Box>
        </Box>
        <Footer hints={hints} notice={notice || localNotice} />
      </Box>
    </KeyRouterContext.Provider>
  );
}

function Help() {
  const theme = useTheme();
  return (
    <Box flexDirection="column">
      <Text bold color={theme.accent}>
        Keyboard
      </Text>
      {keyHelp.map(([keys, description]) => (
        <Text key={keys} wrap="truncate-end">
          <Text color={theme.text}>{keys!.padEnd(10)}</Text>
          <Text color={theme.secondary}>{description}</Text>
        </Text>
      ))}
    </Box>
  );
}
