import { rpcError, unavailableReason } from '../host/rpc-client.js';
import type { Settings, SettingsView } from '../rpc.js';
import { parseThreshold, THRESHOLD_INPUT_HINT, thresholdRow } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { ATTACH_RUNNING, attachCheck, MEMORY_USAGE } from './command.js';
import type { MemoryCommand } from './command.js';
import type { StatusSource } from './status-source.js';

// What the `/memory` commands do, apart from drawing. No Solid or OpenTUI import, so Vitest runs
// them against an in-memory host and RPC client.

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

/** The host UI the commands use. */
export interface ActionHost {
  /** The session on screen, or undefined on Home. */
  session(): string | undefined;
  toast(message: string, variant: ToastVariant): void;
  confirm(options: { title: string; message: string; label?: { confirm?: string } }): Promise<boolean | undefined>;
  prompt(options: { title: string; description?: string; placeholder?: string; value?: string }): Promise<
    string | undefined
  >;
  openSettings(focus?: ThresholdKey): void;
  openObservations(sessionID: string): void;
}

/** The RPC calls the commands make, each already sent to the right location. */
export interface ActionRpc {
  attach(sessionID: string): Promise<unknown>;
  clear(sessionID: string): Promise<unknown>;
  saveSettings(patch: Partial<Settings>, sessionID: string | undefined): Promise<SettingsView>;
}

export interface Actions {
  /** Runs a `/memory` subcommand. Never rejects: every failure ends in a toast. */
  run(command: MemoryCommand): Promise<void>;
  /** Saves thresholds and fetches the session's status again, so the footer shows the new capacity. */
  saveSettings(patch: Partial<Settings>, sessionID: string | undefined): Promise<SettingsView>;
  /** An error toast saying what failed, with the server's message when there is one. */
  failure(what: string, error: unknown): void;
  /** Asks for a typed threshold, saves it, and reopens the settings dialog on that row. */
  promptThreshold(key: ThresholdKey, current: number): Promise<void>;
}

/**
 * Two sentences: `what. detail.`, or `what.` without a detail. The server words its refusal
 * reasons as `Memory is off. <message>`, so the detail gets no prefix of its own.
 */
function sentences(what: string, detail: string | undefined): string {
  const tail = detail?.trim();
  return tail ? `${what}. ${tail.replace(/\.?$/, '.')}` : `${what}.`;
}

/**
 * The text of a failure toast. The detail is the reason of a typed `unavailable` error when there
 * is one, else the error's message.
 */
export function failureText(what: string, error: unknown): string {
  return sentences(what, unavailableReason(error) || rpcError(error).message);
}

/** Creates the command actions over a host UI, the RPC client and the status source. */
export function createActions(
  host: ActionHost,
  rpc: ActionRpc,
  source: Pick<StatusSource, 'current' | 'refresh'>,
): Actions {
  // Sessions with an `attach` call in flight, so a second `/memory attach` does not send another.
  const attaching = new Set<string>();

  /** The session a command acts on; tells the user when there is none. */
  const sessionOrWarn = () => {
    const sessionID = host.session();
    if (sessionID === undefined) host.toast('Open a session first.', 'warning');
    return sessionID;
  };

  /** See {@link Actions.failure}. */
  const failure: Actions['failure'] = (what, error) => host.toast(failureText(what, error), 'error');

  /** See {@link Actions.saveSettings}. */
  const saveSettings: Actions['saveSettings'] = async (patch, sessionID) => {
    const saved = await rpc.saveSettings(patch, sessionID);
    // No `status.changed` follows a settings change when memory is idle. Not awaited, so the
    // dialog's next key press does not wait for a whole `status.get`.
    if (sessionID !== undefined) void source.refresh(sessionID);
    return saved;
  };

  /** See {@link Actions.promptThreshold}. */
  const promptThreshold: Actions['promptThreshold'] = async (key, current) => {
    const value = await host.prompt({
      title: thresholdRow(key).title,
      description: THRESHOLD_INPUT_HINT,
      placeholder: '60k',
      value: String(current),
    });
    if (value !== undefined && value.trim() !== '') {
      const parsed = parseThreshold(key, value);
      if ('error' in parsed) host.toast(parsed.error, 'warning');
      else {
        try {
          await saveSettings({ [key]: parsed.value }, host.session());
        } catch (error) {
          failure('Could not save the setting', error);
        }
      }
    }
    host.openSettings(key);
  };

  /**
   * `/memory attach`. The server answers once attaching has started; progress, the outcome and
   * any error arrive through `status.attach`, `status.lastError` and activity entries.
   */
  const attach = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    if (attaching.has(sessionID)) {
      host.toast(ATTACH_RUNNING, 'info');
      return;
    }
    const check = attachCheck(source.current(sessionID));
    if (!check.start) {
      host.toast(check.notice, 'info');
      return;
    }
    attaching.add(sessionID);
    let failed: { error: unknown } | undefined;
    try {
      try {
        await rpc.attach(sessionID);
        host.toast('Attaching memory. Progress shows under the prompt.', 'info');
      } catch (error) {
        failed = { error };
      }
      await source.refresh(sessionID);
    } finally {
      // Released only after the refresh brought `status.attach`, which guards from then on.
      attaching.delete(sessionID);
    }
    if (failed === undefined) return;
    const reason = unavailableReason(failed.error);
    if (reason !== undefined) {
      host.toast(sentences('Attaching is not available', reason), 'warning');
      return;
    }
    // A call that timed out while the server keeps attaching is not a failure: progress shows.
    if (source.current(sessionID)?.status?.attach !== undefined) return;
    failure('Could not attach memory', failed.error);
  };

  /** `/memory clear`, after confirmation. */
  const clear = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    const confirmed = await host.confirm({
      title: 'Clear memory?',
      message: 'This deletes the observations of this session. The conversation stays as it is.',
      label: { confirm: 'Clear' },
    });
    if (!confirmed) return;
    try {
      await rpc.clear(sessionID);
      host.toast('Memory cleared.', 'success');
    } catch (error) {
      failure('Could not clear memory', error);
    }
    await source.refresh(sessionID);
  };

  /** Dispatches one parsed command. */
  const dispatch = async (command: MemoryCommand) => {
    if (command.kind === 'settings') return host.openSettings();
    if (command.kind === 'view') {
      const sessionID = sessionOrWarn();
      if (sessionID !== undefined) host.openObservations(sessionID);
      return;
    }
    if (command.kind === 'attach') return attach();
    if (command.kind === 'clear') return clear();
    host.toast(`Unknown argument "${command.input}". ${MEMORY_USAGE}`, 'warning');
  };

  return {
    /** See {@link Actions.run}. */
    async run(command) {
      try {
        await dispatch(command);
      } catch (error) {
        console.error('[mastra-om] /memory failed', error);
        failure('The memory command failed', error);
      }
    },
    saveSettings,
    failure,
    promptThreshold,
  };
}
