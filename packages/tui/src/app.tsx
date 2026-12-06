import { SyntaxStyle } from '@opentui/core';
import { useKeyboard, useRenderer } from '@opentui/react';
import { useMemo, useState, useSyncExternalStore } from 'react';

import type { AgentChatSession, ChatItem, ChatState } from './session';

const toolStatus: Record<Extract<ChatItem, { kind: 'tool' }>['status'], [string, string]> = {
  running: ['running', 'yellow'],
  'awaiting-approval': ['awaiting approval', 'magenta'],
  done: ['done', 'green'],
  error: ['failed', 'red'],
  declined: ['declined', 'gray'],
};

function preview(value: unknown) {
  const text = JSON.stringify(value) ?? '';
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function Item({ item, streaming, syntaxStyle }: { item: ChatItem; streaming: boolean; syntaxStyle: SyntaxStyle }) {
  switch (item.kind) {
    case 'user':
      return (
        <text marginTop={1}>
          <span fg="blue">
            <b>› </b>
          </span>
          {item.text}
        </text>
      );
    case 'assistant':
      return <markdown content={item.text} syntaxStyle={syntaxStyle} streaming={streaming} />;
    case 'tool': {
      const [label, color] = toolStatus[item.status];
      return (
        <text>
          <span fg="gray">⚙ </span>
          <b>{item.toolName}</b>
          <span fg="gray"> {preview(item.args)} </span>
          <span fg={color}>{label}</span>
        </text>
      );
    }
    case 'error':
      return <text fg="red">✗ {item.text}</text>;
  }
}

function StatusLine({ state }: { state: ChatState }) {
  if (state.pendingApproval) {
    const { toolName, args } = state.pendingApproval;
    return (
      <text fg="magenta">
        Allow <b>{toolName}</b> {preview(args)}? <b>[y]es / [n]o</b>
      </text>
    );
  }
  if (state.runId) {
    return (
      <text>
        <span fg="yellow">Working… </span>
        <span fg="gray">esc to stop</span>
      </text>
    );
  }
  return <text fg="gray">enter to send · ctrl+c to exit</text>;
}

export interface ChatAppProps {
  session: AgentChatSession;
  title: string;
  onExit: () => void;
}

export function ChatApp({ session, title, onExit }: ChatAppProps) {
  const renderer = useRenderer();
  const syntaxStyle = useMemo(() => SyntaxStyle.create(renderer.nativeScene), [renderer]);
  const state = useSyncExternalStore(
    listener => session.onChange(listener),
    () => session.state,
  );
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  useKeyboard(key => {
    if (key.ctrl && key.name === 'c') return onExit();
    if (state.pendingApproval && (key.name === 'y' || key.name === 'n')) {
      session.respondToApproval(key.name === 'y').catch(fail);
      return;
    }
    if (key.name === 'escape' && state.runId) session.abort();
  });

  const submit = (value: string) => {
    const message = value.trim();
    if (!message || state.pendingApproval) return;
    setDraft('');
    setError(null);
    session.send(message).catch(fail);
  };

  const last = state.items.at(-1);

  return (
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <text>
        <b>{title}</b>
        <span fg="gray"> · thread {session.threadId}</span>
      </text>
      <scrollbox flexGrow={1} stickyScroll stickyStart="bottom">
        {state.items.map(item => (
          <Item
            key={item.id}
            item={item}
            syntaxStyle={syntaxStyle}
            streaming={!!state.runId && item === last && item.kind === 'assistant'}
          />
        ))}
        {error && <text fg="red">✗ {error}</text>}
      </scrollbox>
      <StatusLine state={state} />
      <box border borderColor="gray" height={3}>
        <input
          value={draft}
          onInput={setDraft}
          onSubmit={submit as (value: unknown) => void}
          focused={!state.pendingApproval}
          placeholder="Message the agent"
        />
      </box>
    </box>
  );
}
