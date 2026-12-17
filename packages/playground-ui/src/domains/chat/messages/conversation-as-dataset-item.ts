import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { DatasetSaveDraft } from './dataset-save-dialog';

/**
 * A conversation as the save dialog's JSON: when it ends on an assistant reply, the messages before it are the
 * input and the reply is the ground truth; otherwise every message is the input.
 */
export function conversationAsDatasetItem(messages: MastraDBMessage[]): DatasetSaveDraft {
  const reply = messages.at(-1);
  if (reply?.role !== 'assistant') return { input: JSON.stringify(messages, null, 2), groundTruth: '' };
  return { input: JSON.stringify(messages.slice(0, -1), null, 2), groundTruth: JSON.stringify(reply, null, 2) };
}
