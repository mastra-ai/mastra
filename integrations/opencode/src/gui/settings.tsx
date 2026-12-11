import { createLatest } from '@opencode/plugin/gui';
import type { Context, SettingsPage } from '@opencode/plugin/gui';
import { For, Show, createSignal } from 'solid-js';
import { SETTINGS_PAGE } from '../host/gui-host.js';
import { pluginRpc, serverMissing } from '../host/gui-rpc.js';
import type { SettingsView } from '../rpc.js';
import { failureText } from './actions.js';
import { MODEL_HINT, SETTINGS_FAILED, THRESHOLDS, formatThreshold, parseThreshold } from './format.js';
import type { ThresholdKey } from './format.js';

// The plugin's settings page: the two thresholds, which the server part stores and layers over
// the plugin options. They apply to every session of the desktop app's own server, which is the
// server `ctx.client` reaches.

type SettingsContext = Pick<Context, 'ui' | 'client' | 'toast'>;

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
      if (serverMissing(cause)) setError(SETTINGS_FAILED);
      else setError(`Could not save the setting. ${failureText(cause).replace(/\.?$/, '.')}`);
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
function SettingsContent(props: { readonly ctx: SettingsContext }) {
  const ui = props.ctx.ui;
  const [saved, setSaved] = createSignal<SettingsView>();
  const loaded = createLatest(
    () => props.ctx.client,
    (client, signal) => pluginRpc(client)['settings.get']({}, { signal }),
  );
  const view = () => saved() ?? loaded.latest;
  const error = () => {
    if (loaded.error === undefined) return undefined;
    return SETTINGS_FAILED;
  };

  return (
    <ui.SettingsLayout title="Memory" description="Observational Memory for OpenCode sessions.">
      <ui.SettingsSection title="Thresholds" footer={<p class="mastra-om-hint">{MODEL_HINT}</p>}>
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
              {threshold => <ThresholdRow ctx={props.ctx} threshold={threshold} view={current()} onSaved={setSaved} />}
            </For>
          )}
        </Show>
      </ui.SettingsSection>
    </ui.SettingsLayout>
  );
}

/** The settings page registration. */
export function settingsPage(ctx: SettingsContext): SettingsPage {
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
    render: () => <SettingsContent ctx={ctx} />,
  };
}
