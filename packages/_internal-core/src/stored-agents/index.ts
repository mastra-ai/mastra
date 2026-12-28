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

interface SavedModelFields {
  /** An array is a conditional model, which has no single model to line up with the list. */
  model?: SavedModel | unknown[];
  modelList?: SavedModelListEntry[];
}

const modelListEntryRef = (entry: SavedModelListEntry) => `${entry.provider}/${entry.modelId}`;

/**
 * A record-only agent runs its saved list, so its saved model and the list's first entry must name the same model.
 * Studio sends both on every save; whichever one this update changed wins. A reorder moves the model, and a model
 * edit moves that model to the front of the list and turns its entry on, since entries that are off never run.
 */
function alignModelList(update: SavedModelFields, saved: SavedModelFields): SavedModelFields {
  if (update.model === undefined && update.modelList === undefined) return update;
  const model = update.model ?? saved.model;
  const list = update.modelList ?? saved.modelList;
  const head = list?.[0];
  if (!model || Array.isArray(model) || !list || !head) return update;
  const modelRef = `${model.provider}/${model.name}`;

  const savedHead = saved.modelList?.[0];
  const savedModel = Array.isArray(saved.model) ? undefined : saved.model;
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
  const lead: SavedModelListEntry = entry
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

interface SaveOptions {
  /** Whether the project defines this agent. Its record only overrides the code, so `model` and the list stay apart. */
  codeDefined: boolean;
}

/** Saves a new stored agent. Takes the store alone, so it works with or without an editor. */
export async function createStoredAgent<Agent extends SavedModelFields>({
  store,
  agent,
  codeDefined,
}: SaveOptions & {
  store: { create(input: { agent: Agent }): Promise<unknown> };
  agent: Agent;
}): Promise<void> {
  await store.create({ agent: codeDefined ? agent : { ...agent, ...alignModelList(agent, {}) } });
}

interface SavedVersion {
  id: string;
  agentId: string;
  versionNumber: number;
  changedFields?: string[];
  changeMessage?: string;
  createdAt?: Date;
}

/**
 * Saves changes to a stored agent's config as a new draft version on top of its latest one. A `null` clears a field and
 * an `undefined` leaves it alone. Takes the store alone, so it works with or without an editor.
 *
 * @returns The new version's ID, or `undefined` when nothing changed.
 */
export async function updateStoredAgentConfig({
  store,
  agentId,
  changes,
  codeDefined,
  getChangedFields,
  changeMessage,
}: SaveOptions & {
  store: {
    getLatestVersion(agentId: string): Promise<SavedVersion | null>;
    createVersion(version: SavedVersion): Promise<unknown>;
  };
  agentId: string;
  changes: SavedModelFields;
  getChangedFields: (saved: Record<string, unknown>, changes: Record<string, unknown>) => string[];
  changeMessage?: string;
}): Promise<string | undefined> {
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    // Read again on every attempt, so a save that lost the race for a version number builds on the one that won it.
    const latest = await store.getLatestVersion(agentId);
    const saved = latest ? versionConfig(latest) : {};
    const provided = definedFields(codeDefined ? changes : { ...changes, ...alignModelList(changes, saved) });
    const changedFields = getChangedFields(saved, provided);
    if (Object.keys(provided).length === 0 || changedFields.length === 0) return undefined;

    const id = crypto.randomUUID();
    try {
      await store.createVersion({
        ...saved,
        ...Object.fromEntries(Object.entries(provided).map(([field, value]) => [field, value ?? undefined])),
        id,
        agentId,
        versionNumber: (latest?.versionNumber ?? 0) + 1,
        changedFields,
        changeMessage: changeMessage || 'Auto-saved after edit',
      });
      return id;
    } catch (error) {
      if (attempt === maxAttempts || !isVersionNumberConflict(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 10 * attempt));
    }
  }
}

/**
 * The saved list in the order the agent runs it. Agents saved before saves kept the two in step can name a model that
 * isn't the list's first: that model ran alone, so it leads.
 */
export function getStoredAgentRunList(
  model: SavedModel,
  modelList: SavedModelListEntry[] | undefined,
): SavedModelListEntry[] | undefined {
  const head = modelList?.[0];
  if (!head) return modelList;
  const saved = { model: { provider: head.provider, name: head.modelId }, modelList };
  return alignModelList({ model }, saved).modelList ?? modelList;
}

function versionConfig(version: SavedVersion): SavedModelFields & Record<string, unknown> {
  const { id, agentId, versionNumber, changedFields, changeMessage, createdAt, ...config } = version;
  return config;
}

function definedFields(fields: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function isVersionNumberConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    (message.includes('unique') && message.includes('constraint')) ||
    message.includes('duplicate key') ||
    message.includes('unique_violation') ||
    message.includes('sqlite_constraint_unique') ||
    (message.includes('version number') && message.includes('already exists')) ||
    message.includes('versionnumber')
  );
}
