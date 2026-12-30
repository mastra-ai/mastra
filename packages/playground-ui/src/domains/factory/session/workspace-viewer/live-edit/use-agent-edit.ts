import { useContext } from 'react';

import { ChatTranscriptContext } from '../../thread/chat/context/ChatTranscriptContext';
import { latestAgentEdit } from './agent-edit';
import type { AgentEdit } from './agent-edit';
import { treePathOf } from './tree-path';
import { agentWorkingDirectory } from '@/domains/chat/transcript/components/signals';

export interface WorkspaceAgentEdit {
  /** The agent is at work. */
  busy: boolean;
  /** The file it edited last in the run on screen, by its tree path. */
  path?: string;
  edit?: AgentEdit;
}

const IDLE: WorkspaceAgentEdit = { busy: false };

/** What the thread's agent edits in the workspace. Renders again with every piece of the transcript that streams in. */
export function useAgentEdit(rootPath: string | undefined): WorkspaceAgentEdit {
  const chat = useContext(ChatTranscriptContext);
  if (!chat) return IDLE;
  const { busy, transcript } = chat;
  const edit = latestAgentEdit(transcript.entries, transcript.lastEntryBeforeRun);
  const path = edit && treePathOf(edit.path, { rootPath, workingDirectory: agentWorkingDirectory(transcript.entries) });
  return path === undefined ? { busy } : { busy, path, edit };
}

/** Whether the thread's agent is at work. */
export function useAgentBusy(): boolean {
  return useContext(ChatTranscriptContext)?.busy ?? false;
}

/** Whether the thread's agent, at work, has edited a file in this run: until then there is nothing to follow. */
export function useAgentEditing(): boolean {
  const chat = useContext(ChatTranscriptContext);
  if (!chat?.busy) return false;
  return latestAgentEdit(chat.transcript.entries, chat.transcript.lastEntryBeforeRun) !== undefined;
}
