interface SavedModel {
  provider: string;
  name: string;
}

interface SavedModelListEntry {
  id: string;
  provider: string;
  modelId: string;
  enabled: boolean;
  maxRetries: number;
}

/** `Variant` is one rule of a conditional model, which has no single model to line up with the list. */
interface SavedModelFields<Model extends SavedModel, Variant> {
  model?: Model | Variant[];
  modelList?: SavedModelListEntry[];
}

const modelRef = (model: SavedModel) => `${model.provider}/${model.name}`;
const entryRef = (entry: SavedModelListEntry) => `${entry.provider}/${entry.modelId}`;
const firstEnabled = (list: SavedModelListEntry[] | undefined) => list?.find(entry => entry.enabled);

/**
 * Keeps a stored agent's `model` and the first enabled entry of its `modelList` on the same model. Clients can send
 * both on every save, so the one that differs from the saved draft wins, and `model` does when both differ.
 *
 * Only for agents that live in storage: the record of a code-defined agent overrides its code, one field at a time.
 */
export function alignStoredAgentModelList<Model extends SavedModel, Variant>(
  update: SavedModelFields<Model, Variant>,
  saved: SavedModelFields<Model, Variant>,
): SavedModelFields<Model, Variant> {
  const model = update.model ?? saved.model;
  const list = update.modelList === undefined ? saved.modelList : update.modelList;
  if (!model || Array.isArray(model) || !list?.length) return update;

  const savedModelRef = saved.model && !Array.isArray(saved.model) ? modelRef(saved.model) : undefined;
  if (update.model && modelRef(model) !== savedModelRef) {
    const selected = list.find(entry => entryRef(entry) === modelRef(model)) ?? {
      id: crypto.randomUUID(),
      provider: model.provider,
      modelId: model.name,
      maxRetries: list[0]!.maxRetries,
    };
    return { ...update, modelList: [{ ...selected, enabled: true }, ...list.filter(entry => entry !== selected)] };
  }

  const first = firstEnabled(update.modelList);
  const savedFirst = firstEnabled(saved.modelList);
  if (!first || (savedFirst && entryRef(first) === entryRef(savedFirst))) return update;
  return { ...update, model: { ...model, provider: first.provider, name: first.modelId } };
}
