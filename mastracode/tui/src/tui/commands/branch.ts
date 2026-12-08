import { ThreadLockError } from '@mastra/code-sdk/utils/thread-lock';
import { disposeAssistantRenderState } from '../assistant-render-registry.js';
import { threadLabel, threadTitle } from '../branch-markers.js';
import { getMessageText } from '../db-message-parts.js';
import { askModalQuestion } from '../modal-question.js';
import { stripControlChars } from '../sanitize-ansi.js';
import { resetUIAfterClone } from './clone.js';
import type { SlashCommandContext } from './types.js';

function isBranchingUnsupported(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { id?: unknown }).id === 'BRANCHING_UNSUPPORTED';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Switch to another thread and re-render it, mirroring the /threads selector
 * switch flow (same-container cleanup + renderExistingMessages).
 */
async function switchToThread(ctx: SlashCommandContext, threadId: string, banner: string): Promise<void> {
  const { state } = ctx;
  try {
    await state.session.thread.switch({ threadId });
  } catch (error) {
    if (error instanceof ThreadLockError) {
      ctx.showError(`Thread is locked by pid ${error.ownerPid}`);
    } else {
      ctx.showError(`Failed to switch thread: ${describeError(error)}`);
    }
    return;
  }
  state.pendingNewThread = false;

  disposeAssistantRenderState(state);
  state.chatContainer.clear();
  state.allToolComponents = [];
  state.allSystemReminderComponents = [];
  state.messageComponentsById.clear();
  state.allShellComponents = [];
  state.pendingTools.clear();
  state.pendingTaskToolIds?.clear();
  await ctx.renderExistingMessages();

  ctx.showInfo(banner);
}

/**
 * /branch — fork the current thread at its latest message into a shared-history
 * branch and switch to it.
 */
export async function handleBranchCommand(ctx: SlashCommandContext): Promise<void> {
  const { state } = ctx;

  const currentThreadId = state.session.thread.getId();
  if (!currentThreadId) {
    ctx.showInfo('No active thread to branch');
    return;
  }

  const messages = await state.session.thread.listActiveMessages({ limit: 50 });
  // Signal rows (goal-judge/notification bookkeeping) are persisted alongside
  // chat messages but are not valid fork points — skip them.
  const forkMessage = [...messages].reverse().find(message => message.role !== 'signal');
  if (!forkMessage) {
    ctx.showInfo('No messages to branch from yet');
    return;
  }

  const snippet = stripControlChars(getMessageText(forkMessage)).replace(/\s+/g, ' ').trim();
  const forkLabel = snippet.length > 60 ? `${snippet.slice(0, 60)}…` : snippet;
  const answer = await askModalQuestion(state.ui, {
    question: forkLabel ? `Branch from "${forkLabel}"?` : `Branch from this ${forkMessage.role} message?`,
    options: [
      { label: 'Yes', description: 'Create a shared-history branch' },
      { label: 'No', description: 'Cancel' },
    ],
  });
  if (answer !== 'Yes') return;

  const nameAnswer = await askModalQuestion(state.ui, { question: 'Give the branch a name? (Esc to skip)' });
  const customTitle = nameAnswer?.trim() || null;

  try {
    const result = await state.session.thread.branch({
      branchPointMessageId: forkMessage.id,
      ...(customTitle ? { title: customTitle } : {}),
    });
    state.pendingNewThread = false;
    const label = threadLabel(result.thread);
    await resetUIAfterClone(ctx, label, `Branched thread: ${label}`);
  } catch (error) {
    if (isBranchingUnsupported(error)) {
      ctx.showInfo('Thread branching is not supported by this memory configuration');
    } else {
      ctx.showError(`Failed to branch thread: ${describeError(error)}`);
    }
  }
}

/**
 * /parent — navigate from a branch thread back to the thread it forked from.
 */
export async function handleParentCommand(ctx: SlashCommandContext): Promise<void> {
  const { state } = ctx;

  if (!state.session.thread.getId()) {
    ctx.showInfo('No active thread');
    return;
  }

  let parent;
  try {
    parent = await state.session.thread.getParent();
  } catch (error) {
    ctx.showError(`Failed to load parent thread: ${describeError(error)}`);
    return;
  }

  if (!parent) {
    ctx.showInfo('Current thread is not a branch');
    return;
  }

  await switchToThread(ctx, parent.id, `Switched to parent: ${threadLabel(parent)}`);
}

/**
 * /branches — list branches forked from the current thread and jump to one.
 */
export async function handleBranchesCommand(ctx: SlashCommandContext): Promise<void> {
  const { state } = ctx;

  const currentThreadId = state.session.thread.getId();
  if (!currentThreadId) {
    ctx.showInfo('No active thread');
    return;
  }

  let branches;
  try {
    ({ branches } = await state.session.thread.listBranches({ perPage: false }));
  } catch (error) {
    ctx.showError(`Failed to list branches: ${describeError(error)}`);
    return;
  }

  if (branches.length === 0) {
    ctx.showInfo('No branches forked from this thread');
    return;
  }

  const cancelLabel = 'Cancel';
  const labelFor = (entry: (typeof branches)[number]) => {
    const title = threadTitle(entry.thread);
    return title ? `${title} · ${entry.thread.id.slice(0, 8)}` : entry.thread.id;
  };
  const answer = await askModalQuestion(state.ui, {
    question: `Branches of this thread (${branches.length}):`,
    options: [
      ...branches.map(entry => ({
        label: labelFor(entry),
        description: `Forked at ${new Date(entry.branch.branchCreatedAt).toLocaleString()}`,
      })),
      { label: cancelLabel, description: 'Stay on this thread' },
    ],
  });
  if (!answer || answer === cancelLabel) return;

  const selected = branches.find(entry => labelFor(entry) === answer);
  if (!selected) return;

  await switchToThread(ctx, selected.thread.id, `Switched to branch: ${threadLabel(selected.thread)}`);
}
