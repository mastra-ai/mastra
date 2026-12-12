import { createLatest } from '@opencode/plugin/gui';
import type { Context, SettingsPage } from '@opencode/plugin/gui';
import { For, Show, createSignal } from 'solid-js';
import type { SettingsView } from '../rpc.js';
import { failureDetail, sentences } from '../ui/actions.js';
import { SETTINGS_FAILED, THRESHOLDS, parseThreshold, thresholdHint } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { pluginRpc, serverMissing } from '../ui/rpc-client.js';
import { SETTINGS_PAGE } from './status.js';
import type { StatusStore } from './status.js';

/** The settings page is about this computer's server, not a project. */
const PAGE_NOT_INSTALLED =
  "Memory is not installed on this computer's server. Add @mastra/opencode to the plugins in opencode.json.";

// A `SettingsPage` gets no session or server, so the page uses `ctx.client`, this computer's
// server, at its default location: settings are per server.

type SettingsContext = Pick<Context, 'ui' | 'client'>;

function ThresholdRow(props: {
  readonly ctx: SettingsContext;
  readonly threshold: (typeof THRESHOLDS)[number];
  readonly view: SettingsView;
  readonly onSaved: (view: SettingsView) => void;
}) {
  const ui = props.ctx.ui;
  const key = (): ThresholdKey => props.threshold.key;
  const [text, setText] = createSignal(String(props.view.values[key()]));
  const [error, setError] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);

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
      setText(String(next.values[key()]));
      props.onSaved(next);
    } catch (cause) {
      setError(
        serverMissing(cause)
          ? PAGE_NOT_INSTALLED
          : sentences('Could not save the setting', failureDetail(cause) ?? 'Unknown error'),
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
          {props.threshold.description} {thresholdHint(key())}
          {props.view.values[key()] === props.view.defaults[key()]
            ? ''
            : ` Changed here. Without the change it is ${props.view.defaults[key()]}.`}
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
    return serverMissing(loaded.error) ? PAGE_NOT_INSTALLED : SETTINGS_FAILED;
  };
  // An idle session sends no `status.changed` after a threshold change.
  const onSaved = (next: SettingsView) => {
    setSaved(next);
    void props.store.refreshAll();
  };

  return (
    <ui.SettingsLayout title="Memory" description="These thresholds apply to sessions on this computer's server.">
      <ui.SettingsSection title="Thresholds">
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
