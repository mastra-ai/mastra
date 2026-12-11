import type { Context } from '@opencode/plugin/gui';
import { createSignal } from 'solid-js';
import { sessionLocation } from '../host/gui-host.js';
import { rpcError, unavailableReason } from '../host/gui-rpc.js';
import type { SessionTarget, StatusStore } from './status.js';

// The menu's actions that change a session's memory. Each one reports its own outcome in a toast
// and never rejects, because the menu calls them from click handlers the host does not watch.

type Ui = Pick<Context, 'dialogs' | 'toast'>;

/** The menu's actions; see {@link createActions}. */
export interface Actions {
  /**
   * Asks for confirmation, then removes the session's observations and stored messages. Call it
   * from a click handler, outside any owner, so the confirmation lives with the plugin and not
   * with the menu that closes under it.
   */
  clear(target: SessionTarget): Promise<void>;
  /**
   * Starts observing a backlog session in batches. The call resolves once attaching has started;
   * progress arrives through `status.attach`, which the pill shows as `attaching done/total`, and
   * the outcome through `status.lastError` and activity entries. A second call while the first is
   * in flight does nothing.
   */
  attach(target: SessionTarget): Promise<void>;
  /** Whether an `attach` call for the session is still waiting for its answer. Reactive. */
  attaching(target: SessionTarget): boolean;
}

/** The text of a failed call, for a toast's second line: the server part's reason when it gave one. */
export function failureText(error: unknown): string {
  const reason = unavailableReason(error);
  if (reason !== undefined && reason !== '') return reason;
  const { message } = rpcError(error);
  if (message !== undefined && message !== '') return message;
  return error instanceof Error ? error.message : 'Unknown error';
}

/** The key of a session in the in-flight set: session ids are unique per server only. */
function keyOf(target: SessionTarget): string {
  return `${target.server.id}\n${target.sessionID}`;
}

/** Creates the actions. Call it once in setup; the in-flight state lives with the plugin. */
export function createActions(ui: Ui, store: StatusStore): Actions {
  // Sessions whose `attach` call has not answered yet. Once it answers, `status.attach` is set
  // and the menu hides the action.
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set());
  const mark = (key: string, on: boolean) =>
    setPending(current => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  return {
    async clear(target) {
      try {
        const confirmed = await ui.dialogs.confirm({
          title: 'Clear memory for this session?',
          description: 'This deletes its observations and stored messages. It cannot be undone.',
          confirm: 'Clear memory',
          danger: true,
        });
        if (!confirmed) return;
        await store.rpc(target).clear({ sessionID: target.sessionID }, sessionLocation(target.directory));
        ui.toast.show({ title: 'Memory cleared', variant: 'success' });
      } catch (error) {
        ui.toast.show({ title: 'Could not clear memory', description: failureText(error), variant: 'error' });
      }
      await store.refresh(target);
    },
    async attach(target) {
      const key = keyOf(target);
      if (pending().has(key)) return;
      mark(key, true);
      try {
        await store.rpc(target).attach({ sessionID: target.sessionID }, sessionLocation(target.directory));
        ui.toast.show({ title: 'Attaching the session', description: 'Progress shows in the memory pill.' });
      } catch (error) {
        const reason = unavailableReason(error);
        ui.toast.show(
          reason === undefined
            ? { title: 'Could not attach the session', description: failureText(error), variant: 'error' }
            : { title: 'Attach is not available', ...(reason === '' ? {} : { description: reason }) },
        );
      } finally {
        mark(key, false);
      }
      await store.refresh(target);
    },
    attaching: target => pending().has(keyOf(target)),
  };
}
