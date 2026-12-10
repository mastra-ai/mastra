import stripAnsi from 'strip-ansi';
import { createGlobalPatchScope } from './global-patches.js';
import type { McE2eInProcessApp, McE2eScenario } from './types.js';

// Regression scenario for #21139: a plan approval arriving while the /models
// menu is open must not deadlock it. The approval's choices open in the prompt
// slot on top of the menu; once answered, the menu is back and still operable.
//
// Determinism: the second model turn (the one whose tool result belongs to the
// plan write_file call, i.e. the turn that emits submit_plan) is held behind a
// gate until run() has opened the /models overlay. That pins the approval's
// arrival inside the overlay-open window without racing AIMock's near-instant
// responses.

let releaseSubmitPlanTurn: () => void;
let submitPlanTurnGate: Promise<void>;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestBodyText(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return '';
}

async function waitForScreenGone(terminal: any, pattern: RegExp, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = stripAnsi(terminal.serialize().view);
    if (!pattern.test(view)) return;
    if (Date.now() > deadline) {
      throw new Error(`Expected ${pattern} to leave the screen (overlay deadlocked?):\n${view}`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export const approvalOverlayFocusScenario = {
  name: 'approval-overlay-focus',
  description:
    'Plan approval arriving while the /models overlay is open defers focus: the overlay stays operable and the approval takes focus after it closes.',
  testName: 'keeps the /models overlay operable when a plan approval arrives and hands focus off on close',
  useOpenAIModel: true,
  aimockFixture: 'plan-approval-handoff.json',
  async inProcessApp({ startMastraCodeApp }): Promise<McE2eInProcessApp> {
    submitPlanTurnGate = new Promise<void>(resolve => {
      releaseSubmitPlanTurn = resolve;
    });

    const patches = createGlobalPatchScope();
    const originalFetch = globalThis.fetch.bind(globalThis);
    patches.setProperty(globalThis, 'fetch', async (input, init) => {
      const url = requestUrl(input);
      if (!url.includes('/chat/completions') && !url.includes('/responses')) return originalFetch(input, init);

      // The submit_plan turn carries the tool result of the plan write_file
      // call. Hold it until the /models overlay is open on screen.
      const rawBody = requestBodyText(init?.body);
      if (rawBody.includes('call_plan_approval_e2e_write')) {
        await submitPlanTurnGate;
      }
      return originalFetch(input, init);
    });

    try {
      const app = await startMastraCodeApp({
        config: { disableHooks: true, disableMcp: true, unixSocketPubSub: false },
      });
      return {
        stop: () => {
          // Never leave a fetch parked on the gate if run() failed before
          // releasing it; a held promise would hang teardown.
          releaseSubmitPlanTurn();
          return patches.stopApp(app.stop);
        },
      };
    } catch (error) {
      patches.restore();
      throw error;
    }
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Resource ID:/i, terminal);

    terminal.submit('/mode plan');
    await runtime.waitForScreenText(/\bplan · /i, terminal, 8_000);

    terminal.submit('Create a concise implementation plan for the plan approval e2e test.');

    // Open the model pack selector while the plan run is in flight; the
    // submit_plan turn is gated until this overlay is visible.
    terminal.submit('/models');
    await runtime.waitForScreenText(/Switch model pack/i, terminal, 10_000);

    releaseSubmitPlanTurn();

    // The approval's choices open in the prompt slot on top of the menu (like a submenu): they take the keys
    // right away, and the menu underneath stays open for after.
    await runtime.waitForScreenText(/Approve\s+switch to Build mode and pursue this plan as a goal/i, terminal, 10_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/✓\s+Approved/i, terminal, 10_000);

    // The /models menu comes back and still works: arrow keys move its selection and Escape closes it
    // (pre-#21139 the approval stole focus and deadlocked the menu).
    await runtime.waitForScreenText(/→\s+Custom\s/i, terminal, 10_000);
    terminal.write('\u001b[B');
    await waitForScreenGone(terminal, /→\s+Custom\s/i, 5_000);
    terminal.write('\u001b');
    await waitForScreenGone(terminal, /Switch model pack/i, 5_000);

    await runtime.sleep(500);
    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    if (requests.length < 2) {
      throw new Error(`Expected the plan flow to make at least 2 AIMock requests, received ${requests.length}`);
    }
    if (!JSON.stringify(requests).includes('call_plan_approval_e2e_submit')) {
      throw new Error('Expected AIMock requests to include the submit_plan tool call id');
    }
  },
} satisfies McE2eScenario;
