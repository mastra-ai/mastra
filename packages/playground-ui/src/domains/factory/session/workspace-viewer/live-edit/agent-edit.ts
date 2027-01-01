import { toolFromInvocationPart } from '@/domains/chat/transcript/components/transcript-parts';
import { hasParsedArgs, streamedArgs } from '@/domains/chat/transcript/services/streamed-args';
import type { MessageEntry, TimelineEntry, ToolCall } from '@/domains/chat/transcript/services/transcript';
import { presentTool, toolEdit } from '@/ds/components/ai/tool-call';

/** The text an edit puts in its file: in place of `oldText`, or as the whole file. */
export type EditText = { kind: 'replace'; oldText: string; newText: string } | { kind: 'write'; content: string };

/** A file the agent edits, from the tool call that does it. */
export interface AgentEdit {
  toolCallId: string;
  status: ToolCall['status'];
  /** The path as the agent wrote it: absolute in its sandbox, or relative to its working directory. */
  path: string;
  /** Absent until enough of the call has arrived to place it, and for edits that carry no text. */
  text?: EditText;
  /** The agent is still writing the text. */
  typing: boolean;
}

/** The kinds of tool that change one named file, as `presentTool` labels them. */
const EDIT_KINDS = new Set(['Edit', 'Write']);

function editText(tool: ToolCall, args: unknown, writing: string | undefined): EditText | undefined {
  // Where the new text goes is known only once the old one is whole.
  if (writing === 'old_string') return undefined;
  const edit = toolEdit(tool.toolName, args);
  if (!edit) return undefined;
  if ('content' in edit) return { kind: 'write', content: edit.content };
  return edit.oldText ? { kind: 'replace', oldText: edit.oldText, newText: edit.newText } : undefined;
}

function fileEdit(tool: ToolCall): AgentEdit | undefined {
  const parsed = hasParsedArgs(tool.args);
  const streamed = parsed ? undefined : streamedArgs(tool.argsText);
  const args = streamed ? streamed.strings : tool.args;
  if (!EDIT_KINDS.has(presentTool(tool.toolName, args).label)) return undefined;

  const { path, file_path: filePath } = args as Record<string, unknown>;
  const named = path ?? filePath;
  const writing = streamed?.writing;
  if (typeof named !== 'string' || !named || writing === 'path' || writing === 'file_path') return undefined;
  return {
    toolCallId: tool.toolCallId,
    status: tool.status,
    path: named,
    text: editText(tool, args, writing),
    typing: !parsed,
  };
}

function lastFileEdit(entry: MessageEntry) {
  for (const part of entry.message.content.parts.toReversed()) {
    if (part.type !== 'tool-invocation') continue;
    const edit = fileEdit(toolFromInvocationPart(part, entry.runtimeTools?.[part.toolInvocation.toolCallId]));
    if (edit) return edit;
  }
  return undefined;
}

/**
 * The file the agent edited last in the run on screen, as far as its call has arrived. `lastEntryBeforeRun` is the
 * transcript's own: what an earlier run edited is not what the agent works on now. A client that joined mid-run
 * missed that start, so the message that asked for the run ends the search too.
 */
export function latestAgentEdit(
  entries: readonly TimelineEntry[],
  lastEntryBeforeRun: string | undefined,
): AgentEdit | undefined {
  for (const entry of entries.toReversed()) {
    if (entry.id === lastEntryBeforeRun) return undefined;
    if (entry.kind !== 'message') continue;
    if (entry.message.role === 'user' && !entry.steer) return undefined;
    if (entry.message.role !== 'assistant') continue;
    const edit = lastFileEdit(entry);
    if (edit) return edit;
  }
  return undefined;
}
