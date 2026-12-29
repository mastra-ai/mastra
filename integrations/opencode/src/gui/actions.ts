import * as texts from '../texts.js';
import { createAttachGuard, failureDetail } from '../ui/actions.js';
import type { Store, Target } from './store.js';

/** Each reports its outcome in a toast and never rejects. */
export interface Actions {
  clear(target: Target): Promise<void>;
  attach(target: Target): Promise<void>;
  attaching(target: Target): boolean;
}

/** Session ids are unique per server only. */
const keyOf = (target: Target) => `${target.server}\n${target.sessionID}`;

export function createActions({ Dialog, Toast }: WindowServices, store: Store): Actions {
  const guard = createAttachGuard(() => store.changed.Fire());
  const detail = (error: unknown) => failureDetail(error) ?? texts.UNKNOWN_ERROR;

  return {
    async clear(target) {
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
    async attach(target) {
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
    attaching: target => guard.busy(keyOf(target)),
  };
}
