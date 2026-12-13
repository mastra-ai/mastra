import type { MastraPlatform } from '@mastra/platform';
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink';
import { useState } from 'react';
import { safeText } from './conversation.js';
import { colors } from './picker.js';
import { Agents, Projects } from './projects.js';
import { Workspace } from './workspace.js';

export interface PlatformTuiOptions {
  platform: MastraPlatform;
  resourceId: string;
  projectId?: string;
}

export function PlatformApp({ platform, resourceId, projectId: initialProject }: PlatformTuiOptions) {
  const [projectId, setProjectId] = useState(initialProject);
  const [agentId, setAgentId] = useState<string>();
  const { columns, rows } = useWindowSize();
  const { exit } = useApp();
  useInput((input, key) => {
    if (key.ctrl && input === 'q') exit();
    if (key.ctrl && input === 'p') {
      setAgentId(undefined);
      setProjectId(undefined);
    }
    if (key.ctrl && input === 'a') setAgentId(undefined);
  });
  if (columns < 70 || rows < 18) return <Text>Resize to at least 70×18. Ctrl+Q exits.</Text>;
  return (
    <Box flexDirection="column" width={columns} height={rows}>
      <Box height={3} borderStyle="single" borderColor={colors.border} paddingX={1} justifyContent="space-between">
        <Text bold color={colors.accent}>
          MASTRA / managed agents
        </Text>
        <Text dimColor wrap="truncate-end">
          {projectId ? safeText(projectId) : 'Projects'}
        </Text>
      </Box>
      {projectId ? (
        <ProjectScope
          key={projectId}
          platform={platform}
          projectId={projectId}
          agentId={agentId}
          resourceId={resourceId}
          height={rows - 4}
          width={columns}
          onAgent={setAgentId}
        />
      ) : (
        <Projects platform={platform} height={rows - 4} onSelect={setProjectId} />
      )}
      <Text dimColor wrap="truncate-end">
        {' '}
        Ctrl+P projects · Ctrl+A agents · Tab focus · Ctrl+N new thread · Ctrl+R refresh · Ctrl+Q quit
      </Text>
    </Box>
  );
}

function ProjectScope({
  platform,
  projectId,
  agentId,
  resourceId,
  height,
  width,
  onAgent,
}: PlatformTuiOptions & {
  projectId: string;
  agentId?: string;
  height: number;
  width: number;
  onAgent: (id?: string) => void;
}) {
  const [project] = useState(() => platform.getProject(projectId));
  if (!agentId) return <Agents project={project} height={height} onSelect={onAgent} />;
  return (
    <Workspace
      key={agentId}
      project={project}
      agentId={agentId}
      resourceId={resourceId}
      height={height}
      width={width}
      onBack={() => onAgent(undefined)}
    />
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
