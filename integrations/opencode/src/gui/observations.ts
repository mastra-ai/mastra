import type { Observations } from '../rpc.js';
import * as texts from '../texts.js';
import { observationLines, recordLine } from '../ui/format.js';
import type { ObservationLine, ObservationPriority } from '../ui/format.js';
import { serverMissing } from '../ui/rpc-client.js';
import { ui } from './host.js';
import { BODY, ERROR, minute, MUTED } from './look.js';
import type { Store, Target } from './store.js';

const DIALOG = 'observations';

// A line's marker column and the gap after it, so a step's marker sits under its parent's text.
const MARKER = 14;
const GAP = 6;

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

  const body = (): UiNode[] => {
    if (error !== undefined) return [ui.text(error, ERROR)];
    if (record === undefined) return [ui.row({ w: 'full', py: 24, center: true }, [ui.loader()])];
    const { observations, currentTask, suggestedResponse } = record;
    if (!observations && !currentTask && !suggestedResponse) return [ui.text(texts.NOTHING_OBSERVED, MUTED)];
    const nodes = observationLines(observations ?? '').map(line);
    if (currentTask || suggestedResponse) {
      nodes.push(
        ui.collapsible(
          {
            key: 'observations-more',
            title: texts.MORE_SUMMARY,
            open: more,
            arrow: 'start',
            ghost: true,
            mt: 12,
            onToggle: event => {
              more = event.open === true;
              changed.Fire();
            },
          },
          [section(texts.CURRENT_TASK, currentTask), section(texts.SUGGESTED_RESPONSE, suggestedResponse)],
        ),
      );
    }
    return nodes;
  };

  ctx.AddDialog({
    id: DIALOG,
    title: texts.OBSERVATIONS_TITLE,
    size: 'x-large',
    render: view =>
      view.Memo('observations', `${changed.Version()}:${view.dark}:${minute()}`, () =>
        ui.col({ key: 'observations', w: 'full', h: 'full' }, [
          ui.dialogHeader({
            title: texts.OBSERVATIONS_TITLE,
            ...(record === undefined ? {} : { description: recordLine(record, Date.now()) }),
          }),
          ui.col(
            {
              key: `observations-${opening}`,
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
            body(),
          ),
        ]),
      ),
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
    ui.text(text.trim(), { ...MUTED, selectable: true }),
  ]);
}

// The marker has a column of its own, so a wrapped line continues under the text.
function line(item: ObservationLine, index: number): UiNode {
  const key = `line-${index}`;
  if (item.kind === 'date') return ui.text(item.text, { key, ...MUTED, ...(index === 0 ? {} : { pt: 8 }) });
  const pl = item.depth * (MARKER + GAP);
  if (item.kind === 'text') return ui.text(item.text, { key, ...BODY, pl, selectable: true });
  const text = item.kind === 'step' ? MUTED : BODY;
  return ui.row({ key, w: 'full', pl, gap: GAP, align: 'start' }, [
    ui.row({ w: MARKER, h: text.lineHeight, center: true }, [marker(item)]),
    ui.rich([item.time !== undefined && { text: `${item.time} `, color: 'text-muted' }, item.text], {
      ...text,
      grow: 1,
      shrink: true,
      minW: 0,
      selectable: true,
    }),
  ]);
}

function marker({ kind, priority }: ObservationLine): UiNode | undefined {
  if (priority === 'done') return ui.icon('check-small', { size: 14, color: 'text-muted' });
  if (priority !== undefined) return ui.box({ w: 8, h: 8, radius: 4, fill: DOTS[priority] });
  return kind === 'step' ? ui.text('-', { color: 'text-muted' }) : undefined;
}
