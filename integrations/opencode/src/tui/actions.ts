import type { Settings, SettingsView } from '../rpc.js';
import { createAttachGuard, failureDetail, sentences } from '../ui/actions.js';
import { parseThreshold, thresholdHint, thresholdRow } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { ATTACH_RUNNING, attachCheck, MEMORY_USAGE } from './command.js';
import type { MemoryCommand } from './command.js';
import type { StatusSource } from './status-source.js';

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export interface ActionHost {
  /** The session on screen, or undefined on Home. */
  session(): string | undefined;
  toast(message: string, variant: ToastVariant): void;
  confirm(options: { title: string; message: string; label?: { confirm?: string } }): Promise<boolean | undefined>;
  prompt(options: {
    title: string;
    description?: string;
    placeholder?: string;
    value?: string;
  }): Promise<string | undefined>;
  openSettings(focus?: ThresholdKey): void;
  openObservations(sessionID: string): void;
}

/** Each call already sent to the right location. */
interface ActionRpc {
  attach(sessionID: string): Promise<unknown>;
  clear(sessionID: string): Promise<unknown>;
  saveSettings(patch: Partial<Settings>, sessionID: string | undefined): Promise<SettingsView>;
}

export interface Actions {
  /** Never rejects: every failure ends in a toast. */
  run(command: MemoryCommand): Promise<void>;
  /** Also refetches the session's status, so the footer shows the new capacity. */
  saveSettings(patch: Partial<Settings>, sessionID: string | undefined): Promise<SettingsView>;
  failure(what: string, error: unknown): void;
  /** Saves a typed threshold and reopens the settings dialog on that row. */
  promptThreshold(key: ThresholdKey, current: number): Promise<void>;
}

export function createActions(
  host: ActionHost,
  rpc: ActionRpc,
  source: Pick<StatusSource, 'current' | 'refresh'>,
): Actions {
  const attaching = createAttachGuard();

  const sessionOrWarn = () => {
    const sessionID = host.session();
    if (sessionID === undefined) host.toast('Open a session first.', 'warning');
    return sessionID;
  };

  const failure: Actions['failure'] = (what, error) => host.toast(sentences(what, failureDetail(error)), 'error');

  const saveSettings: Actions['saveSettings'] = async (patch, sessionID) => {
    const saved = await rpc.saveSettings(patch, sessionID);
    // No `status.changed` follows while memory is idle. Not awaited, so dialog keys stay live.
    if (sessionID !== undefined) void source.refresh(sessionID);
    return saved;
  };

  const promptThreshold: Actions['promptThreshold'] = async (key, current) => {
    const value = await host.prompt({
      title: thresholdRow(key).title,
      description: thresholdHint(key),
      placeholder: '60000',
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

  const attach = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    if (attaching.busy(sessionID)) {
      host.toast(ATTACH_RUNNING, 'info');
      return;
    }
    const check = attachCheck(source.current(sessionID));
    if (!check.start) {
      host.toast(check.notice, 'info');
      return;
    }
    const outcome = await attaching.run(
      sessionID,
      () => rpc.attach(sessionID),
      () => source.refresh(sessionID),
      () => source.current(sessionID)?.status?.attach !== undefined,
    );
    if (outcome?.kind === 'started') host.toast('Attaching memory. Progress shows under the prompt.', 'info');
    if (outcome?.kind === 'unavailable') host.toast(sentences('Attaching is not available', outcome.reason), 'warning');
    if (outcome?.kind === 'failed') failure('Could not attach memory', outcome.error);
  };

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
