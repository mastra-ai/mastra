import { randomUUID } from 'node:crypto';
import type { MastraProject, PlatformAgent } from '@mastra/platform';
import { Box, Text, useInput } from 'ink';
import { useContext, useEffect, useState } from 'react';
import { StateView, errorState } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { describeError, safeText } from './conversation.js';
import { RefreshContext, useDirty, useKeyHandler } from './navigation.js';
import type { TraceLink } from './navigation.js';
import { useTheme } from './theme.js';
import { Thread } from './thread.js';

type Threads = Awaited<ReturnType<PlatformAgent['listThreads']>>['threads'];

export function Workspace({
  project,
  agentId,
  resourceId,
  height,
  width,
  active,
  onBack,
  onTrace,
}: {
  project: MastraProject;
  agentId: string;
  resourceId: string;
  height: number;
  width: number;
  active: boolean;
  onBack: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
}) {
  const [agent, setAgent] = useState<PlatformAgent>();
  const [state, setState] = useState<ViewState>({ kind: 'loading', message: 'Loading agent…' });
  useEffect(() => {
    let disposed = false;
    void project
      .getAgent(agentId)
      .then(agent => {
        if (!disposed) setAgent(agent);
      })
      .catch(error => {
        if (!disposed) setState(errorState(error));
      });
    return () => {
      disposed = true;
    };
  }, [project, agentId]);
  if (!agent) return <StateView state={state} />;
  return (
    <AgentWorkspace
      agent={agent}
      resourceId={resourceId}
      height={height}
      width={width}
      active={active}
      onBack={onBack}
      onTrace={onTrace}
    />
  );
}

function AgentWorkspace({
  agent,
  resourceId,
  height,
  width,
  active,
  onBack,
  onTrace,
}: {
  agent: PlatformAgent;
  resourceId: string;
  height: number;
  width: number;
  active: boolean;
  onBack: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
}) {
  const theme = useTheme();
  const refresh = useContext(RefreshContext);
  const [threads, setThreads] = useState<Threads>([]);
  const [threadId, setThreadId] = useState<string>(() => randomUUID());
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [cursor, setCursor] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [perPage, setPerPage] = useState(50);
  const unsent = Object.values(drafts).filter(draft => draft.trim()).length;
  useDirty(`drafts:${agent.id}`, unsent ? `${unsent} unsent ${unsent === 1 ? 'message' : 'messages'}` : undefined);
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
        if (!disposed) setError(`${describeError(error)} · Showing the last loaded threads.`);
      });
    return () => {
      disposed = true;
    };
  }, [agent, resourceId, revision, perPage, refresh]);
  const choices = [{ id: '', title: '+ New conversation' }, ...threads];
  const selected = Math.min(cursor, choices.length - 1);
  const count = Math.max(1, height - 5);
  const start = Math.max(0, selected - count + 1);
  const sideWidth = Math.min(32, Math.floor(width / 3));
  // Tab moves chat → threads → navigation rail; Escape returns from threads to the chat.
  useKeyHandler(
    'tab',
    () => {
      setSidebar(value => !value);
      return !sidebar;
    },
    active,
  );
  useKeyHandler(
    'escape',
    () => {
      setSidebar(false);
      return true;
    },
    active && sidebar,
  );
  useInput(
    (input, key) => {
      if (key.ctrl && input === 'n') {
        setThreadId(randomUUID());
        setSidebar(false);
      }
      if (!sidebar) return;
      if (key.upArrow) setCursor(Math.max(0, selected - 1));
      if (key.downArrow) setCursor(Math.min(choices.length - 1, selected + 1));
      if (input === 'm' && hasMore) setPerPage(value => value + 50);
      if (key.return) {
        setThreadId(choices[selected]?.id || randomUUID());
        setSidebar(false);
      }
    },
    { isActive: active },
  );
  return (
    <Box height={height} width={width}>
      <Box
        width={sideWidth}
        flexDirection="column"
        paddingRight={1}
        borderStyle="single"
        borderTop={false}
        borderBottom={false}
        borderLeft={false}
        borderColor={sidebar && active ? theme.accent : theme.borderMuted}
      >
        <Text bold color={sidebar && active ? theme.accent : theme.text}>
          Threads
        </Text>
        <Text color={theme.muted} wrap="truncate-end">
          {safeText(agent.name)}
        </Text>
        <Box flexDirection="column" flexGrow={1} overflow="hidden" marginTop={1}>
          {choices.slice(start, start + count).map((item, index) => {
            const isCursor = selected === start + index;
            const isOpen = item.id === threadId;
            return (
              <Text
                key={item.id}
                color={sidebar && isCursor ? theme.accent : isOpen ? theme.text : theme.secondary}
                backgroundColor={sidebar && active && isCursor ? theme.selectedBackground : undefined}
                bold={isOpen}
                wrap="truncate-end"
              >
                {isCursor ? '▸ ' : '  '}
                {drafts[item.id]?.trim() ? '✎ ' : ''}
                {safeText(item.title || item.id)}
              </Text>
            );
          })}
        </Box>
        <Text color={theme.error} wrap="truncate-end">
          {error}
        </Text>
        <Text color={theme.muted}>{hasMore ? 'm more threads' : `${threads.length} threads`}</Text>
      </Box>
      <Thread
        key={threadId}
        agent={agent}
        resourceId={resourceId}
        threadId={threadId}
        height={height}
        width={width - sideWidth}
        focused={active && !sidebar}
        draft={drafts[threadId] ?? ''}
        onDraft={draft => setDrafts(value => ({ ...value, [threadId]: draft }))}
        onSent={() => setRevision(value => value + 1)}
        onDeleted={onBack}
        onTrace={onTrace}
      />
    </Box>
  );
}
