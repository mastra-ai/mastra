import type { Context } from '@opencode/plugin/gui';
import { createSignal } from 'solid-js';
import { sessionLocation } from '../host/gui-host.js';
import { createAttachGuard, failureDetail } from '../ui/actions.js';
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
  const detail = (error: unknown) => failureDetail(error) ?? 'Unknown error';

  return {
    async clear(target) {
      try {
        const confirmed = await ui.dialogs.confirm({
          title: 'Clear memory?',
          description: 'This deletes the observations of this session. The conversation stays as it is.',
          confirm: 'Clear',
          danger: true,
        });
        if (!confirmed) return;
        await store.rpc(target).clear({ sessionID: target.sessionID }, sessionLocation(target.directory));
        ui.toast.show({ title: 'Memory cleared', variant: 'success' });
      } catch (error) {
        ui.toast.show({ title: 'Could not clear memory', description: detail(error), variant: 'error' });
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
      if (outcome?.kind === 'started') {
        ui.toast.show({ title: 'Attaching memory', description: 'Progress shows in the memory pill.' });
      }
      if (outcome?.kind === 'unavailable') {
        ui.toast.show({
          title: 'Attaching is not available',
          ...(outcome.reason === '' ? {} : { description: outcome.reason }),
          icon: 'warning',
        });
      }
      if (outcome?.kind === 'failed') {
        ui.toast.show({ title: 'Could not attach memory', description: detail(outcome.error), variant: 'error' });
      }
    },
    attaching(target) {
      version();
      return guard.busy(keyOf(target));
    },
  };
}
