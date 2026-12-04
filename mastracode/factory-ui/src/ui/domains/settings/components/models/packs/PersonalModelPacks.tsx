import { defaultModelPack } from '@internal/factory-contract';
import type { ModelPackSet } from '@internal/factory-contract';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { formatModelName } from '@mastra/playground-ui/utils/model';

import { useDefaultModelQuery, useSetPersonalModelPacks } from '../../../../../../hooks/use-default-model';
import { useScopeModelCatalogQuery } from '../../../../../../hooks/useAvailableModels';
import { ModelPackList } from './ModelPackList';
import { ModelPackListSkeleton } from '@mastra/playground-ui/domains/factory';

export function PersonalModelPacks() {
  const defaultsQuery = useDefaultModelQuery();
  const catalogQuery = useScopeModelCatalogQuery('user');
  const { mutateAsync: savePacks } = useSetPersonalModelPacks();

  // The catalog names the start model and each pack's models: the list waits for it, so it settles once.
  if (defaultsQuery.isPending || catalogQuery.isPending) {
    return <ModelPackListSkeleton label="Loading your model packs" />;
  }
  if (defaultsQuery.error) {
    return (
      <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
        {defaultsQuery.error.message}
      </Txt>
    );
  }

  const packSet: ModelPackSet = {
    modelPacks: defaultsQuery.data.modelPacks,
    defaultModelPackId: defaultsQuery.data.defaultModelPackId,
  };
  const defaultModelId = defaultModelPack(packSet)?.models[0]?.modelId;
  const models = catalogQuery.data?.models;
  const unavailableModelId =
    defaultModelId && models && !models.some(model => model.id === defaultModelId) ? defaultModelId : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ModelPackList
        label="Your model packs"
        packSet={packSet}
        models={models}
        startModelId={catalogQuery.data?.fallbackModelId}
        readOnly={false}
        onSave={savePacks}
      />
      {unavailableModelId && (
        <Txt as="p" variant="caption" className="text-destructive-foreground">
          None of your connected accounts can run {formatModelName(unavailableModelId)}. Choose another model or connect
          its provider.
        </Txt>
      )}
    </div>
  );
}
