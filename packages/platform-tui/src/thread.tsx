import { randomUUID } from 'node:crypto';
import type { PlatformAgent, PlatformThreadSubscription } from '@mastra/platform';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { useEffect, useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import { accumulate, describeError, emptyConversation, safeText } from './conversation.js';
import { colors } from './picker.js';

const help =
  '/help · /info · /rename Name · /instructions Text · /model provider/model · /approve toolCallId · /decline toolCallId · /stop · /reconnect · /delete agentId';

export function Thread({
  agent,
  resourceId,
  threadId,
  height,
  width,
  focused,
  onSent,
  onDeleted,
}: {
  agent: PlatformAgent;
  resourceId: string;
  threadId: string;
  height: number;
  width: number;
  focused: boolean;
  onSent: () => void;
  onDeleted: () => void;
}) {
  const [conversation, setConversation] = useState(emptyConversation);
  const [input, setInput] = useState('');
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

  const body =
    conversation.entries.map(entry => `${entry.role.toUpperCase()}\n${entry.text}`).join('\n\n') ||
    'Start a conversation. Runs continue when you switch threads or exit.';
  const approvalText = conversation.approvals
    .map(call => `APPROVAL REQUIRED: ${call.name}\n${call.args}\n/approve ${call.id}  or  /decline ${call.id}`)
    .join('\n\n');
  const lines = wrapAnsi(
    safeText(detail || `${body}${approvalText ? `\n\n${approvalText}` : ''}`),
    Math.max(1, width - 4),
    { hard: true, trim: false },
  ).split('\n');
  const viewport = Math.max(1, height - 9);
  const maxScroll = Math.max(0, lines.length - viewport);
  const offset = Math.min(scroll, maxScroll);
  const end = Math.max(viewport, lines.length - offset);
  useInput(
    (_value, key) => {
      if (key.pageUp) setScroll(Math.min(maxScroll, offset + viewport));
      if (key.pageDown) setScroll(Math.max(0, offset - viewport));
      if (key.escape) {
        setDetail('');
        setScroll(0);
      }
    },
    { isActive: focused },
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
    setInput('');
    setScroll(0);
    let optimisticId: string | undefined;
    try {
      if (text === '/help') {
        setDetail(help.split(' · ').join('\n'));
        setScroll(Number.MAX_SAFE_INTEGER);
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
        if (mounted.current) onSent();
      }
    } catch (error) {
      if (mounted.current) {
        setNotice(describeError(error));
        setInput(value);
        if (optimisticId)
          setConversation(state => ({ ...state, entries: state.entries.filter(entry => entry.id !== optimisticId) }));
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Box flexDirection="column" width={width} height={height} paddingX={1}>
      <Text bold color={colors.accent} wrap="truncate-end">
        {safeText(agent.name)} / {safeText(threadId)}
      </Text>
      <Text color={connected ? colors.success : colors.muted} wrap="truncate-end">
        {safeText(conversation.status)}
        {conversation.traceId ? ` · trace ${safeText(conversation.traceId)}` : ''}
      </Text>
      <Box flexDirection="column" height={viewport} overflow="hidden" marginTop={1}>
        {lines.slice(Math.max(0, end - viewport), end).map((line, index) => (
          <Text key={index}>{line || ' '}</Text>
        ))}
      </Box>
      <Text dimColor wrap="truncate-end">
        {offset ? `${offset} lines below · ` : ''}PgUp/PgDn scroll
        {conversation.hasMore ? ' · Showing latest 100 stored messages' : ''}
      </Text>
      <Box height={1} overflow="hidden">
        <Text color={colors.muted} wrap="truncate-end">
          {safeText(notice)}
        </Text>
      </Box>
      <Box
        height={3}
        borderStyle="round"
        borderColor={focused ? colors.accent : colors.border}
        paddingX={1}
        overflow="hidden"
      >
        <Text color={colors.accent}>› </Text>
        <TextInput
          value={input}
          onChange={setInput}
          focus={focused && !busy}
          placeholder={busy ? 'Sending…' : 'Message or /help'}
          onSubmit={value => {
            void submit(value);
          }}
        />
      </Box>
    </Box>
  );
}
