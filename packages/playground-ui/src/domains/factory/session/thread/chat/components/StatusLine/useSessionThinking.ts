import type { ThinkingLevelSetting } from '@mastra/core/llm/reasoning';
import type { ChatThinkingApi } from '../../context/ChatThinkingContext';

import { useChatModelCatalog } from '../../context/useChatModelCatalog';
import { useChatModels } from '../../context/useChatModels';
import { useOptionalChatThinking } from '../../context/useChatThinking';
import {
  ALL_THINKING_LEVEL_OPTIONS,
  DEFAULT_SOURCE_LABELS,
  thinkingLevelOptionsForModel,
  UNSET_THINKING_LEVEL_LABEL,
} from '../../services/thinkingLevels';
import type { AgentThinkingDefault, EffectiveThinkingLevel } from '../../services/thinkingLevels';
import type { ThinkingLevelOption } from '@/ds/components/ThinkingLevel';
import { toast } from '@/ds/components/Toaster';

/** `waiting` while the chat engine is still reading what the level depends on. */
type SessionThinkingState =
  | { unavailableReason: string; waiting: boolean }
  | { effective: EffectiveThinkingLevel | AgentThinkingDefault; source: string; resettable: boolean };

function sessionThinkingState(
  modelId: string | undefined,
  catalogKnown: boolean,
  thinking: ChatThinkingApi,
  switchingModel: boolean,
  packName: string | undefined,
): SessionThinkingState {
  if (!catalogKnown) return { unavailableReason: "This model's thinking levels aren't loaded yet.", waiting: true };
  if (thinking.loadError) return { unavailableReason: "The thinking level couldn't be loaded.", waiting: false };
  if (!thinking.level) return { unavailableReason: "The thinking level isn't loaded yet.", waiting: true };
  if (switchingModel) return { unavailableReason: 'Switching model…', waiting: true };
  if (!modelId) return { unavailableReason: 'Pick a model first.', waiting: false };
  const { origin } = thinking.level;
  if (packName) return { effective: thinking.level, source: `${packName} pack`, resettable: false };
  return {
    effective: thinking.level,
    source: origin === 'session' ? 'this session' : DEFAULT_SOURCE_LABELS[origin],
    resettable: origin === 'session',
  };
}

function showFailure(fallback: string) {
  return (cause: unknown) => toast.error(cause instanceof Error ? cause.message : fallback);
}

function levelSummary(options: ThinkingLevelOption<ThinkingLevelSetting>[], state: SessionThinkingState) {
  if ('unavailableReason' in state) return state.waiting ? 'loading' : 'unavailable';
  const { level } = state.effective;
  if (!level) return UNSET_THINKING_LEVEL_LABEL;
  return options.find(option => option.value === level)?.label ?? level;
}

/** The session's thinking level for `modelId`, shared by the controls on and inside the model picker. */
/** `undefined` when the host has no thinking capability; callers hide their thinking UI. */
export function useSessionThinking(modelId: string | undefined, switchingModel: boolean) {
  const thinking = useOptionalChatThinking();
  const { selectedPack } = useChatModels();
  const catalog = useChatModelCatalog();
  const reasoningOptions = catalog?.models?.find(model => model.id === modelId)?.reasoningOptions;
  const options = modelId ? thinkingLevelOptionsForModel(modelId, reasoningOptions) : ALL_THINKING_LEVEL_OPTIONS;

  if (!thinking) return undefined;
  const catalogKnown = catalog?.models !== undefined || catalog?.modelsError !== undefined;
  const state = sessionThinkingState(modelId, catalogKnown, thinking, switchingModel, selectedPack?.name);

  return {
    options,
    state,
    summary: levelSummary(options, state),
    setLevel: (next: ThinkingLevelSetting) =>
      thinking.setLevel(next).catch(showFailure('Failed to change thinking level')),
    resetLevel: () => thinking.resetLevel().catch(showFailure('Failed to reset thinking level')),
  };
}
