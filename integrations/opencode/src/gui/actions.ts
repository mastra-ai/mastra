import * as texts from '../texts.js';
import { createAttachGuard, failureDetail } from '../ui/actions.js';
import { addObservations } from './observations.js';
import type { Store, Target } from './store.js';

/** Session ids are unique per server only. */
const keyOf = (target: Target) => `${target.server}\n${target.sessionID}`;

export type Actions = ReturnType<typeof createActions>;

/** What the menu's buttons do. Each reports its outcome in a toast and never rejects. */
export function createActions(ctx: WindowContext, store: Store) {
  const { Dialog, Toast } = ctx.services;
  const guard = createAttachGuard(() => store.changed.Fire());
  const detail = (error: unknown) => failureDetail(error) ?? texts.UNKNOWN_ERROR;

  return {
    view: addObservations(ctx, store),
    async clear(target: Target) {
      try {
        const confirmed = await Dialog.ConfirmAsync({
          title: texts.CLEAR_TITLE,
          body: texts.CLEAR_MESSAGE,
          confirmLabel: texts.CLEAR_CONFIRM,
          destructive: true,
        });
        if (!confirmed) return;
        await store.call('clear', { sessionID: target.sessionID }, target);
        Toast.Success(texts.DESKTOP_CLEARED);
      } catch (error) {
        Toast.Error(texts.CLEAR_FAILED, detail(error));
      }
      await store.refresh(target);
    },
    async attach(target: Target) {
      const outcome = await guard.run(
        keyOf(target),
        () => store.call('attach', { sessionID: target.sessionID }, target),
        () => store.refresh(target),
        () => store.view(target)?.status?.attach !== undefined,
      );
      if (outcome?.kind === 'started' || outcome?.kind === 'running') {
        Toast.Info(texts.DESKTOP_ATTACH_STARTED.title, texts.DESKTOP_ATTACH_STARTED.description);
      }
      if (outcome?.kind === 'unavailable') Toast.Info(texts.ATTACH_UNAVAILABLE, outcome.reason || undefined);
      if (outcome?.kind === 'failed') Toast.Error(texts.ATTACH_FAILED, detail(outcome.error));
    },
    attaching: (target: Target) => guard.busy(keyOf(target)),
  };
}
