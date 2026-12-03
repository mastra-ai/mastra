import {
  ComposerModelNotices,
  ComposerModelPicker,
  pickedModelNotice,
} from '@mastra/playground-ui/domains/agents/chat';
import { useComposerModel } from '../use-composer-model';

/** The composer's model picker and the notices under it, on Studio's model data, as the chat renders them. */
export function ComposerModel() {
  const model = useComposerModel();
  if (!model) return null;
  return (
    <>
      <ComposerModelPicker model={model} />
      {model.loading ? null : <ComposerModelNotices warning={model.warning} notice={pickedModelNotice(model)} />}
    </>
  );
}
