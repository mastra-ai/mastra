import { createLatest } from '@opencode/plugin/gui';
import type { Context, DialogHandle } from '@opencode/plugin/gui';
import { For, Show } from 'solid-js';
import { sessionLocation } from '../host/gui-host.js';
import { serverMissing } from '../host/rpc-client.js';
import { NOT_INSTALLED, OBSERVATIONS_FAILED, observationLines, recordLine } from '../ui/format.js';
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
      title="Memory observations"
      size="large"
      footer={<ui.Button onClick={() => props.dialog.close()}>Close</ui.Button>}
    >
      <div class="mastra-om-observations">
        <Show when={record.latest === undefined && error() === undefined}>
          <ui.Loader />
        </Show>
        <Show when={error()}>{text => <p class="mastra-om-error">{text()}</p>}</Show>
        <Show when={record.latest}>
          {value => (
            <>
              <p class="mastra-om-muted">{recordLine(value(), Date.now())}</p>
              <Show when={empty()}>
                <p class="mastra-om-muted">Nothing observed yet.</p>
              </Show>
              <Show when={value().currentTask}>
                {task => (
                  <section>
                    <h3 class="mastra-om-heading">Current task</h3>
                    <pre class="mastra-om-text">{task()}</pre>
                  </section>
                )}
              </Show>
              <Show when={value().suggestedResponse}>
                {response => (
                  <section>
                    <h3 class="mastra-om-heading">Suggested response</h3>
                    <pre class="mastra-om-text">{response()}</pre>
                  </section>
                )}
              </Show>
              <Show when={value().observations}>
                {observations => (
                  <section>
                    <h3 class="mastra-om-heading">Observations</h3>
                    <div class="mastra-om-text">
                      <For each={observationLines(observations())}>
                        {line => (
                          <div
                            class={`mastra-om-line mastra-om-${line.kind}`}
                            style={{ 'padding-left': `${line.depth * 16}px` }}
                          >
                            <Show when={line.lead}>{lead => <span class="mastra-om-lead">{lead()}</span>}</Show>
                            <span>{line.text}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  </section>
                )}
              </Show>
            </>
          )}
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
