import { createLatest } from '@opencode/plugin/gui';
import type { Context, DialogHandle } from '@opencode/plugin/gui';
import { For, Show } from 'solid-js';
import {
  CLOSE,
  CURRENT_TASK,
  MORE_SUMMARY,
  NOT_INSTALLED,
  NOTHING_OBSERVED,
  OBSERVATIONS_FAILED,
  OBSERVATIONS_TITLE,
  SUGGESTED_RESPONSE,
} from '../texts.js';
import { observationLines, recordLine } from '../ui/format.js';
import { serverMissing } from '../ui/rpc-client.js';
import { sessionLocation } from './status.js';
import type { SessionTarget, StatusStore } from './status.js';

interface DialogProps {
  readonly ctx: Pick<Context, 'ui'>;
  readonly store: StatusStore;
  readonly target: SessionTarget;
  readonly dialog: DialogHandle;
}

function ObservationsDialog(props: DialogProps) {
  const ui = props.ctx.ui;
  const record = createLatest(
    () => props.target,
    (target, signal) => {
      const rpc = props.store.rpc(target);
      return rpc['observations.get']({ sessionID: target.sessionID }, { ...sessionLocation(target.directory), signal });
    },
  );
  const error = () => {
    if (record.error === undefined) return undefined;
    return serverMissing(record.error) ? NOT_INSTALLED : OBSERVATIONS_FAILED;
  };
  const empty = () => {
    const value = record.latest;
    return (
      value !== undefined &&
      value.observations === undefined &&
      value.currentTask === undefined &&
      value.suggestedResponse === undefined
    );
  };

  return (
    <ui.Dialog
      title={OBSERVATIONS_TITLE}
      description={record.latest && recordLine(record.latest, Date.now())}
      size="x-large"
      footer={<ui.Button onClick={() => props.dialog.close()}>{CLOSE}</ui.Button>}
    >
      <div class="mastra-om-observations">
        <Show when={record.latest === undefined && error() === undefined}>
          <ui.Loader />
        </Show>
        <Show when={error()}>{text => <p class="mastra-om-error">{text()}</p>}</Show>
        <Show when={empty()}>
          <p class="mastra-om-muted">{NOTHING_OBSERVED}</p>
        </Show>
        <ul class="mastra-om-list">
          <For each={observationLines(record.latest?.observations ?? '')}>
            {line => (
              <li class={`mastra-om-${line.kind}`} style={{ '--mastra-om-depth': line.depth }}>
                <Show when={line.priority}>{priority => <span class={`mastra-om-${priority()}`}>● </span>}</Show>
                <Show when={line.time}>{time => <span class="mastra-om-muted">{time()} </span>}</Show>
                {line.kind === 'step' ? `- ${line.text}` : line.text}
              </li>
            )}
          </For>
        </ul>
        <Show when={record.latest?.currentTask || record.latest?.suggestedResponse}>
          <details class="mastra-om-more">
            <summary>{MORE_SUMMARY}</summary>
            <For
              each={[
                [CURRENT_TASK, record.latest?.currentTask],
                [SUGGESTED_RESPONSE, record.latest?.suggestedResponse],
              ]}
            >
              {([title, value]) => (
                <Show when={value}>
                  <h4 class="mastra-om-heading">{title}</h4>
                  <p class="mastra-om-muted">{value}</p>
                </Show>
              )}
            </For>
          </details>
        </Show>
      </div>
    </ui.Dialog>
  );
}

/** Call it from a click handler, so the dialog outlives the popover that opened it. */
export function openObservations(
  ctx: Pick<Context, 'ui' | 'dialogs'>,
  store: StatusStore,
  target: SessionTarget,
): DialogHandle {
  return ctx.dialogs.open(dialog => <ObservationsDialog ctx={ctx} store={store} target={target} dialog={dialog} />);
}
