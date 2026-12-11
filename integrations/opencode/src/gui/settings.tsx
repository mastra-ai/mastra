import { createLatest } from '@opencode/plugin/gui';
import type { Context, SettingsPage } from '@opencode/plugin/gui';
import { For, Show, createSignal } from 'solid-js';
import { SETTINGS_PAGE } from '../host/gui-host.js';
import { pluginRpc, serverMissing } from '../host/rpc-client.js';
import type { SettingsView } from '../rpc.js';
import { THRESHOLDS, formatThreshold, parseThreshold } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { failureText } from './actions.js';
import { SETTINGS_FAILED, SETTINGS_NOT_INSTALLED } from './format.js';
import type { StatusStore } from './status.js';

// The plugin's settings page: the two thresholds, which the server part stores and layers over
// the plugin options. A `SettingsPage` renders without a session or a server, so the page reads
// and writes through `ctx.client`, the desktop app's own server (see `isAppServer` in
// src/host/gui-host.ts). The server part keeps settings for the whole server, so the page asks
// its default location, and the thresholds apply to every session on this computer's server. The
// menu offers the page only for sessions on that server.

type SettingsContext = Pick<Context, 'ui' | 'client'>;

/** One threshold row: a field and a Save button, with the option default in the description. */
function ThresholdRow(props: {
  readonly ctx: SettingsContext;
  readonly threshold: (typeof THRESHOLDS)[number];
  readonly view: SettingsView;
  readonly onSaved: (view: SettingsView) => void;
}) {
  const ui = props.ctx.ui;
  const key = (): ThresholdKey => props.threshold.key;
  const [text, setText] = createSignal(formatThreshold(props.view.values[key()]));
  const [error, setError] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);

  /** Validates the field against the RPC bounds, then stores it on the server. */
  const save = async () => {
    const parsed = parseThreshold(key(), text());
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    setError(undefined);
    setSaving(true);
    try {
      const next = await pluginRpc(props.ctx.client)['settings.set']({ [key()]: parsed.value });
      setText(formatThreshold(next.values[key()]));
      props.onSaved(next);
    } catch (cause) {
      setError(
        serverMissing(cause)
          ? SETTINGS_NOT_INSTALLED
          : `Could not save the setting. ${failureText(cause).replace(/\.?$/, '.')}`,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <ui.SettingsRow
      id={`${SETTINGS_PAGE}-${key()}`}
      title={props.threshold.title}
      description={
        <>
          {props.threshold.description} Default {formatThreshold(props.view.defaults[key()])}.
          <Show when={error()}>{message => <span class="mastra-om-error mastra-om-block">{message()}</span>}</Show>
        </>
      }
    >
      <div class="mastra-om-field">
        <ui.TextInput
          label={props.threshold.title}
          value={text()}
          invalid={error() !== undefined}
          onInput={value => {
            setText(value);
            setError(undefined);
          }}
          onSubmit={() => void save()}
          class="mastra-om-input"
        />
        <ui.Button size="small" busy={saving()} onClick={() => void save()}>
          Save
        </ui.Button>
      </div>
    </ui.SettingsRow>
  );
}

/** The page's content: one `settings.get`, then a row per threshold. */
function SettingsContent(props: { readonly ctx: SettingsContext; readonly store: StatusStore }) {
  const ui = props.ctx.ui;
  const [saved, setSaved] = createSignal<SettingsView>();
  const loaded = createLatest(
    () => props.ctx.client,
    (client, signal) => pluginRpc(client)['settings.get']({}, { signal }),
  );
  const view = () => saved() ?? loaded.latest;
  const error = () => {
    if (loaded.error === undefined) return undefined;
    return serverMissing(loaded.error) ? SETTINGS_NOT_INSTALLED : SETTINGS_FAILED;
  };
  /**
   * Keeps the saved values and fetches every shown status again: a threshold change moves the
   * pill's counter, and an idle session sends no `status.changed` until its next turn.
   */
  const onSaved = (next: SettingsView) => {
    setSaved(next);
    void props.store.refreshAll();
  };

  return (
    <ui.SettingsLayout title="Memory" description="These thresholds apply to sessions on this computer's server.">
      <ui.SettingsSection title="Thresholds for sessions on this computer">
        <Show
          when={view()}
          fallback={
            <Show when={error()} fallback={<ui.Loader />}>
              {message => <p class="mastra-om-error">{message()}</p>}
            </Show>
          }
        >
          {current => (
            <For each={THRESHOLDS}>
              {threshold => <ThresholdRow ctx={props.ctx} threshold={threshold} view={current()} onSaved={onSaved} />}
            </For>
          )}
        </Show>
      </ui.SettingsSection>
    </ui.SettingsLayout>
  );
}

/** The settings page registration. */
export function settingsPage(ctx: SettingsContext, store: StatusStore): SettingsPage {
  return {
    id: SETTINGS_PAGE,
    title: 'Memory',
    icon: 'outline-brain',
    entries: [
      { id: SETTINGS_PAGE, title: 'Memory', keywords: 'observational memory observer reflector threshold' },
      ...THRESHOLDS.map(threshold => ({
        id: `${SETTINGS_PAGE}-${threshold.key}`,
        title: threshold.title,
        description: threshold.description,
        keywords: 'memory threshold tokens',
      })),
    ],
    render: () => <SettingsContent ctx={ctx} store={store} />,
  };
}
