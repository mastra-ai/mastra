import { z } from 'zod';
import { describeOptionsError } from '../config.js';
import type { DetachResult, RpcActivity, RpcStatus, SettingsPatch, SettingsView } from '../rpc.js';
import * as texts from '../texts.js';
import { createAttachGuard, detachMessage, failureDetail, sentences } from '../ui/actions.js';
import { parseThreshold, thresholdHint, thresholdRow, toastText } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import type { SessionView, StatusSource } from '../ui/status-source.js';

export type MemoryCommand =
  | { kind: 'settings' }
  | { kind: 'view' }
  | { kind: 'attach' }
  | { kind: 'detach'; scope: 'session' | 'all' }
  | { kind: 'clear' }
  | { kind: 'unknown'; input: string };

/**
 * Case and surrounding spaces do not matter; extra words make it unknown. `input` is the raw text
 * after the slash name, or undefined from the palette (tui/src/component/prompt/index.tsx).
 */
export function parseMemoryArgs(input: string | undefined): MemoryCommand {
  const text = (input ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (text === '' || text === 'settings') return { kind: 'settings' };
  if (text === 'view') return { kind: 'view' };
  if (text === 'attach') return { kind: 'attach' };
  if (text === 'detach') return { kind: 'detach', scope: 'session' };
  if (text === 'detach all') return { kind: 'detach', scope: 'all' };
  if (text === 'clear') return { kind: 'clear' };
  return { kind: 'unknown', input: (input ?? '').trim() };
}

/** An unknown status still calls: the server answers `unavailable` when it cannot attach. */
export function attachCheck(view: SessionView | undefined): { start: true } | { start: false; notice: string } {
  const status = view?.status;
  if (view?.availability === 'unavailable') return { start: false, notice: texts.NOT_INSTALLED };
  if (status === undefined) return { start: true };
  if (status.attach !== undefined) return { start: false, notice: texts.ATTACH_RUNNING };
  if (status.managed) return { start: false, notice: texts.ALREADY_ON };
  if (status.reason === 'child') return { start: false, notice: texts.NO_SUBAGENT_MEMORY };
  return { start: true };
}

/** Failures only; activations show as a line above the prompt (`NoticeLine`). */
export function activityToast(entry: RpcActivity): { title: string; message: string; variant: 'error' } | undefined {
  const toast = toastText(entry);
  return toast?.error ? { title: texts.MEMORY, message: toast.text, variant: 'error' } : undefined;
}

/** An inert server part's `lastError`; subagent and backlog sessions are off by design. */
export function inertMessage(status: RpcStatus): string | undefined {
  if (status.managed || status.lastError === undefined) return undefined;
  if (status.reason === 'child' || status.reason === 'backlog') return undefined;
  return status.lastError.message;
}

/** Worded with the server's `describeOptionsError`, so it matches the inert part's `lastError`. */
export function optionsToast(error: unknown): string {
  return offToast(error instanceof z.ZodError ? describeOptionsError(error) : texts.OPTIONS_INVALID);
}

export function offToast(message: string): string {
  return texts.memoryIsOff(message.trim().replace(/\.?$/, '.'));
}

/** Only the session family on screen or in an open tab toasts. */
export function shouldToast(sessionRoot: string, routeRoot: string | undefined, tabRoots: readonly string[]): boolean {
  return sessionRoot === routeRoot || tabRoots.includes(sessionRoot);
}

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
  detach(scope: 'session' | 'all', sessionID: string | undefined): Promise<DetachResult>;
  clear(sessionID: string): Promise<unknown>;
  saveSettings(patch: SettingsPatch, sessionID: string | undefined): Promise<SettingsView>;
}

export interface Actions {
  /** Never rejects: every failure ends in a toast. */
  run(command: MemoryCommand): Promise<void>;
  /** Also refetches the session's status, so the footer shows the new capacity. */
  saveSettings(patch: SettingsPatch, sessionID: string | undefined): Promise<SettingsView>;
  failure(what: string, error: unknown): void;
  /** Saves a typed threshold, or resets it when left empty, and reopens the settings dialog on that row. */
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
    if (sessionID === undefined) host.toast(texts.OPEN_SESSION_FIRST, 'warning');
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
      placeholder: texts.THRESHOLD_PLACEHOLDER,
      value: String(current),
    });
    if (value !== undefined) {
      const parsed = parseThreshold(key, value);
      if ('error' in parsed) host.toast(parsed.error, 'warning');
      else {
        try {
          await saveSettings({ [key]: parsed.value }, host.session());
        } catch (error) {
          failure(texts.SAVE_FAILED, error);
        }
      }
    }
    host.openSettings(key);
  };

  const attach = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    if (attaching.busy(sessionID)) {
      host.toast(texts.ATTACH_RUNNING, 'info');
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
    if (outcome?.kind === 'started') host.toast(texts.ATTACH_STARTED, 'info');
    if (outcome?.kind === 'unavailable') host.toast(sentences(texts.ATTACH_UNAVAILABLE, outcome.reason), 'warning');
    if (outcome?.kind === 'failed') failure(texts.ATTACH_FAILED, outcome.error);
  };

  const clear = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    const confirmed = await host.confirm({
      title: texts.CLEAR_TITLE,
      message: texts.CLEAR_MESSAGE,
      label: { confirm: texts.CLEAR_CONFIRM },
    });
    if (!confirmed) return;
    try {
      await rpc.clear(sessionID);
      host.toast(texts.CLEARED, 'success');
    } catch (error) {
      failure(texts.CLEAR_FAILED, error);
    }
    await source.refresh(sessionID);
  };

  const detach = async (scope: 'session' | 'all') => {
    const sessionID = scope === 'session' ? sessionOrWarn() : host.session();
    if (scope === 'session' && sessionID === undefined) return;
    if (scope === 'all') {
      const confirmed = await host.confirm({
        title: texts.DETACH_TITLE,
        message: texts.DETACH_ALL_MESSAGE,
        label: { confirm: texts.DETACH_CONFIRM },
      });
      if (!confirmed) return;
    }
    host.toast(texts.DETACH_STARTED, 'info');
    try {
      const result = await rpc.detach(scope, sessionID);
      host.toast(detachMessage(scope, result), result.failed.length > 0 ? 'warning' : 'success');
    } catch (error) {
      failure(texts.DETACH_FAILED, error);
    }
    if (sessionID !== undefined) await source.refresh(sessionID);
  };

  const dispatch = async (command: MemoryCommand) => {
    if (command.kind === 'settings') return host.openSettings();
    if (command.kind === 'view') {
      const sessionID = sessionOrWarn();
      if (sessionID !== undefined) host.openObservations(sessionID);
      return;
    }
    if (command.kind === 'attach') return attach();
    if (command.kind === 'detach') return detach(command.scope);
    if (command.kind === 'clear') return clear();
    host.toast(texts.unknownArgument(command.input), 'warning');
  };

  return {
    async run(command) {
      try {
        await dispatch(command);
      } catch (error) {
        console.error('[mastra-om] /memory failed', error);
        failure(texts.COMMAND_FAILED, error);
      }
    },
    saveSettings,
    failure,
    promptThreshold,
  };
}
