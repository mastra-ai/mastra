export interface UnchosenModelSession {
  state: { set(updates: { factoryUnchosenModelId: string | undefined }): Promise<unknown> };
  subscribe(listener: (event: { type: string }) => void): () => void;
}

/**
 * Record that the session sits on a built-in model nobody chose, until a model
 * is picked. Picking that same model counts, so its credential error then
 * names it.
 */
export async function markModelUnchosen(session: UnchosenModelSession, modelId: string): Promise<void> {
  await session.state.set({ factoryUnchosenModelId: modelId });
  const unsubscribe = session.subscribe(event => {
    if (event.type !== 'model_changed') return;
    unsubscribe();
    void session.state.set({ factoryUnchosenModelId: undefined }).catch(error => {
      console.warn('[Factory] Unable to clear the unchosen model.', error);
    });
  });
}
