import { ModelNoticeLink } from '@mastra/playground-ui/domains/llm';
import { openModelSetupGuide } from '../model-setup';
import type { ModelSetupGuide } from '../model-setup';

/** "How to set it up?" after a model notice. It opens the setup guide. */
export function ModelSetupLink({ guide }: { guide: ModelSetupGuide }) {
  return <ModelNoticeLink onClick={() => openModelSetupGuide(guide)}>How to set it up?</ModelNoticeLink>;
}
