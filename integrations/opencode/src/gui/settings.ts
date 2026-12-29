import { DEFAULT_RATIOS, isRatio } from '../constants.js';
import type { SettingsView } from '../rpc.js';
import * as texts from '../texts.js';
import { failureDetail, sentences } from '../ui/actions.js';
import { isOverridden, parseThreshold, thresholdHint, THRESHOLDS } from '../ui/format.js';
import type { ThresholdRow } from '../ui/format.js';
import { serverMissing } from '../ui/rpc-client.js';
import { ui } from './host.js';
import { ERROR, MUTED } from './look.js';
import { MEMORY_ICON } from './pill.js';
import { LOCAL_SERVER } from './store.js';
import type { Store } from './store.js';

// Settings are per server and the page belongs to no session, so it is about this computer's
// server, at its default location.

export const SETTINGS_PAGE = 'memory';

const rowId = (threshold: ThresholdRow) => `${SETTINGS_PAGE}-${threshold.key}`;

// A ratio shows empty: a number typed there overrides it, and saving it empty goes back to the default.
const shown = (value: number) => (isRatio(value) ? '' : String(value));

export function addSettings(ctx: WindowContext, store: Store): void {
  const { App, Servers } = ctx.services;
  const changed = ctx.CreateSignal<[]>();
  const local = { server: LOCAL_SERVER };
  let visit = 0;
  let settings: SettingsView | undefined;
  let failure: string | undefined;

  const fields = THRESHOLDS.map(threshold => {
    const field = { threshold, editor: ctx.CreateEditor(), saving: false, error: undefined as string | undefined };
    field.editor.Changed.Connect(() => {
      if (field.error === undefined) return;
      field.error = undefined;
      changed.Fire();
    });
    return field;
  });
  type Field = (typeof fields)[number];

  const load = async () => {
    const current = ++visit;
    settings = undefined;
    failure = undefined;
    changed.Fire();
    try {
      const answer = await store.call('settings.get', {}, local);
      if (current !== visit) return;
      settings = answer;
      for (const { threshold, editor } of fields) editor.SetText(shown(answer.values[threshold.key]));
    } catch (error) {
      if (current !== visit) return;
      failure = serverMissing(error) ? texts.PAGE_NOT_INSTALLED : texts.SETTINGS_FAILED;
    }
    changed.Fire();
  };

  const save = async (field: Field) => {
    if (field.saving) return;
    const { key } = field.threshold;
    const parsed = parseThreshold(key, field.editor.Text());
    if ('error' in parsed) {
      field.error = parsed.error;
      changed.Fire();
      return;
    }
    field.error = undefined;
    field.saving = true;
    changed.Fire();
    try {
      settings = await store.call('settings.set', { [key]: parsed.value }, local);
      field.editor.SetText(shown(settings.values[key]));
      // An idle session sends no `status.changed` after a threshold change.
      void store.refreshAll();
    } catch (error) {
      field.error = serverMissing(error)
        ? texts.PAGE_NOT_INSTALLED
        : sentences(texts.SAVE_FAILED, failureDetail(error) ?? texts.UNKNOWN_ERROR);
    }
    field.saving = false;
    changed.Fire();
  };

  // A render may not start a request, and the page has no other sign that it opened.
  const opened = (route: RouteInfo) => {
    if (route.settingsPage === `${ctx.id}.${SETTINGS_PAGE}` && reachable()) void load();
  };
  // The copy of the plugin the app fetches from a remote server lists that server only.
  const reachable = () => Servers.List().some(server => server.key === LOCAL_SERVER);
  App.RouteChanged.Connect(opened);
  opened(App.Route());

  const row = (field: Field, current: SettingsView): UiNode => {
    const { threshold, editor, saving, error } = field;
    const id = rowId(threshold);
    const description = [
      threshold.description,
      thresholdHint(threshold.key),
      texts.projectDefault(Math.round(DEFAULT_RATIOS[threshold.key] * 100)),
      ...(isOverridden(current, threshold.key) ? [texts.CHANGED_HERE_SENTENCE] : []),
    ].join(' ');
    return ui.col({ key: `${id}-row`, w: 'full' }, [
      ui.settingsRow(
        { id, title: threshold.title, description },
        ui.row({ gap: 6, align: 'center' }, [
          ui.field({
            key: `${id}-field`,
            editor,
            label: threshold.title,
            w: 96,
            invalid: error !== undefined,
            onSubmit: () => void save(field),
          }),
          ui.button({ key: `${id}-save`, text: texts.SAVE, loading: saving, onPress: () => void save(field) }),
        ]),
      ),
      // Pulled into the row's 20-point bottom padding, to sit under the description.
      error !== undefined && ui.text(error, { ...ERROR, key: `${id}-error`, role: 'alert', mt: -12, pb: 16 }),
    ]);
  };

  const rows = (canReach: boolean): UiNode[] => {
    const note = (node: UiNode) => ui.row({ key: 'memory-note', w: 'full', py: 20 }, [node]);
    if (!canReach) return [note(ui.text(texts.SETTINGS_UNREACHABLE, MUTED))];
    if (failure !== undefined) return [note(ui.text(failure, ERROR))];
    const current = settings;
    if (current === undefined) return [note(ui.loader())];
    return fields.map(field => row(field, current));
  };

  ctx.AddSettingsPage({
    id: SETTINGS_PAGE,
    title: texts.MEMORY,
    description: texts.SETTINGS_PAGE_DESCRIPTION,
    icon: MEMORY_ICON,
    entries: THRESHOLDS.map(threshold => ({
      id: rowId(threshold),
      title: threshold.title,
      description: threshold.description,
      keywords: `${texts.SETTINGS_KEYWORDS.page} ${texts.SETTINGS_KEYWORDS.threshold}`,
    })),
    render(view) {
      const canReach = reachable();
      const editors = fields.map(field => field.editor.Version()).join(':');
      return view.Memo('memory-settings', `${changed.Version()}:${view.dark}:${canReach}:${editors}`, () =>
        ui.settingsList({ key: 'memory-thresholds', title: texts.THRESHOLDS_HEADING }, rows(canReach)),
      );
    },
  });
}
