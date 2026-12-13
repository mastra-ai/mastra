import { randomUUID } from 'node:crypto';
import type { MastraProject, PlatformAgent } from '@mastra/platform';
import { Box, Text, useInput } from 'ink';
import { useEffect, useState } from 'react';
import { describeError, safeText } from './conversation.js';
import { colors } from './picker.js';
import { Thread } from './thread.js';

type Threads = Awaited<ReturnType<PlatformAgent['listThreads']>>['threads'];

export function Workspace({
  project,
  agentId,
  resourceId,
  height,
  width,
  onBack,
}: {
  project: MastraProject;
  agentId: string;
  resourceId: string;
  height: number;
  width: number;
  onBack: () => void;
}) {
  const [agent, setAgent] = useState<PlatformAgent>();
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    void project
      .getAgent(agentId)
      .then(agent => {
        if (!disposed) setAgent(agent);
      })
      .catch(error => {
        if (!disposed) setError(describeError(error));
      });
    return () => {
      disposed = true;
    };
  }, [project, agentId]);
  if (error) return <Text color={colors.error}>{error} · Ctrl+A returns to agents</Text>;
  if (!agent) return <Text dimColor>Loading agent…</Text>;
  return <AgentWorkspace agent={agent} resourceId={resourceId} height={height} width={width} onBack={onBack} />;
}

function AgentWorkspace({
  agent,
  resourceId,
  height,
  width,
  onBack,
}: {
  agent: PlatformAgent;
  resourceId: string;
  height: number;
  width: number;
  onBack: () => void;
}) {
  const [threads, setThreads] = useState<Threads>([]);
  const [threadId, setThreadId] = useState<string>(() => randomUUID());
  const [cursor, setCursor] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [perPage, setPerPage] = useState(50);
  useEffect(() => {
    let disposed = false;
    void agent
      .listThreads({ resourceId, perPage })
      .then(result => {
        if (disposed) return;
        setThreads(result.threads);
        setHasMore(result.hasMore);
        setError('');
      })
      .catch(error => {
        if (!disposed) setError(describeError(error));
      });
    return () => {
      disposed = true;
    };
  }, [agent, resourceId, revision, perPage]);
  const choices = [{ id: '', title: '+ New conversation' }, ...threads];
  const selected = Math.min(cursor, choices.length - 1);
  const count = Math.max(1, height - 7);
  const start = Math.max(0, selected - count + 1);
  const sideWidth = Math.min(32, Math.floor(width / 3));
  useInput((input, key) => {
    if (key.tab) setSidebar(value => !value);
    if (key.ctrl && input === 'n') {
      setThreadId(randomUUID());
      setSidebar(false);
    }
    if (key.ctrl && input === 'r') {
      setError('');
      setRevision(value => value + 1);
    }
    if (!sidebar) return;
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
    if (key.downArrow) setCursor(Math.min(choices.length - 1, selected + 1));
    if (input === 'm' && hasMore) setPerPage(value => value + 50);
    if (key.return) {
      setThreadId(choices[selected]?.id || randomUUID());
      setSidebar(false);
    }
  });
  return (
    <Box height={height} width={width}>
      <Box
        width={sideWidth}
        borderStyle="round"
        borderColor={sidebar ? colors.accent : colors.border}
        flexDirection="column"
        paddingX={1}
      >
        <Text bold color={colors.accent}>
          Threads
        </Text>
        <Text dimColor wrap="truncate-end">
          {safeText(agent.name)}
        </Text>
        <Box flexDirection="column" flexGrow={1} overflow="hidden" marginTop={1}>
          {choices.slice(start, start + count).map((item, index) => (
            <Text
              key={item.id}
              color={sidebar && selected === start + index ? colors.accent : undefined}
              bold={item.id === threadId}
              wrap="truncate-end"
            >
              {selected === start + index ? '› ' : '  '}
              {safeText(item.title || item.id)}
            </Text>
          ))}
        </Box>
        <Text color={colors.error} wrap="truncate-end">
          {error}
        </Text>
        <Text dimColor>{hasMore ? 'm: more threads' : `${threads.length} threads`}</Text>
      </Box>
      <Thread
        key={threadId}
        agent={agent}
        resourceId={resourceId}
        threadId={threadId}
        height={height}
        width={width - sideWidth}
        focused={!sidebar}
        onSent={() => setRevision(value => value + 1)}
        onDeleted={onBack}
      />
    </Box>
  );
}
