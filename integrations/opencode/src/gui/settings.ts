import { DEFAULT_RATIOS, isRatio } from '../constants.js';
import type { SettingsView } from '../rpc.js';
import * as texts from '../texts.js';
import { failureDetail, sentences } from '../ui/actions.js';
import { isOverridden, parseThreshold, THRESHOLDS } from '../ui/format.js';
import type { ThresholdRow } from '../ui/format.js';
import { serverMissing } from '../ui/rpc-client.js';
import { ui } from './host.js';
import { ERROR, MEMORY_ICON, MUTED } from './look.js';
import { LOCAL_SERVER } from './store.js';
import type { Store } from './store.js';

// Settings are per server and the page belongs to no session, so it is about this computer's
// server, at its default location.

export const SETTINGS_PAGE = 'memory';

/** Milliseconds between looks at whether the page is still open. */
const CLOSED_CHECK = 300;

const rowId = (threshold: ThresholdRow) => `${SETTINGS_PAGE}-${threshold.key}`;

// A ratio shows empty: a number typed there overrides it, and saving it empty goes back to the default.
const shown = (value: number) => (isRatio(value) ? '' : String(value));

export function addSettings(ctx: WindowContext, store: Store): void {
  const { App, Servers } = ctx.services;
  const changed = ctx.CreateSignal<[]>();
  const local = { server: LOCAL_SERVER };
  // Counts openings: an answer for an earlier one is dropped.
  let visit = 0;
  let requested = false;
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

  // The next opening then loads again, and the page never reloads under what the user types.
  const forget = () => {
    visit++;
    requested = false;
    settings = undefined;
    failure = undefined;
    for (const field of fields) field.error = undefined;
    changed.Fire();
  };

  // `App.RouteChanged` fires up to a minute late when the user moves within Settings
  // (shell/panels/fast_keys.rs in OpenCode 2.7.0), so the page looks for itself while it is open.
  const isOpen = () => App.Route().settingsPage === `${ctx.id}.${SETTINGS_PAGE}`;
  const watchClosing = (open: boolean) => {
    const timer = setInterval(() => {
      if (isOpen()) open = true;
      else if (open) {
        clearInterval(timer);
        forget();
      }
    }, CLOSED_CHECK);
  };

  const load = async () => {
    const current = visit;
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

  // The close watch of the first load still runs.
  const retry = () => {
    failure = undefined;
    changed.Fire();
    void load();
  };

  const save = async (field: Field) => {
    if (field.saving) return;
    const { key } = field.threshold;
    const typed = field.editor.Text();
    const parsed = parseThreshold(key, typed);
    if ('error' in parsed) {
      field.error = parsed.error;
      changed.Fire();
      return;
    }
    const current = visit;
    field.error = undefined;
    field.saving = true;
    changed.Fire();
    try {
      const answer = await store.call('settings.set', { [key]: parsed.value }, local);
      // An idle session sends no `status.changed` after a threshold change.
      void store.refreshAll();
      if (current === visit) {
        settings = answer;
        if (field.editor.Text() === typed) field.editor.SetText(shown(answer.values[key]));
      }
    } catch (error) {
      if (current === visit) {
        field.error = serverMissing(error)
          ? texts.PAGE_NOT_INSTALLED
          : sentences(texts.SAVE_FAILED, failureDetail(error) ?? texts.UNKNOWN_ERROR);
      }
    }
    field.saving = false;
    changed.Fire();
  };

  const row = (field: Field, current: SettingsView): UiNode => {
    const { threshold, editor, saving, error } = field;
    const id = rowId(threshold);
    const percent = Math.round(DEFAULT_RATIOS[threshold.key] * 100);
    return ui.col({ key: `${id}-row`, w: 'full' }, [
      ui.settingsRow(
        { id, title: threshold.title, description: `${threshold.description} ${texts.projectDefault(percent)}` },
        ui.col({ gap: 4 }, [
          ui.row({ gap: 6, align: 'center' }, [
            ui.field({
              key: `${id}-field`,
              editor,
              label: threshold.title,
              placeholder: texts.DEFAULT_PLACEHOLDER,
              w: 96,
              invalid: error !== undefined,
              onSubmit: () => void save(field),
            }),
            // Wide enough for its loader, so the row keeps its layout while saving.
            ui.button({
              key: `${id}-save`,
              text: texts.SAVE,
              w: 64,
              loading: saving,
              onPress: () => void save(field),
            }),
          ]),
          // Its line is always there, so the field stays in place after a save.
          ui.row({ h: 16 }, [
            isOverridden(current, threshold.key) &&
              ui.text(texts.CHANGED_HERE_LABEL, {
                key: `${id}-changed`,
                size: 12,
                lineHeight: 16,
                color: 'text-muted',
              }),
          ]),
        ]),
      ),
      // Pulled into the row's 20-point bottom padding, to sit under the description.
      error !== undefined && ui.text(error, { ...ERROR, key: `${id}-error`, role: 'alert', mt: -12, pb: 16 }),
    ]);
  };

  const note = (...nodes: UiNode[]) =>
    ui.row({ key: 'memory-note', w: 'full', py: 20, gap: 12, align: 'center' }, nodes);
  const content = (): UiNode[] => {
    const current = settings;
    if (current !== undefined) return fields.map(field => row(field, current));
    if (failure !== undefined) {
      const again = ui.button({ key: 'memory-retry', text: texts.TRY_AGAIN, size: 'small', onPress: retry });
      return [note(ui.text(failure, { ...ERROR, shrink: true, minW: 0 }), again)];
    }
    if (!requested) {
      requested = true;
      // Read now: the page can close before the first look at it.
      const open = isOpen();
      task.defer(() => {
        watchClosing(open);
        void load();
      });
    }
    return [note(ui.loader())];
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
      keywords: texts.SETTINGS_KEYWORDS,
    })),
    // No memo: a row reads the search highlight and the narrow layout as it is built, and the app
    // caches the page.
    render() {
      // The copy of the plugin the app fetches from a remote server lists that server only.
      const reachable = Servers.List().some(server => server.key === LOCAL_SERVER);
      return ui.settingsList(
        { key: 'memory-thresholds', title: texts.THRESHOLDS_HEADING },
        reachable ? content() : [note(ui.text(texts.SETTINGS_UNREACHABLE, MUTED))],
      );
    },
  });
}
