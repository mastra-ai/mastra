import { randomUUID } from 'node:crypto';
import type { PlatformAgent, PlatformThreadSubscription } from '@mastra/platform';
import { Box, Text, useInput } from 'ink';
import { useEffect, useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import { Composer } from './components/chrome.js';
import { TextField } from './components/text-field.js';
import { accumulate, describeError, emptyConversation, safeText } from './conversation.js';
import type { Conversation } from './conversation.js';
import { useKeyHandler } from './navigation.js';
import type { TraceLink } from './navigation.js';
import { useTheme } from './theme.js';
import type { Theme } from './theme.js';

const help =
  '/help · /info · /trace · /rename Name · /instructions Text · /model provider/model · /approve toolCallId · /decline toolCallId · /stop · /reconnect · /delete agentId';

export function Thread({
  agent,
  resourceId,
  threadId,
  height,
  width,
  focused,
  draft,
  onDraft,
  onSent,
  onDeleted,
  onTrace,
}: {
  agent: PlatformAgent;
  resourceId: string;
  threadId: string;
  height: number;
  width: number;
  focused: boolean;
  draft: string;
  onDraft: (draft: string) => void;
  onSent: () => void;
  onDeleted: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
}) {
  const theme = useTheme();
  const [conversation, setConversation] = useState(emptyConversation);
  const [notice, setNotice] = useState('');
  const [detail, setDetail] = useState('');
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scroll, setScroll] = useState(0);
  const [revision, setRevision] = useState(0);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    let stream: PlatformThreadSubscription | undefined;
    let approvalEpoch = 0;
    async function recoverApprovals() {
      const epoch = ++approvalEpoch;
      try {
        const result = await agent.conversation.listSuspendedRuns({ resourceId, threadId });
        if (disposed || epoch !== approvalEpoch) return;
        const approvals = result.runs
          .flatMap(run => run.toolCalls)
          .flatMap(call =>
            call.requiresApproval && call.toolCallId
              ? [
                  {
                    id: call.toolCallId,
                    name: call.toolName ?? 'Tool',
                    args: safeText(JSON.stringify(call.args) ?? ''),
                  },
                ]
              : [],
          );
        setConversation(state => ({ ...state, approvals }));
      } catch (error) {
        if (!disposed) setNotice(`Could not load pending tools: ${describeError(error)}`);
      }
    }
    void (async () => {
      stream = await agent.conversation.subscribeToThread({
        resourceId,
        threadId,
        withInitialHistory: { perPage: 100 },
      });
      if (disposed) {
        stream.unsubscribe();
        return;
      }
      await stream.processDataStream({
        reconnect: { maxRetries: 5, delayMs: 1500 },
        idleTimeoutMs: 60_000,
        onChunk: chunk => {
          if (disposed) return;
          if (chunk.type === 'thread-history') {
            setConnected(true);
            if (chunk.payload.messages.length) void recoverApprovals();
          }
          if (chunk.type === 'tool-call-resumed' || chunk.type === 'tool-call-approval' || chunk.type === 'start')
            approvalEpoch++;
          setConversation(state => accumulate(state, chunk));
        },
      });
      if (!disposed) {
        setConnected(false);
        setNotice('Disconnected. /reconnect to resume.');
      }
    })().catch(error => {
      if (!disposed) {
        setConnected(false);
        setNotice(`${describeError(error)} · /reconnect to retry`);
      }
    });
    return () => {
      disposed = true;
      stream?.unsubscribe();
    };
  }, [agent, resourceId, threadId, revision]);

  const lines: Line[] = detail
    ? wrap(detail, width - 4).map(text => ({ text }))
    : transcript(conversation, agent.name, width - 4, theme);
  const viewport = Math.max(1, height - 8);
  const maxScroll = Math.max(0, lines.length - viewport);
  const offset = Math.min(scroll, maxScroll);
  const end = Math.max(viewport, lines.length - offset);
  useInput(
    (_value, key) => {
      if (key.pageUp) setScroll(Math.min(maxScroll, offset + viewport));
      if (key.pageDown) setScroll(Math.max(0, offset - viewport));
    },
    { isActive: focused },
  );
  useKeyHandler(
    'escape',
    () => {
      setDetail('');
      setScroll(0);
      return true;
    },
    focused && Boolean(detail),
  );

  async function submit(value: string) {
    const text = value.trim();
    if (!text || sending.current) return;
    if (!text.startsWith('/') && !connected) {
      setNotice('Wait for the thread connection, or use /reconnect.');
      return;
    }
    sending.current = true;
    setBusy(true);
    setNotice('');
    setDetail('');
    onDraft('');
    setScroll(0);
    let optimisticId: string | undefined;
    try {
      if (text === '/help') {
        setDetail(help.split(' · ').join('\n'));
        setScroll(Number.MAX_SAFE_INTEGER);
      } else if (text === '/trace') {
        if (!conversation.traceId && !conversation.lastRunId && !conversation.entries.length)
          setNotice('This conversation has no runs to trace yet.');
        else if (!onTrace) setNotice('Traces are not available here.');
        else onTrace({ threadId, traceId: conversation.traceId, runId: conversation.lastRunId });
      } else if (text === '/reconnect') {
        setConnected(false);
        setRevision(value => value + 1);
      } else if (text === '/info') {
        const details = await agent.details();
        if (mounted.current) {
          setDetail(safeText(JSON.stringify(details, undefined, 2)));
          setScroll(Number.MAX_SAFE_INTEGER);
        }
      } else if (text === '/stop') {
        if (!conversation.activeRunId) throw new Error('No active run is known. Reconnect to refresh the thread.');
        const result = await agent.conversation.abortThread({
          resourceId,
          threadId,
          expectedRunId: conversation.activeRunId,
        });
        if (mounted.current) setNotice(result.aborted ? 'Stop requested.' : 'The run is no longer active.');
      } else if (text.startsWith('/approve ') || text.startsWith('/decline ')) {
        await agent.conversation.sendToolApproval({
          resourceId,
          threadId,
          toolCallId: text.slice(text.indexOf(' ') + 1).trim(),
          approved: text.startsWith('/approve '),
        });
      } else if (text.startsWith('/rename ')) {
        await agent.update({ name: text.slice(8).trim() });
        if (mounted.current) {
          setNotice('Agent renamed.');
          onSent();
        }
      } else if (text.startsWith('/instructions ')) {
        await agent.update({ instructions: text.slice(14).trim() });
        if (mounted.current) setNotice('Instructions updated.');
      } else if (text.startsWith('/model ')) {
        await agent.update({ model: text.slice(7).trim() });
        if (mounted.current) setNotice('Model updated.');
      } else if (text === `/delete ${agent.id}`) {
        await agent.delete();
        if (mounted.current) onDeleted();
      } else if (text.startsWith('/delete'))
        setNotice(`Deletes this agent and its workspace. Confirm by typing /delete ${agent.id}`);
      else if (text.startsWith('/')) setNotice(help);
      else {
        optimisticId = randomUUID();
        setConversation(state => ({
          ...state,
          entries: [...state.entries, { id: optimisticId!, role: 'user', text: safeText(text) }],
        }));
        const response = await agent.conversation.sendMessage({
          resourceId,
          threadId,
          message: { contents: text, metadata: { clientMessageId: optimisticId } },
        });
        if (!response.accepted) throw new Error('Message was not accepted.');
        if (mounted.current) {
          setConversation(state => ({ ...state, lastRunId: response.runId }));
          onSent();
        }
      }
    } catch (error) {
      if (mounted.current) {
        setNotice(describeError(error));
        onDraft(value);
        if (optimisticId)
          setConversation(state => ({ ...state, entries: state.entries.filter(entry => entry.id !== optimisticId) }));
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const statusColor =
    conversation.status === 'Ready'
      ? theme.success
      : conversation.status === 'Running'
        ? theme.accent
        : conversation.status === 'Approval required'
          ? theme.warning
          : conversation.status === 'Run failed'
            ? theme.error
            : connected
              ? theme.secondary
              : theme.muted;
  return (
    <Box flexDirection="column" width={width} height={height} paddingX={1}>
      <Text wrap="truncate-end">
        <Text bold color={theme.text}>
          {safeText(agent.name)}
        </Text>
        <Text color={theme.muted}> · {safeText(threadId)}</Text>
      </Text>
      <Text wrap="truncate-end">
        <Text color={statusColor}>● {safeText(conversation.status)}</Text>
        {conversation.traceId ? <Text color={theme.muted}> · trace {safeText(conversation.traceId)}</Text> : null}
      </Text>
      <Box flexDirection="column" height={viewport} overflow="hidden" marginTop={1}>
        {lines.slice(Math.max(0, end - viewport), end).map((line, index) => (
          <Text key={index} color={line.color ?? theme.text} backgroundColor={line.background} bold={line.bold}>
            {line.text || ' '}
          </Text>
        ))}
      </Box>
      <Text color={theme.muted} wrap="truncate-end">
        {offset ? `${offset} lines below · ` : ''}PgUp/PgDn scroll
        {conversation.hasMore ? ' · Showing latest 100 stored messages' : ''}
        {detail ? ' · Esc closes details' : ''}
      </Text>
      <Box height={1} overflow="hidden">
        <Text color={theme.warning} wrap="truncate-end">
          {safeText(notice)}
        </Text>
      </Box>
      <Composer focused={focused}>
        <TextField
          value={draft}
          onChange={onDraft}
          focus={focused && !busy}
          placeholder={busy ? 'Sending…' : 'Message or /help'}
          onSubmit={value => {
            void submit(value);
          }}
        />
      </Composer>
    </Box>
  );
}

interface Line {
  text: string;
  color?: string;
  background?: string;
  bold?: boolean;
}

// Remote text is untrusted and can be arbitrarily long: cap it before wrapping.
const maxEntryCharacters = 20_000;
const maxLines = 5_000;

function wrap(text: string, width: number): string[] {
  const bounded =
    text.length > maxEntryCharacters
      ? `${text.slice(0, maxEntryCharacters)}\n… truncated ${text.length - maxEntryCharacters} characters`
      : text;
  return wrapAnsi(safeText(bounded), Math.max(1, width), { hard: true, trim: false }).split('\n');
}

function transcript(conversation: Conversation, agentName: string, width: number, theme: Theme): Line[] {
  if (!conversation.entries.length && !conversation.approvals.length)
    return [
      { text: 'Start a conversation. Runs continue when you switch sections, threads or exit.', color: theme.muted },
    ];
  const lines: Line[] = [];
  for (const entry of conversation.entries) {
    if (lines.length) lines.push({ text: '' });
    if (entry.role === 'user') {
      // Shaded like Mastra Code's user message panel.
      for (const text of wrap(entry.text, width - 2))
        lines.push({ text: ` ${text.padEnd(width - 2)} `, color: theme.text, background: theme.userBackground });
    } else if (entry.role === 'tool') {
      for (const text of wrap(`⚙ ${entry.text}`, width - 2))
        lines.push({ text: ` ${text.padEnd(width - 2)} `, color: theme.secondary, background: theme.toolBackground });
    } else {
      lines.push({
        text: entry.role === 'assistant' ? safeText(agentName) : safeText(entry.role),
        color: theme.accent,
        bold: true,
      });
      for (const text of wrap(entry.text, width)) lines.push({ text });
    }
  }
  for (const call of conversation.approvals) {
    lines.push({ text: '' });
    lines.push({ text: `APPROVAL REQUIRED: ${safeText(call.name)}`, color: theme.warning, bold: true });
    for (const text of wrap(call.args, width)) lines.push({ text, color: theme.secondary });
    lines.push({ text: `/approve ${safeText(call.id)}  or  /decline ${safeText(call.id)}`, color: theme.warning });
  }
  return lines.length > maxLines
    ? [{ text: `… ${lines.length - maxLines} earlier lines hidden`, color: theme.muted }, ...lines.slice(-maxLines)]
    : lines;
}
