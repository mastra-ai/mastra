import type { UpdateModelParams } from '@mastra/client-js';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { cleanProviderId } from '@mastra/playground-ui/domains/llm';
import { IconLock } from '@mastra/playground-ui/icons/central/IconLock';
import { raisedSurfaceStyle } from '@mastra/playground-ui/primitives/raised-surface';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useState } from 'react';
import { useBuilderModelPolicy } from '@/domains/agent-builder';
import { useAgentBuilderAllowedModels } from '@/domains/agent-builder/hooks/use-agent-builder-allowed-models';
import { ModelField, useModelPickerProviders } from '@/domains/llm';
import type { ModelFieldValue } from '@/domains/llm';

export interface AgentMetadataModelSwitcherProps {
  defaultProvider: string;
  defaultModel: string;
  updateModel: (newModel: UpdateModelParams) => Promise<{ message: string }>;
  resetModel?: () => Promise<{ message: string }>;
}

/** The agent's model, saved as soon as another one is picked. */
export const AgentMetadataModelSwitcher = ({
  defaultProvider,
  defaultModel,
  updateModel,
  resetModel,
}: AgentMetadataModelSwitcherProps) => {
  // A pick shows straight away, before the agent is fetched again with it. It's tied to the model it replaced: once
  // the agent comes back with another model (the pick saved, or changed elsewhere), that model shows.
  const saved = `${defaultProvider}/${defaultModel}`;
  const [pending, setPending] = useState<{ value: ModelFieldValue; replaced: string }>();
  const picked = pending?.replaced === saved ? pending.value : undefined;
  const setPicked = (value?: ModelFieldValue) => setPending(value && { value, replaced: saved });
  const policy = useBuilderModelPolicy();
  const { models: allowedModels } = useAgentBuilderAllowedModels();
  const { resolveProviderId } = useModelPickerProviders();
  const shown = picked ?? { provider: cleanProviderId(defaultProvider), model: defaultModel };

  const handleChange = async (next: ModelFieldValue) => {
    setPicked(next);
    try {
      await updateModel({ provider: resolveProviderId(next.provider), modelId: next.model });
    } catch (error) {
      setPicked(undefined);
      console.error('Failed to update model:', error);
    }
  };

  const handleReset = async () => {
    if (!resetModel) return;
    setPicked(undefined);
    try {
      // The agent comes back with its original model, which updates the props.
      await resetModel();
    } catch (error) {
      console.error('Failed to reset model:', error);
    }
  };

  // Admin locked the picker — surface a non-interactive chip instead.
  if (policy.active && policy.pickerVisible === false) {
    return <LockedModel label={lockedLabel(policy.default, shown)} />;
  }

  const stale =
    Boolean(shown.provider && shown.model) &&
    policy.active &&
    policy.allowed !== undefined &&
    !allowedModels.some(m => cleanProviderId(m.provider) === shown.provider && m.model === shown.model);

  return (
    <div className="flex flex-col gap-2">
      <ModelField
        value={shown}
        onValueChange={handleChange}
        reset={resetModel ? { label: 'Reset to the original model', onClick: handleReset } : undefined}
      />
      {stale && (
        <div data-testid="agent-metadata-model-stale-warning">
          <Notice variant="warning" title="Model not allowed">
            <Notice.Message>
              <code className="rounded bg-fill-hover px-1 py-0.5">
                {shown.provider}/{shown.model}
              </code>{' '}
              is no longer allowed by the admin policy. Pick a different model to save changes.
            </Notice.Message>
          </Notice>
        </div>
      )}
    </div>
  );
};

/** The admin's default model when the policy sets one, else the agent's. */
function lockedLabel(policyDefault: { provider?: string; modelId?: string } | undefined, shown: ModelFieldValue) {
  if (policyDefault?.provider && policyDefault.modelId) return `${policyDefault.provider}/${policyDefault.modelId}`;
  if (shown.provider && shown.model) return `${shown.provider}/${shown.model}`;
  return 'Locked by admin';
}

function LockedModel({ label }: { label: string }) {
  return (
    <div
      className={cn(raisedSurfaceStyle, 'flex items-center gap-2 rounded-md px-3 py-2')}
      data-testid="agent-metadata-model-locked"
    >
      <IconLock className="size-icon-md shrink-0 text-muted-foreground" />
      <Txt as="span" variant="caption" tone="ink" className="truncate">
        {label}
      </Txt>
      <Txt as="span" variant="meta" tone="muted" className="ml-auto shrink-0">
        Set by admin
      </Txt>
    </div>
  );
}
