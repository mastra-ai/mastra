import type { Context } from '@opencode/plugin/gui';
import { sessionLocation } from '../host/gui-host.js';
import { attachUnavailable, rpcError } from '../host/gui-rpc.js';
import type { SessionTarget, StatusStore } from './status.js';

// The menu's actions that change a session's memory. Each one reports its own outcome in a toast
// and never rejects, because the menu calls them from click handlers the host does not watch.

type Ui = Pick<Context, 'dialogs' | 'toast'>;

/** The text of a failed call, for a toast's second line. */
function failure(error: unknown): string {
  const { message } = rpcError(error);
  if (message !== undefined && message !== '') return message;
  return error instanceof Error ? error.message : 'Unknown error';
}

/**
 * Asks for confirmation, then removes the session's observations and stored messages. Call it
 * from a click handler, outside any owner, so the confirmation lives with the plugin and not
 * with the menu that closes under it.
 */
export async function clearMemory(ui: Ui, store: StatusStore, target: SessionTarget): Promise<void> {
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
    ui.toast.show({ title: 'Could not clear memory', description: failure(error), variant: 'error' });
  }
  await store.refresh(target);
}

/**
 * Starts observing a backlog session in batches. Progress arrives through `status.changed`, which
 * the pill shows as `attaching done/total`.
 */
export async function attachSession(ui: Ui, store: StatusStore, target: SessionTarget): Promise<void> {
  try {
    await store.rpc(target).attach({ sessionID: target.sessionID }, sessionLocation(target.directory));
    ui.toast.show({ title: 'Session attached', variant: 'success' });
  } catch (error) {
    const reason = attachUnavailable(error);
    ui.toast.show(
      reason === undefined
        ? { title: 'Could not attach the session', description: failure(error), variant: 'error' }
        : { title: 'Attach is not available', ...(reason === '' ? {} : { description: reason }) },
    );
  }
  await store.refresh(target);
}
