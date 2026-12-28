import { isSystemReminderMessage } from '../../memory/system-reminders';
import type { MastraDBMessage, MastraMessagePart } from '../message-list';
import { isTerminalToolInvocationState } from '../message-list/utils/tool-invocation-state';
import { isUserAuthoredMessage } from '../signals';

const USER_TEXT_LIMIT = 1_000;
const ASSISTANT_TEXT_LIMIT = 2_000;
const TRANSCRIPT_LIMIT = 12_000;

export interface PromptSuggestionTranscript {
  /** User and assistant lines, oldest first, for the suggestion model to read. */
  text: string;
  /** ID of the agent's latest reply, which the suggestion follows. */
  afterMessageId: string;
}

type Speaker = 'User' | 'Assistant';

interface Turn {
  speaker: Speaker;
  texts: string[];
  tools: string[];
  files: number;
  pendingTool: boolean;
  lastMessageId: string;
}

function headOf(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// The end of a reply is where it asks a question or proposes a next step, so that is what stays.
function tailOf(text: string, limit: number): string {
  return text.length > limit ? `…${text.slice(-limit)}` : text;
}

function readPart(turn: Turn, part: MastraMessagePart) {
  if (part.type === 'text') {
    const text = part.text.trim();
    if (text) turn.texts.push(text);
  } else if (part.type === 'tool-invocation') {
    const { toolName, state } = part.toolInvocation;
    if (!turn.tools.includes(toolName)) turn.tools.push(toolName);
    if (!isTerminalToolInvocationState(state)) turn.pendingTool = true;
  } else if (part.type === 'file') {
    turn.files += 1;
  }
}

function formatTurn(turn: Turn): string {
  const text = turn.texts.join('\n');
  if (turn.speaker === 'User') {
    const files = turn.files ? `[attached ${turn.files === 1 ? 'a file' : `${turn.files} files`}]` : '';
    return `User: ${[headOf(text, USER_TEXT_LIMIT), files].filter(Boolean).join(' ')}`;
  }
  const tools = turn.tools.length ? ` (used tools: ${turn.tools.join(', ')})` : '';
  return `Assistant: ${tailOf(text, ASSISTANT_TEXT_LIMIT)}${tools}`;
}

/**
 * The conversation a suggestion is written from, or `null` when the thread isn't waiting on the
 * user: its latest message is not a finished assistant reply with text, or a tool call is still
 * open (waiting for approval, or suspended). Messages are the thread's stored messages, oldest first.
 * Reasoning and tool output are left out: the model only needs what the user saw. `lastTurns`, at
 * least 1, caps the user and assistant turns kept. Set `startsThread` to false when `messages` is
 * only the end of the thread: a reply with no user turn in view then still gets a suggestion, since
 * the user spoke earlier.
 */
export function buildPromptSuggestionTranscript(
  messages: MastraDBMessage[],
  lastTurns: number,
  { startsThread = true }: { startsThread?: boolean } = {},
): PromptSuggestionTranscript | null {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (isSystemReminderMessage(message)) continue;
    // The report of a failed `isTaskComplete` check is stored as a reply, but the agent didn't write it.
    if (message.content.metadata?.completionResult) continue;
    // A live agent-controller session stores what the user typed as `user` signals.
    const speaker: Speaker | undefined = isUserAuthoredMessage(message)
      ? 'User'
      : message.role === 'assistant'
        ? 'Assistant'
        : undefined;
    if (!speaker) continue;
    let turn = turns.at(-1);
    if (!turn || turn.speaker !== speaker) {
      turn = { speaker, texts: [], tools: [], files: 0, pendingTool: false, lastMessageId: message.id };
      turns.push(turn);
    }
    turn.lastMessageId = message.id;
    const parts = message.content.parts ?? [];
    if (parts.length) {
      for (const part of parts) readPart(turn, part);
    } else if (typeof message.content.content === 'string' && message.content.content.trim()) {
      turn.texts.push(message.content.content.trim());
    }
  }

  const reply = turns.at(-1);
  if (!reply || reply.speaker !== 'Assistant' || reply.pendingTool || !reply.texts.length) return null;
  // A thread that opens with the assistant's greeting has nothing to continue yet.
  if (startsThread && !turns.some(turn => turn.speaker === 'User')) return null;

  const lines = turns
    .slice(-lastTurns)
    .filter(turn => turn.texts.length || turn.files)
    .map(formatTurn);
  // Drop the oldest lines first, but always keep the reply the suggestion answers.
  while (lines.length > 1 && lines.join('\n').length > TRANSCRIPT_LIMIT) lines.shift();
  return { text: lines.join('\n'), afterMessageId: reply.lastMessageId };
}
