import type { Context } from '@opencode/plugin/gui';
import { createSignal } from 'solid-js';
import * as texts from '../texts.js';
import { createAttachGuard, failureDetail } from '../ui/actions.js';
import { sessionLocation } from './status.js';
import type { SessionTarget, StatusStore } from './status.js';

// Each action reports its outcome in a toast and never rejects: the menu calls them from click
// handlers the host does not watch.

type Ui = Pick<Context, 'dialogs' | 'toast'>;

export interface Actions {
  /** Call it from a click handler, so the confirmation outlives the menu that closes under it. */
  clear(target: SessionTarget): Promise<void>;
  attach(target: SessionTarget): Promise<void>;
  /** Reactive. */
  attaching(target: SessionTarget): boolean;
}

/** Session ids are unique per server only. */
function keyOf(target: SessionTarget): string {
  return `${target.server.id}\n${target.sessionID}`;
}

export function createActions(ui: Ui, store: StatusStore): Actions {
  const [version, setVersion] = createSignal(0);
  const guard = createAttachGuard(() => setVersion(value => value + 1));
  const detail = (error: unknown) => failureDetail(error) ?? texts.UNKNOWN_ERROR;

  return {
    async clear(target) {
      try {
        const confirmed = await ui.dialogs.confirm({
          title: texts.CLEAR_TITLE,
          description: texts.CLEAR_MESSAGE,
          confirm: texts.CLEAR_CONFIRM,
          danger: true,
        });
        if (!confirmed) return;
        await store.rpc(target).clear({ sessionID: target.sessionID }, sessionLocation(target.directory));
        ui.toast.show({ title: texts.DESKTOP_CLEARED, variant: 'success' });
      } catch (error) {
        ui.toast.show({ title: texts.CLEAR_FAILED, description: detail(error), variant: 'error' });
      }
      await store.refresh(target);
    },
    async attach(target) {
      const outcome = await guard.run(
        keyOf(target),
        () => store.rpc(target).attach({ sessionID: target.sessionID }, sessionLocation(target.directory)),
        () => store.refresh(target),
        () => store.current(target)?.status?.attach !== undefined,
      );
      if (outcome?.kind === 'started' || outcome?.kind === 'running') {
        ui.toast.show(texts.DESKTOP_ATTACH_STARTED);
      }
      if (outcome?.kind === 'unavailable') {
        ui.toast.show({
          title: texts.ATTACH_UNAVAILABLE,
          ...(outcome.reason === '' ? {} : { description: outcome.reason }),
          icon: 'warning',
        });
      }
      if (outcome?.kind === 'failed') {
        ui.toast.show({ title: texts.ATTACH_FAILED, description: detail(outcome.error), variant: 'error' });
      }
    },
    attaching(target) {
      version();
      return guard.busy(keyOf(target));
    },
  };
}
