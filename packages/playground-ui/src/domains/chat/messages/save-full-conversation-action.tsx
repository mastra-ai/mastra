import { useDatasetSaveContext } from '../context/dataset-save-context-value';
import { SaveFullConversation } from './save-full-conversation';

/**
 * "Save full conversation to dataset" at the bottom of the thread. Shown under a `DatasetSaveProvider` that
 * can load the conversation.
 */
export function SaveFullConversationAction() {
  const save = useDatasetSaveContext();
  if (!save?.onLoadConversation) return null;
  return <SaveFullConversation onLoadConversation={save.onLoadConversation} />;
}
