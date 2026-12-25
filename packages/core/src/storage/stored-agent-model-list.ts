import type { StorageModelConfig, StorageModelListEntry, StorageUpdateAgentInput } from './types';

type SavedModelFields = Pick<StorageUpdateAgentInput, 'model' | 'modelList'>;

const modelListEntryRef = (entry: StorageModelListEntry) => `${entry.provider}/${entry.modelId}`;

function staticModel(model: SavedModelFields['model']): StorageModelConfig | undefined {
  return model && !Array.isArray(model) ? model : undefined;
}

/**
 * A record-only agent runs its saved list, so its saved model and the list's first entry must name the same model.
 * Studio sends both on every save; whichever one this update changed wins. A reorder moves the model, and a model
 * edit moves that model to the front of the list and turns its entry on, since entries that are off never run.
 */
export function alignStoredAgentModelList(update: SavedModelFields, saved: SavedModelFields): SavedModelFields {
  if (update.model === undefined && update.modelList === undefined) return update;
  const model = staticModel(update.model ?? saved.model);
  const list = update.modelList === undefined ? saved.modelList : update.modelList;
  const head = list?.[0];
  if (!model || !list || !head) return update;
  const modelRef = `${model.provider}/${model.name}`;

  const savedHead = saved.modelList?.[0];
  const savedModel = staticModel(saved.model);
  const listHeadChanged =
    update.modelList !== undefined && (!savedHead || modelListEntryRef(head) !== modelListEntryRef(savedHead));
  const modelChanged =
    update.model !== undefined && (!savedModel || modelRef !== `${savedModel.provider}/${savedModel.name}`);
  if (listHeadChanged || !modelChanged) {
    if (modelRef === modelListEntryRef(head)) return update;
    return { ...update, model: { ...model, provider: head.provider, name: head.modelId } };
  }

  if (modelRef === modelListEntryRef(head) && head.enabled) return update;
  const entry = list.find(candidate => modelListEntryRef(candidate) === modelRef);
  const lead: StorageModelListEntry = entry
    ? { ...entry, enabled: true }
    : {
        id: crypto.randomUUID(),
        provider: model.provider,
        modelId: model.name,
        enabled: true,
        maxRetries: head.maxRetries,
      };
  return { ...update, modelList: [lead, ...list.filter(candidate => candidate !== entry)] };
}
