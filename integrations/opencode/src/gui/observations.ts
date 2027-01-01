import type { Observations } from '../rpc.js';
import * as texts from '../texts.js';
import { observationLines, recordLine } from '../ui/format.js';
import type { ObservationLine, ObservationPriority } from '../ui/format.js';
import { serverMissing } from '../ui/rpc-client.js';
import { ui } from './host.js';
import { BODY, copyable, ERROR, minute, MUTED } from './look.js';
import type { Store, Target } from './store.js';

const DIALOG = 'observations';

// A line's marker column and the gap after it, so a step's marker sits under its parent's text.
const MARKER = 14;
const GAP = 6;
/** Centers the arrow in the marker column: a small button has its 16-point icon 9 points in. */
const TOGGLE_SHIFT = MARKER / 2 - (9 + 16 / 2);
/** About what a line of the dialog fits, in characters. */
const LONGEST_WORD = 80;

const DOTS: Record<Exclude<ObservationPriority, 'done'>, Color> = {
  high: 'status-danger',
  medium: 'status-warning',
  low: 'status-success',
};

/** Returns what opens the dialog for a session. */
export function addObservations(ctx: WindowContext, store: Store): (target: Target) => void {
  const { Dialog } = ctx.services;
  const changed = ctx.CreateSignal<[]>();
  // Counts openings: an answer for an earlier one is dropped, and each starts at the top.
  let opening = 0;
  let record: Observations | undefined;
  let error: string | undefined;
  let more = false;

  const lines = ({ observations, currentTask, suggestedResponse }: Observations): (UiNode | undefined | false)[] => {
    const nodes = observationLines(observations ?? '').map(line);
    if (!currentTask && !suggestedResponse) return nodes;
    // Not `ui.collapsible`: its arrow shows only on hover, so a closed one reads as plain text.
    const toggle = ui.row({ key: 'more-row', mt: 12, ml: TOGGLE_SHIFT }, [
      ui.button({
        key: 'observations-more',
        variant: 'ghost-muted',
        size: 'small',
        icon: more ? 'outline-chevron-down' : 'outline-chevron-right',
        text: texts.MORE_SUMMARY,
        label: more ? texts.MORE_EXPANDED : texts.MORE_COLLAPSED,
        onPress: () => {
          more = !more;
          changed.Fire();
        },
      }),
    ]);
    return [
      ...nodes,
      toggle,
      more && section(texts.CURRENT_TASK, currentTask),
      more && section(texts.SUGGESTED_RESPONSE, suggestedResponse),
    ];
  };

  const body = (shown: Observations | undefined): UiNode => {
    const key = `observations-${opening}`;
    if (shown !== undefined) {
      return ui.col(
        {
          key,
          w: 'full',
          grow: 1,
          shrink: true,
          minH: 0,
          px: 16,
          pb: 16,
          scrollY: true,
          role: 'region',
          label: texts.OBSERVATIONS_TITLE,
          focusable: true,
        },
        lines(shown),
      );
    }
    let note = ui.loader();
    if (error !== undefined) note = ui.text(error, ERROR);
    else if (record !== undefined) note = ui.text(texts.NOTHING_OBSERVED, MUTED);
    return ui.col({ key, w: 'full', grow: 1, center: true, px: 16, pb: 48 }, [note]);
  };

  ctx.AddDialog({
    id: DIALOG,
    title: texts.OBSERVATIONS_TITLE,
    size: 'x-large',
    render: view =>
      view.Memo('observations', `${changed.Version()}:${view.dark}:${minute()}`, () => {
        const observed = record?.observations || record?.currentTask || record?.suggestedResponse;
        const shown = observed ? record : undefined;
        return ui.col({ key: 'observations', w: 'full', h: 'full' }, [
          ui.dialogHeader({
            title: texts.OBSERVATIONS_TITLE,
            ...(shown === undefined ? {} : { description: recordLine(shown, Date.now()) }),
          }),
          body(shown),
        ]);
      }),
  });

  const load = async (target: Target) => {
    const current = ++opening;
    record = undefined;
    error = undefined;
    more = false;
    changed.Fire();
    try {
      const answer = await store.call('observations.get', { sessionID: target.sessionID }, target);
      if (current !== opening) return;
      record = answer;
    } catch (cause) {
      if (current !== opening) return;
      error = serverMissing(cause) ? texts.NOT_INSTALLED : texts.OBSERVATIONS_FAILED;
    }
    changed.Fire();
  };

  return target => {
    void load(target);
    Dialog.Open(DIALOG);
  };
}

function section(title: string, text: string | undefined): UiNode | undefined {
  if (!text) return undefined;
  return ui.col({ key: title, w: 'full', gap: 4, pl: MARKER + GAP, pt: 8 }, [
    ui.text(title, { ...MUTED, weight: 'medium' }),
    copyable(text.trim(), LONGEST_WORD, MUTED),
  ]);
}

// The marker and the time have columns of their own, so a wrapped line continues under the text.
function line(item: ObservationLine, index: number): UiNode {
  const key = `line-${index}`;
  if (item.kind === 'date') return ui.text(item.text, { key, ...MUTED, ...(index === 0 ? {} : { pt: 8 }) });
  const pl = item.depth * (MARKER + GAP);
  if (item.kind === 'text') return copyable(item.text, LONGEST_WORD, BODY, { key, pl });
  const style = item.kind === 'step' ? MUTED : BODY;
  return ui.row({ key, w: 'full', pl, gap: GAP, align: 'start' }, [
    ui.row({ w: MARKER, h: style.lineHeight, center: true }, [marker(item)]),
    // Not on the whole line: tabular figures widen its hyphens too.
    item.time !== undefined && ui.text(item.time, { ...MUTED, wrap: false, tabular: true, selectable: true }),
    copyable(item.text, LONGEST_WORD, style, { grow: 1, shrink: true, minW: 0 }),
  ]);
}

function marker({ kind, priority }: ObservationLine): UiNode | undefined {
  if (priority === 'done') return ui.icon('check-small', { size: 14, color: 'text-muted' });
  if (priority !== undefined) return ui.box({ w: 8, h: 8, radius: 4, fill: DOTS[priority] });
  return kind === 'step' ? ui.text('-', { color: 'text-muted' }) : undefined;
}
