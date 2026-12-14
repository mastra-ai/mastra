import { UNSET_THINKING_LEVEL_LABEL } from '../../services/thinkingLevels';
import { useSessionThinking } from './useSessionThinking';

import { ThinkingLevelRamp } from '@/ds/components/ThinkingLevel';

interface SessionThinkingSettingsProps {
  modelId: string | undefined;
  switchingModel: boolean;
}

/** The thinking level inside the model picker, under the model list. Same size while loading or unavailable. */
export function SessionThinkingSettings({ modelId, switchingModel }: SessionThinkingSettingsProps) {
  const thinking = useSessionThinking(modelId, switchingModel);
  if (!thinking) return null;
  const { options, state, summary, setLevel, resetLevel } = thinking;

  if ('unavailableReason' in state) {
    return (
      <div
        role="group"
        aria-label={state.waiting ? 'Thinking: loading' : `Thinking: unavailable. ${state.unavailableReason}`}
      >
        <ThinkingLevelRamp
          options={options}
          value={undefined}
          label="Thinking"
          loading={state.waiting}
          unavailableReason={state.waiting ? undefined : state.unavailableReason}
          onChange={setLevel}
        />
      </div>
    );
  }

  return (
    <div role="group" aria-label={`Thinking: ${summary} (${state.source})`}>
      <ThinkingLevelRamp
        options={options}
        value={state.effective.level}
        label="Thinking"
        unsetLabel={`${UNSET_THINKING_LEVEL_LABEL} (${state.source})`}
        onChange={setLevel}
        reset={state.resettable ? { label: 'Use default', onClick: resetLevel } : undefined}
      />
    </div>
  );
}
