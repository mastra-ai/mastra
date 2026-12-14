import type { MastraPlatform } from '@mastra/platform';
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink';
import { useMemo, useState } from 'react';
import { Footer, Header } from './components/chrome.js';
import { DirtyContext, DirtyRegistry, RefreshContext, ShellContext } from './navigation.js';
import type { Shell } from './navigation.js';
import { ProjectWorkspace } from './project-workspace.js';
import { Projects } from './projects.js';
import { ThemeContext, themes } from './theme.js';
import type { ThemeName } from './theme.js';

export type { ThemeName } from './theme.js';

export interface PlatformTuiOptions {
  platform: MastraPlatform;
  resourceId: string;
  projectId?: string;
  /** Color scheme; defaults to dark. Switch at runtime with Ctrl+K or /theme. */
  theme?: ThemeName;
}

const minimum = { columns: 70, rows: 18 };

export function PlatformApp({
  platform,
  resourceId,
  projectId: initialProject,
  theme: initialTheme,
}: PlatformTuiOptions) {
  const [themeName, setThemeName] = useState<ThemeName>(initialTheme ?? 'dark');
  const [project, setProject] = useState(initialProject ? { id: initialProject, name: initialProject } : undefined);
  const projectHandle = useMemo(() => project && platform.getProject(project.id), [platform, project?.id]);
  const [refresh, setRefresh] = useState(0);
  const [confirmation, setConfirmation] = useState<{ key: string; message: string }>();
  const [dirty] = useState(() => new DirtyRegistry());
  const { columns, rows } = useWindowSize();
  const { exit } = useApp();
  const theme = themes[themeName];
  const tooSmall = columns < minimum.columns || rows < minimum.rows;
  const toggleTheme = () => setThemeName(value => (value === 'dark' ? 'light' : 'dark'));
  const shell: Shell = {
    confirming: Boolean(confirmation),
    guard(key, action, run) {
      const unsaved = dirty.describe();
      if (!unsaved || confirmation?.key === key) {
        setConfirmation(undefined);
        run();
      } else
        setConfirmation({
          key,
          message: `${unsaved} will be discarded. Press Ctrl+${key.toUpperCase()} again to ${action}, Esc to stay`,
        });
    },
  };
  useInput((input, key) => {
    if (key.ctrl && input === 'q') shell.guard('q', 'quit', exit);
    else if (key.ctrl && input === 'p') shell.guard('p', 'switch projects', () => setProject(undefined));
    else if (key.ctrl && input === 'r') setRefresh(value => value + 1);
    else if (key.escape && confirmation) setConfirmation(undefined);
  });
  return (
    <ThemeContext.Provider value={theme}>
      <ShellContext.Provider value={shell}>
        <DirtyContext.Provider value={dirty}>
          <RefreshContext.Provider value={refresh}>
            <Box flexDirection="column" width={columns} height={rows} backgroundColor={theme.background}>
              {tooSmall && (
                <Text color={theme.warning}>
                  Resize to at least {minimum.columns}×{minimum.rows} (now {columns}×{rows}). Your place is kept. Ctrl+Q
                  exits.
                </Text>
              )}
              {/* Stays mounted while too small, so drafts, selections and live threads survive a resize. */}
              <Box display={tooSmall ? 'none' : 'flex'} flexDirection="column" width={columns} height={rows}>
                {project && projectHandle ? (
                  <ProjectWorkspace
                    key={project.id}
                    project={projectHandle}
                    projectName={project.name}
                    resourceId={resourceId}
                    width={columns}
                    height={rows}
                    active={!tooSmall}
                    notice={confirmation?.message}
                    onTheme={toggleTheme}
                    onProjects={() => shell.guard('p', 'switch projects', () => setProject(undefined))}
                  />
                ) : (
                  <>
                    <Header width={columns} title="Projects" />
                    <Box paddingX={1} height={rows - 3}>
                      <Projects
                        platform={platform}
                        height={rows - 3}
                        active={!tooSmall}
                        onTheme={toggleTheme}
                        onSelect={choice => setProject({ id: choice.id, name: choice.name })}
                      />
                    </Box>
                    <Footer hints="Type to filter · ↑↓ select · Enter open · /theme · Ctrl+R refresh · Ctrl+Q quit" />
                  </>
                )}
              </Box>
            </Box>
          </RefreshContext.Provider>
        </DirtyContext.Provider>
      </ShellContext.Provider>
    </ThemeContext.Provider>
  );
}

export async function launchPlatformTui(options: PlatformTuiOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('The managed-agent workspace needs an interactive terminal.');
  const app = render(<PlatformApp {...options} />, { alternateScreen: true, interactive: true });
  try {
    await app.waitUntilExit();
  } finally {
    app.unmount();
  }
}
