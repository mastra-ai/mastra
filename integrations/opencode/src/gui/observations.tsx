import { createLatest } from '@opencode/plugin/gui';
import type { Context, DialogHandle } from '@opencode/plugin/gui';
import { Show } from 'solid-js';
import { sessionLocation } from '../host/gui-host.js';
import { serverMissing } from '../host/rpc-client.js';
import { NOT_INSTALLED, OBSERVATIONS_FAILED, recordLine } from '../ui/format.js';
import type { SessionTarget, StatusStore } from './status.js';

// The observations dialog: what memory holds for a session, as the model sees it. The TUI's
// `/memory view` shows the same record.

/** Props of {@link ObservationsDialog}. */
interface DialogProps {
  readonly ctx: Pick<Context, 'ui'>;
  readonly store: StatusStore;
  readonly target: SessionTarget;
  readonly dialog: DialogHandle;
}

/** The dialog's content: one fetch of `observations.get`, aborted when the dialog closes. */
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
                    <pre class="mastra-om-text">{observations()}</pre>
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

/**
 * Opens the observations dialog for a session. Call it from a click handler, so the dialog lives
 * with the plugin rather than with the popover that opened it.
 */
export function openObservations(
  ctx: Pick<Context, 'ui' | 'dialogs'>,
  store: StatusStore,
  target: SessionTarget,
): DialogHandle {
  return ctx.dialogs.open(dialog => <ObservationsDialog ctx={ctx} store={store} target={target} dialog={dialog} />);
}
