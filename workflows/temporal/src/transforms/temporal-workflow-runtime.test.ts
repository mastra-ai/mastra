import { ApplicationFailure, TimeoutFailure } from '@temporalio/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeChild = vi.fn();
const proxyActivities = vi.fn();
const sleep = vi.fn(async (_duration: number) => {});
const logInfo = vi.fn();
const defineQuery = vi.fn((name: string) => name);
const defineSignal = vi.fn((name: string) => name);
const signalHandlers = new Map<string, (...args: unknown[]) => void>();
const setHandler = vi.fn((signal: string, handler: (...args: unknown[]) => void) => {
  signalHandlers.set(signal, handler);
});
const condition = vi.fn(async (predicate: () => boolean) => {
  await vi.waitFor(() => expect(predicate()).toBe(true));
});
const patched = vi.fn((_patchId: string) => true);

vi.mock('@temporalio/workflow', async importOriginal => {
  const { ApplicationFailure, TemporalFailure } = await importOriginal<typeof import('@temporalio/workflow')>();
  return {
    ApplicationFailure,
    TemporalFailure,
    CancellationScope: { nonCancellable: (fn: () => Promise<unknown>) => fn() },
    isCancellation: () => false,
    condition,
    defineQuery,
    defineSignal,
    executeChild,
    patched,
    proxyActivities,
    setHandler,
    sleep,
    log: {
      info: logInfo,
    },
  };
});

const succeeded = (output: unknown) =>
  expect.objectContaining({
    __temporalStepResult: true,
    status: 'success',
    output,
    startedAt: expect.any(Number),
    endedAt: expect.any(Number),
  });

describe('temporal workflow runtime helper module', () => {
  beforeEach(() => {
    executeChild.mockReset();
    proxyActivities.mockReset();
    sleep.mockClear();
    logInfo.mockClear();
    defineQuery.mockClear();
    defineSignal.mockClear();
    setHandler.mockClear();
    condition.mockClear();
    patched.mockReset();
    patched.mockReturnValue(true);
    signalHandlers.clear();
  });

  it('executes chained workflow steps through proxy activities', async () => {
    const fetchWeather = vi.fn(async ({ inputData }) => ({ ...inputData, weather: 'sunny' }));
    proxyActivities.mockReturnValue({
      'fetch-weather': fetchWeather,
    });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('weather-workflow').then('fetch-weather').commit();
    const result = await workflow({
      inputData: { city: 'SF' },
      initialState: { started: true },
      requestContext: { tenantId: 'tenant-1' },
      runId: 'run-1',
      resourceId: 'resource-1',
    });

    expect(proxyActivities).toHaveBeenCalledWith({ startToCloseTimeout: '1 minute' });
    expect(fetchWeather).toHaveBeenCalledWith({
      inputData: { city: 'SF' },
      initData: { city: 'SF' },
      requestContext: { tenantId: 'tenant-1' },
      runId: 'run-1',
      resourceId: 'resource-1',
      validateInputs: true,
      workflowId: 'weather-workflow',
    });
    expect(result).toEqual({
      status: 'success',
      input: { city: 'SF' },
      result: { city: 'SF', weather: 'sunny' },
      state: { started: true },
      steps: {
        'fetch-weather': {
          __temporalStepResult: true,
          status: 'success',
          payload: { city: 'SF' },
          output: { city: 'SF', weather: 'sunny' },
          startedAt: expect.any(Number),
          endedAt: expect.any(Number),
        },
      },
    });
  });

  it('durably waits for a resume signal when a step suspends', async () => {
    const approval = vi
      .fn()
      .mockResolvedValueOnce({
        __temporalSuspension: true,
        suspendPayload: { reason: 'needs approval' },
      })
      .mockResolvedValueOnce({ approved: true });
    proxyActivities.mockReturnValue({ approval });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow').then('approval').commit();
    const run = workflow({ inputData: { orderId: 'order-1' }, runId: 'run-1' });

    await vi.waitFor(() => expect(condition).toHaveBeenCalledOnce());
    expect(approval).toHaveBeenCalledTimes(1);
    expect(setHandler).toHaveBeenCalledWith('mastra.resume', expect.any(Function));

    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { approved: true } });

    await expect(run).resolves.toMatchObject({
      status: 'success',
      result: { approved: true },
      steps: {
        approval: expect.objectContaining({
          status: 'success',
          payload: { orderId: 'order-1' },
          output: { approved: true },
          suspendPayload: { reason: 'needs approval' },
          resumeData: { approved: true },
        }),
      },
    });
    expect(approval).toHaveBeenNthCalledWith(2, {
      inputData: { orderId: 'order-1' },
      initData: { orderId: 'order-1' },
      resumeData: { approved: true },
      runId: 'run-1',
      validateInputs: true,
      workflowId: 'approval-workflow',
    });
  });

  it('waits again when a resumed step suspends again', async () => {
    const approval = vi
      .fn()
      .mockResolvedValueOnce({
        __temporalSuspension: true,
        suspendPayload: { reason: 'first review' },
      })
      .mockResolvedValueOnce({
        __temporalSuspension: true,
        suspendPayload: { reason: 'second review' },
      })
      .mockResolvedValueOnce({ approved: true });
    proxyActivities.mockReturnValue({ approval });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow').then('approval').commit();
    const run = workflow({ inputData: { orderId: 'order-1' }, runId: 'run-1' });

    await vi.waitFor(() => expect(condition).toHaveBeenCalledTimes(1));
    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { attempt: 1 } });
    await vi.waitFor(() => expect(condition).toHaveBeenCalledTimes(2));
    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { approved: true } });

    await expect(run).resolves.toMatchObject({
      status: 'success',
      result: { approved: true },
      steps: {
        approval: expect.objectContaining({
          status: 'success',
          output: { approved: true },
          suspendPayload: { reason: 'second review' },
          resumeData: { approved: true },
        }),
      },
    });
    expect(approval).toHaveBeenNthCalledWith(2, expect.objectContaining({ resumeData: { attempt: 1 } }));
    expect(approval).toHaveBeenNthCalledWith(3, expect.objectContaining({ resumeData: { approved: true } }));
  });

  it('routes resume signals by custom labels', async () => {
    const approval = vi
      .fn()
      .mockResolvedValueOnce({
        __temporalSuspension: true,
        suspendPayload: { reason: 'approval' },
        resumeLabels: { approveOrder: { stepId: 'approval' } },
      })
      .mockResolvedValueOnce({ approved: true });
    proxyActivities.mockReturnValue({ approval });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow').then('approval').commit();
    const run = workflow({ inputData: { orderId: 'order-1' }, runId: 'run-1' });

    await vi.waitFor(() => expect(condition).toHaveBeenCalledOnce());
    expect(signalHandlers.get('mastra.status')?.()).toMatchObject({
      status: 'suspended',
      resumeLabels: { approveOrder: { stepId: 'approval' } },
    });
    signalHandlers.get('mastra.resume')?.({ label: 'approveOrder', resumeData: { approved: true } });

    await expect(run).resolves.toMatchObject({
      status: 'success',
      result: { approved: true },
      steps: {
        approval: expect.objectContaining({ resumeData: { approved: true } }),
      },
    });
  });

  it('preserves resume signals per concurrently suspended step', async () => {
    const approval = vi
      .fn()
      .mockResolvedValueOnce({ __temporalSuspension: true, suspendPayload: { reason: 'approval' } })
      .mockResolvedValueOnce({ approved: true });
    const review = vi
      .fn()
      .mockResolvedValueOnce({ __temporalSuspension: true, suspendPayload: { reason: 'review' } })
      .mockResolvedValueOnce({ reviewed: true });
    proxyActivities.mockReturnValue({ approval, review });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow')
      .parallel([
        { type: 'step', step: { id: 'approval' } },
        { type: 'step', step: { id: 'review' } },
      ])
      .commit();
    const run = workflow({ inputData: { orderId: 'order-1' }, runId: 'run-1' });

    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { stale: true } });
    await vi.waitFor(() => expect(condition).toHaveBeenCalledTimes(2));
    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { approved: true } });
    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { duplicate: true } });
    signalHandlers.get('mastra.resume')?.({ step: 'review', resumeData: { reviewed: true } });

    await expect(run).resolves.toMatchObject({
      status: 'success',
      result: {
        approval: { approved: true },
        review: { reviewed: true },
      },
      steps: {
        approval: expect.objectContaining({ resumeData: { approved: true } }),
        review: expect.objectContaining({ resumeData: { reviewed: true } }),
      },
    });
    expect(approval).toHaveBeenNthCalledWith(2, expect.objectContaining({ resumeData: { approved: true } }));
    expect(review).toHaveBeenNthCalledWith(2, expect.objectContaining({ resumeData: { reviewed: true } }));
  });

  // A client waits for this status: `start()` and `resume()` return when the run is suspended.
  it('is suspended while a parallel step waits for its resume and none next to it runs', async () => {
    const suspension = { __temporalSuspension: true, suspendPayload: { reason: 'approval' } };
    const approval = vi.fn().mockResolvedValueOnce(suspension).mockResolvedValueOnce({ approved: true });
    const review = vi.fn().mockResolvedValueOnce(suspension).mockResolvedValueOnce({ reviewed: true });
    let statusWhileCheckRuns: unknown;
    const check = vi.fn(async () => {
      await vi.waitFor(() => expect(condition).toHaveBeenCalledTimes(2));
      statusWhileCheckRuns = signalHandlers.get('mastra.status')?.().status;
      return { checked: true };
    });
    proxyActivities.mockReturnValue({ approval, review, check });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow')
      .parallel([
        { type: 'step', step: { id: 'approval' } },
        { type: 'step', step: { id: 'review' } },
        { type: 'step', step: { id: 'check' } },
      ])
      .commit();
    const run = workflow({ inputData: {} });
    const status = () => signalHandlers.get('mastra.status')?.();

    await vi.waitFor(() =>
      expect(status()).toMatchObject({ status: 'suspended', suspended: [['approval'], ['review']] }),
    );
    expect(statusWhileCheckRuns).toBe('running');

    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { approved: true } });
    await vi.waitFor(() => expect(status()).toMatchObject({ steps: { approval: { status: 'success' } } }));
    await vi.waitFor(() => expect(status()).toMatchObject({ status: 'suspended', suspended: [['review']] }));

    signalHandlers.get('mastra.resume')?.({ step: 'review', resumeData: { reviewed: true } });
    await expect(run).resolves.toMatchObject({ status: 'success' });
  });

  it('is not suspended after a resumed parallel step fails', async () => {
    const suspension = { __temporalSuspension: true, suspendPayload: { reason: 'approval' } };
    const approval = vi
      .fn()
      .mockResolvedValueOnce(suspension)
      .mockRejectedValueOnce(ApplicationFailure.nonRetryable('approval failed'));
    const review = vi.fn().mockResolvedValue(suspension);
    proxyActivities.mockReturnValue({ approval, review });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow')
      .parallel([
        { type: 'step', step: { id: 'approval' } },
        { type: 'step', step: { id: 'review' } },
      ])
      .commit();
    const run = workflow({ inputData: {} });
    const status = () => signalHandlers.get('mastra.status')?.();

    await vi.waitFor(() => expect(status()).toMatchObject({ status: 'suspended' }));
    signalHandlers.get('mastra.resume')?.({ step: 'approval', resumeData: { approved: true } });

    await expect(run).rejects.toMatchObject({ message: 'approval failed' });
    expect(status()).toMatchObject({ status: 'running', steps: { approval: { status: 'failed' } } });
  });

  // A local run fails a `.parallel()` with a failed branch even when another branch suspended.
  // Waiting for every branch must not keep the run open until someone resumes the suspended one.
  it('fails a parallel run whose sibling branch is suspended without waiting for a resume', async () => {
    const approval = vi.fn().mockResolvedValue({ __temporalSuspension: true, suspendPayload: { reason: 'approval' } });
    const check = vi.fn(async () => {
      await vi.waitFor(() => expect(condition).toHaveBeenCalled());
      throw ApplicationFailure.nonRetryable('check failed');
    });
    proxyActivities.mockReturnValue({ approval, check });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('approval-workflow')
      .parallel([
        { type: 'step', step: { id: 'approval' } },
        { type: 'step', step: { id: 'check' } },
      ])
      .commit();

    await expect(workflow({ inputData: {} })).rejects.toMatchObject({
      message: 'check failed',
      details: [
        {
          steps: {
            approval: expect.objectContaining({ status: 'suspended' }),
            check: expect.objectContaining({ status: 'failed' }),
          },
        },
      ],
    });
    expect(approval).toHaveBeenCalledOnce();
  });

  it('executes mapping entries through proxy activities', async () => {
    const mappingId = 'mapping_mapped-workflow_0';
    const mapping = vi.fn(async ({ inputData, initData }) => ({
      doubled: inputData.value * 2,
      initialValue: initData.value,
    }));
    proxyActivities.mockReturnValue({ [mappingId]: mapping });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('mapped-workflow').map(mappingId).commit();
    const result = await workflow({
      inputData: { value: 21 },
      requestContext: { tenantId: 'tenant-1' },
      runId: 'run-1',
      resourceId: 'resource-1',
    });

    expect(mapping).toHaveBeenCalledWith({
      inputData: { value: 21 },
      initData: { value: 21 },
      requestContext: { tenantId: 'tenant-1' },
      runId: 'run-1',
      resourceId: 'resource-1',
      validateInputs: true,
      workflowId: 'mapped-workflow',
    });
    expect(result).toEqual({
      status: 'success',
      input: { value: 21 },
      result: { doubled: 42, initialValue: 21 },
      state: undefined,
      steps: {
        [mappingId]: succeeded({ doubled: 42, initialValue: 21 }),
      },
    });
  });

  it('propagates mapping activity failures', async () => {
    const mappingId = 'mapping_mapped-workflow_0';
    const error = new Error('mapping failed');
    proxyActivities.mockReturnValue({
      [mappingId]: vi.fn(async () => {
        throw error;
      }),
    });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('mapped-workflow').map(mappingId).commit();

    await expect(workflow({ inputData: { value: 21 } })).rejects.toBe(error);
  });

  it.each([1, 5, 0])('forwards an activity retry policy with maximumAttempts %s', async maximumAttempts => {
    const retry = {
      initialInterval: '5 seconds',
      backoffCoefficient: 2,
      maximumInterval: '5 minutes',
      maximumAttempts,
      nonRetryableErrorTypes: ['ValidationError'],
    };
    const failure = new Error('permanent failure');
    const failingStep = vi.fn().mockRejectedValue(failure);
    proxyActivities.mockReturnValue({ failing: failingStep });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('failing-workflow', { retry }).then('failing').commit();

    await expect(workflow({ inputData: {} })).rejects.toBe(failure);
    expect(proxyActivities).toHaveBeenCalledWith({ startToCloseTimeout: '1 minute', retry });
    expect(failingStep).toHaveBeenCalledTimes(1);
  });

  it('uses the configured activity timeout', async () => {
    proxyActivities.mockReturnValue({});

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('weather-workflow', { startToCloseTimeout: '5 minutes' }).commit();
    await workflow({ inputData: { city: 'SF' } });

    expect(proxyActivities).toHaveBeenCalledWith({ startToCloseTimeout: '5 minutes' });
  });

  it('gives span Activities their own time limit and finishes a run when one times out', async () => {
    const fetchWeather = vi.fn(async ({ inputData }) => inputData);
    proxyActivities.mockReturnValue({
      'fetch-weather': fetchWeather,
      'mastra.span.start': async () => {
        throw new TimeoutFailure(undefined, undefined, 'SCHEDULE_TO_CLOSE');
      },
    });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('weather-workflow', { startToCloseTimeout: '5 minutes' })
      .then('fetch-weather')
      .commit();

    await expect(workflow({ inputData: { city: 'SF' }, tracing: {} })).resolves.toMatchObject({ status: 'success' });
    expect(fetchWeather).toHaveBeenCalledTimes(1);
    expect(proxyActivities).toHaveBeenCalledWith({
      startToCloseTimeout: '10 seconds',
      scheduleToCloseTimeout: '30 seconds',
    });
  });

  it('executes child workflow entries through executeChild', async () => {
    proxyActivities.mockReturnValue({});
    executeChild.mockResolvedValue({ result: { city: 'SF', child: true } });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('weather-workflow').thenWorkflow('childWorkflow', 'child-workflow').commit();
    const result = await workflow({
      inputData: { city: 'SF' },
      requestContext: { tenantId: 'tenant-1' },
      runId: 'run-1',
      resourceId: 'resource-1',
    });

    expect(executeChild).toHaveBeenCalledWith('childWorkflow', {
      args: [
        {
          inputData: { city: 'SF' },
          requestContext: { tenantId: 'tenant-1' },
          runId: 'run-1',
          resourceId: 'resource-1',
          validateInputs: true,
          workflowId: 'weather-workflow',
        },
      ],
    });
    expect(result).toEqual({
      status: 'success',
      input: { city: 'SF' },
      result: { city: 'SF', child: true },
      state: undefined,
      steps: {
        'child-workflow': succeeded({ city: 'SF', child: true }),
      },
    });
  });

  // Regression for #31831: a child that succeeds with null/undefined used to fall through
  // `childResult?.result ?? childResult`, leaking the child's run envelope to the next parent step.
  // Every row's envelope crosses a JSON boundary first, because Temporal's default payload converter
  // removes object properties whose value is `undefined`: `null` survives, while an `undefined`
  // result reaches the parent as an absent `result` key.
  it.each([
    { name: 'null', output: null },
    { name: 'undefined', output: undefined },
    { name: 'false', output: false },
    { name: 'zero', output: 0 },
    { name: 'empty string', output: '' },
    { name: 'a plain object', output: { city: 'SF', child: true } },
    { name: 'a nested result object', output: { result: { value: 6 } } },
  ])('forwards $name child workflow output without the run envelope', async ({ output }) => {
    const receive = vi.fn(async ({ inputData }) => ({ received: inputData }));
    proxyActivities.mockReturnValue({ receive });
    const childResult = JSON.parse(
      JSON.stringify({
        status: 'success',
        input: { city: 'SF' },
        result: output,
        state: undefined,
        steps: {},
      }),
    );
    expect('result' in childResult).toBe(output !== undefined);
    executeChild.mockResolvedValue(childResult);

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent-workflow')
      .thenWorkflow('childWorkflow', 'child-workflow')
      .then('receive')
      .commit();
    const result = await workflow({ inputData: { city: 'SF' } });

    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive.mock.calls[0]?.[0]).toHaveProperty('inputData', output);

    const childStep = result.steps['child-workflow'] as { status: string; payload?: unknown; output?: unknown };
    expect(childStep.status).toBe('success');
    expect(childStep).toHaveProperty('output', output);
    expect(childStep).toHaveProperty('payload', { city: 'SF' });

    expect(result).toHaveProperty('result.received', output);
  });

  it('supports delay entries in the workflow graph', async () => {
    proxyActivities.mockReturnValue({
      'fetch-weather': vi.fn(async ({ inputData }) => inputData),
    });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('weather-workflow').then('fetch-weather').sleep(250).commit();
    await workflow({ inputData: { city: 'SF' } });

    expect(sleep).toHaveBeenCalledWith(250);
    expect(logInfo).toHaveBeenCalledWith('sleep', expect.objectContaining({ duration: 250 }));
  });

  it('executes parallel entries and merges results by step id', async () => {
    const first = vi.fn(async ({ inputData }) => ({ first: inputData.value + 1 }));
    const second = vi.fn(async ({ inputData }) => ({ second: inputData.value + 2 }));
    proxyActivities.mockReturnValue({ first, second });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parallel-workflow')
      .parallel([
        { type: 'step', step: { id: 'first' } },
        { type: 'step', step: { id: 'second' } },
      ])
      .commit();
    const result = await workflow({ inputData: { value: 1 } });

    expect(first).toHaveBeenCalledWith({
      inputData: { value: 1 },
      initData: { value: 1 },
      validateInputs: true,
      workflowId: 'parallel-workflow',
    });
    expect(second).toHaveBeenCalledWith({
      inputData: { value: 1 },
      initData: { value: 1 },
      validateInputs: true,
      workflowId: 'parallel-workflow',
    });
    expect(result).toEqual({
      status: 'success',
      input: { value: 1 },
      result: {
        first: { first: 2 },
        second: { second: 3 },
      },
      state: undefined,
      steps: {
        first: succeeded({ first: 2 }),
        second: succeeded({ second: 3 }),
      },
    });
  });

  it('executes parallel child workflow entries through executeChild', async () => {
    proxyActivities.mockReturnValue({});
    executeChild.mockResolvedValue({ result: { value: 'child-output' } });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parallel-child-workflow')
      .parallel([{ type: 'childWorkflow', workflowType: 'childWorkflow' }])
      .commit();
    const result = await workflow({ inputData: { value: 'parent-input' } });

    expect(executeChild).toHaveBeenCalledWith('childWorkflow', {
      args: [{ inputData: { value: 'parent-input' }, validateInputs: true, workflowId: 'parallel-child-workflow' }],
    });
    expect(result).toEqual({
      status: 'success',
      input: { value: 'parent-input' },
      result: {
        childWorkflow: { value: 'child-output' },
      },
      state: undefined,
      steps: {
        childWorkflow: succeeded({ value: 'child-output' }),
      },
    });
  });

  it('executes mixed parallel step and child workflow entries', async () => {
    const activity = vi.fn(async ({ inputData }) => ({ value: `${inputData.value}-activity` }));
    proxyActivities.mockReturnValue({ activity });
    executeChild.mockResolvedValue({ result: { value: 'child-output' } });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('mixed-parallel-workflow')
      .parallel([
        { type: 'step', step: { id: 'activity' } },
        { type: 'childWorkflow', workflowType: 'childWorkflow' },
      ])
      .commit();
    const result = await workflow({ inputData: { value: 'parent-input' } });

    expect(activity).toHaveBeenCalledWith({
      inputData: { value: 'parent-input' },
      initData: { value: 'parent-input' },
      validateInputs: true,
      workflowId: 'mixed-parallel-workflow',
    });
    expect(executeChild).toHaveBeenCalledWith('childWorkflow', {
      args: [{ inputData: { value: 'parent-input' }, validateInputs: true, workflowId: 'mixed-parallel-workflow' }],
    });
    expect(result).toMatchObject({
      result: {
        activity: { value: 'parent-input-activity' },
        childWorkflow: { value: 'child-output' },
      },
      steps: {
        activity: succeeded({ value: 'parent-input-activity' }),
        childWorkflow: succeeded({ value: 'child-output' }),
      },
    });
  });

  it('runs a nested workflow in a branch as a child workflow', async () => {
    const yes = vi.fn(async () => true);
    const activity = vi.fn(async ({ inputData }) => ({ value: `${inputData.value}-activity` }));
    proxyActivities.mockReturnValue({ yes, activity });
    executeChild.mockResolvedValue({ result: { value: 'child-output' } });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent')
      .branch([
        ['yes', { type: 'childWorkflow', workflowType: 'childWorkflow', id: 'child' }],
        ['yes', 'activity'],
      ])
      .commit();
    const result = await workflow({ inputData: { value: 'in' } });

    expect(executeChild).toHaveBeenCalledExactlyOnceWith('childWorkflow', {
      args: [{ inputData: { value: 'in' }, validateInputs: true, workflowId: 'parent' }],
    });
    expect(result).toMatchObject({
      result: { child: { value: 'child-output' }, activity: { value: 'in-activity' } },
      steps: { child: succeeded({ value: 'child-output' }), activity: succeeded({ value: 'in-activity' }) },
    });
  });

  it.each(['dowhile', 'dountil'] as const)('runs a nested workflow in %s as a child workflow', async loop => {
    const check = vi.fn(async ({ inputData }) => (loop === 'dowhile' ? inputData.value < 2 : inputData.value >= 2));
    proxyActivities.mockReturnValue({ check });
    executeChild.mockImplementation(async (_type, { args }) => ({ result: { value: args[0].inputData.value + 1 } }));

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const child = { type: 'childWorkflow' as const, workflowType: 'childWorkflow', id: 'child' };
    const workflow = createWorkflow('parent')[loop](child, 'check').commit();
    const result = await workflow({ inputData: { value: 0 } });

    expect(executeChild.mock.calls.map(([type, { args }]) => [type, args[0].inputData])).toEqual([
      ['childWorkflow', { value: 0 }],
      ['childWorkflow', { value: 1 }],
    ]);
    expect(result).toMatchObject({ result: { value: 2 }, steps: { child: succeeded({ value: 2 }) } });
  });

  it('runs a nested workflow in foreach as one child workflow per item', async () => {
    proxyActivities.mockReturnValue({});
    executeChild.mockImplementation(async (_type, { args }) => ({ result: args[0].inputData + 10 }));

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent')
      .foreach({ type: 'childWorkflow', workflowType: 'childWorkflow' }, { concurrency: 2 })
      .commit();
    const result = await workflow({ inputData: [1, 2, 3] });

    expect(executeChild).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ result: [11, 12, 13], steps: { childWorkflow: succeeded([11, 12, 13]) } });
  });

  it('executes foreach entries with configured concurrency', async () => {
    const map = vi.fn(async ({ inputData }) => ({ value: inputData.value + 10 }));
    proxyActivities.mockReturnValue({ map });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('foreach-workflow').foreach('map', { concurrency: 2 }).commit();
    const result = await workflow({ inputData: [{ value: 1 }, { value: 2 }, { value: 3 }] });

    expect(map).toHaveBeenCalledTimes(3);
    const initData = [{ value: 1 }, { value: 2 }, { value: 3 }];
    expect(map).toHaveBeenNthCalledWith(1, {
      inputData: { value: 1 },
      initData,
      validateInputs: true,
      workflowId: 'foreach-workflow',
    });
    expect(map).toHaveBeenNthCalledWith(2, {
      inputData: { value: 2 },
      initData,
      validateInputs: true,
      workflowId: 'foreach-workflow',
    });
    expect(map).toHaveBeenNthCalledWith(3, {
      inputData: { value: 3 },
      initData,
      validateInputs: true,
      workflowId: 'foreach-workflow',
    });
    expect(result).toMatchObject({
      result: [{ value: 11 }, { value: 12 }, { value: 13 }],
      steps: {
        map: succeeded([{ value: 11 }, { value: 12 }, { value: 13 }]),
      },
    });
  });

  it('executes foreach entries with a concurrency resolver evaluated per run', async () => {
    // Gate activity completion so we can observe how many calls run concurrently:
    // with a resolved concurrency of 2, two calls must be in flight before any finishes.
    let active = 0;
    let maxActive = 0;
    const releases: (() => void)[] = [];
    const map = vi.fn(async ({ inputData }: { inputData: { value: number } }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>(resolve => releases.push(resolve));
      active -= 1;
      return { value: inputData.value + 10 };
    });
    proxyActivities.mockReturnValue({ map });

    const resolverCalls: { inputData: unknown; initData: unknown }[] = [];
    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('foreach-resolver-workflow')
      .foreach('map', {
        concurrency: (ctx: { inputData: unknown; getInitData: () => unknown }) => {
          resolverCalls.push({ inputData: ctx.inputData, initData: ctx.getInitData() });
          return 2;
        },
      })
      .commit();
    const input = [{ value: 1 }, { value: 2 }, { value: 3 }];
    const run = workflow({ inputData: input });

    // The resolved concurrency (2) caps in-flight calls: the third only starts after a release.
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(map).toHaveBeenCalledTimes(2);
    releases.shift()!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    while (releases.length) releases.shift()!();
    const result = await run;

    expect(map).toHaveBeenCalledTimes(3);
    expect(maxActive).toBe(2);
    expect(result).toMatchObject({
      result: [{ value: 11 }, { value: 12 }, { value: 13 }],
    });
    // Resolver is invoked at execution time with the foreach input and the run's init data.
    expect(resolverCalls).toEqual([{ inputData: input, initData: input }]);
  });

  it('executes conditional entries for truthy conditions only', async () => {
    const isSmall = vi.fn(async () => true);
    const isLarge = vi.fn(async () => false);
    const smallStep = vi.fn(async ({ inputData }) => ({ path: 'small', value: inputData.value }));
    const largeStep = vi.fn(async ({ inputData }) => ({ path: 'large', value: inputData.value }));
    proxyActivities.mockReturnValue({ isSmall, isLarge, smallStep, largeStep });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('branch-workflow')
      .branch([
        ['isSmall', 'smallStep'],
        ['isLarge', 'largeStep'],
      ])
      .commit();
    const result = await workflow({ inputData: { value: 3 } });

    expect(isSmall).toHaveBeenCalledWith({
      inputData: { value: 3 },
      validateInputs: true,
      workflowId: 'branch-workflow',
    });
    expect(isLarge).toHaveBeenCalledWith({
      inputData: { value: 3 },
      validateInputs: true,
      workflowId: 'branch-workflow',
    });
    expect(smallStep).toHaveBeenCalledWith({
      inputData: { value: 3 },
      initData: { value: 3 },
      validateInputs: true,
      workflowId: 'branch-workflow',
    });
    expect(largeStep).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      result: {
        smallStep: { path: 'small', value: 3 },
      },
      steps: {
        smallStep: succeeded({ path: 'small', value: 3 }),
      },
    });
  });

  it('executes dowhile and dountil loops until their break conditions are met', async () => {
    const incrementWhile = vi.fn(async ({ inputData }) => ({ value: inputData.value + 1 }));
    const continueWhile = vi.fn(async ({ inputData }) => inputData.value < 2);
    const incrementUntil = vi.fn(async ({ inputData }) => ({ value: inputData.value + 1 }));
    const stopUntil = vi.fn(async ({ inputData }) => inputData.value >= 2);
    proxyActivities.mockReturnValue({ incrementWhile, continueWhile, incrementUntil, stopUntil });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const doWhileWorkflow = createWorkflow('dowhile-workflow').dowhile('incrementWhile', 'continueWhile').commit();
    const doUntilWorkflow = createWorkflow('dountil-workflow').dountil('incrementUntil', 'stopUntil').commit();

    await expect(doWhileWorkflow({ inputData: { value: 0 } })).resolves.toMatchObject({
      result: { value: 2 },
      steps: {
        incrementWhile: succeeded({ value: 2 }),
      },
    });
    await expect(doUntilWorkflow({ inputData: { value: 0 } })).resolves.toMatchObject({
      result: { value: 2 },
      steps: {
        incrementUntil: succeeded({ value: 2 }),
      },
    });
    expect(incrementWhile).toHaveBeenNthCalledWith(1, {
      inputData: { value: 0 },
      initData: { value: 0 },
      validateInputs: true,
      workflowId: 'dowhile-workflow',
    });
    expect(continueWhile).toHaveBeenNthCalledWith(1, {
      inputData: { value: 1 },
      validateInputs: true,
      workflowId: 'dowhile-workflow',
    });
    expect(incrementUntil).toHaveBeenNthCalledWith(1, {
      inputData: { value: 0 },
      initData: { value: 0 },
      validateInputs: true,
      workflowId: 'dountil-workflow',
    });
    expect(stopUntil).toHaveBeenNthCalledWith(1, {
      inputData: { value: 1 },
      validateInputs: true,
      workflowId: 'dountil-workflow',
    });
    expect(incrementWhile).toHaveBeenCalledTimes(2);
    expect(continueWhile).toHaveBeenCalledTimes(2);
    expect(incrementUntil).toHaveBeenCalledTimes(2);
    expect(stopUntil).toHaveBeenCalledTimes(2);
  });

  // Ids that read as a date *or* as an activity name: the ambiguity behind #31830.
  const DATE_LIKE_IDS = ['jan1', 'may1', 'march5', '2024-01-01'];

  // Regression for #31830: "jan1" parses as a date, so a deadline activity with that name was
  // never invoked. The transform now marks the identifier as an activity, and the runtime must
  // invoke it and sleep until the deadline it returns.
  it.each(DATE_LIKE_IDS)('invokes the date-like activity id %s and sleeps until its returned deadline', async name => {
    const deadline = Date.now() + 5_000;
    const activity = vi.fn(async () => new Date(deadline).toISOString());
    proxyActivities.mockReturnValue({ [name]: activity });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent').sleepUntil({ fn: name }).commit();
    const startedAt = Date.now();
    const result = await workflow({ inputData: { orderId: 'order-1' }, runId: 'run-1' });
    const finishedAt = Date.now();

    expect(result).toMatchObject({ status: 'success' });
    expect(activity).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenCalledWith({
      inputData: { orderId: 'order-1' },
      runId: 'run-1',
      validateInputs: true,
      workflowId: 'parent',
    });
    const slept = sleep.mock.calls.map(([duration]) => duration);
    expect(slept).toHaveLength(1);
    // The activity ran between `startedAt` and `finishedAt`, so the slept duration is the returned
    // deadline minus a now inside that window.
    expect(slept[0]).toBeGreaterThanOrEqual(deadline - finishedAt);
    expect(slept[0]).toBeLessThanOrEqual(deadline - startedAt);
  });

  it('still invokes a legacy bare non-date activity id', async () => {
    const lookupDeadline = vi.fn(async () => new Date(Date.now() + 5_000).toISOString());
    proxyActivities.mockReturnValue({ lookupDeadline });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent').sleepUntil('lookupDeadline').commit();
    const result = await workflow({ inputData: {} });

    expect(result).toMatchObject({ status: 'success' });
    expect(lookupDeadline).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  // The neighboring `.sleep(identifier)` path must stay on its activity branch for a date-like id.
  it('still invokes a sleep activity whose id parses as a date', async () => {
    const jan1 = vi.fn(async () => 5);
    proxyActivities.mockReturnValue({ jan1 });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent').sleep('jan1').commit();
    const result = await workflow({ inputData: {} });

    expect(result).toMatchObject({ status: 'success' });
    expect(jan1).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledWith(5);
  });

  it.each([
    ['an ISO date string', '2099-01-01T00:00:00.000Z'],
    ['a Date instance', new Date('2099-01-01T00:00:00.000Z')],
    ['a numeric timestamp', 4070908800000],
  ])('keeps %s on the direct timer path without invoking a deadline activity', async (_label, deadline) => {
    const deadlineActivity = vi.fn(async () => new Date(Date.now() + 5_000).toISOString());
    proxyActivities.mockReturnValue({ deadlineActivity });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent').sleepUntil(deadline).commit();
    const result = await workflow({ inputData: {} });

    expect(result).toMatchObject({ status: 'success' });
    expect(deadlineActivity).not.toHaveBeenCalled();
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  // Runs started before the activity fix recorded a Timer for a date-like id, so replaying them
  // with the activity would fail the Workflow Task as non-deterministic. `patched` returning false
  // stands in for those histories; `true` (the default in this file) for runs that recorded the
  // patch marker.
  it.each(DATE_LIKE_IDS)('keeps replaying pre-fix histories of the date-like id %s as a timer', async name => {
    patched.mockReturnValue(false);
    const activity = vi.fn(async () => new Date(Date.now() + 5_000).toISOString());
    proxyActivities.mockReturnValue({ [name]: activity });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent').sleepUntil({ fn: name }).commit();
    const result = await workflow({ inputData: {} });

    expect(result).toMatchObject({ status: 'success' });
    expect(patched).toHaveBeenCalledWith('mastra.sleep-until-identifier-activity');
    expect(activity).not.toHaveBeenCalled();
    // Every id here resolves to a deadline in the past, the timer the pre-fix runtime started.
    expect(sleep).toHaveBeenCalledWith(0);
  });

  // A run that recorded a trace before control-flow spans existed has none of their span Activities
  // in its history. `patched` returning false for their patch id stands in for that history.
  it('replays a traced run from before control-flow spans without their span Activities', async () => {
    patched.mockImplementation(patchId => patchId === 'mastra.tracing');
    const startSpan = vi.fn(async () => ({
      snapshot: { id: 'span-1', traceId: 'trace-1' },
      context: { traceId: 'trace-1', spanId: 'span-1' },
    }));
    const endSpan = vi.fn(async () => {});
    proxyActivities.mockReturnValue({
      pack: async () => ({}),
      ship: async () => ({}),
      'mastra.span.start': startSpan,
      'mastra.span.end': endSpan,
    });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent')
      .parallel([
        { type: 'step', step: { id: 'pack' } },
        { type: 'step', step: { id: 'ship' } },
      ])
      .sleep(10)
      .commit();

    await expect(workflow({ inputData: {}, tracing: {} })).resolves.toMatchObject({ status: 'success' });
    expect(startSpan).toHaveBeenCalledTimes(1);
    expect(endSpan).toHaveBeenCalledTimes(1);
  });

  it('invokes a non-date-like activity id without asking for a version marker', async () => {
    const lookupDeadline = vi.fn(async () => new Date(Date.now() + 5_000).toISOString());
    proxyActivities.mockReturnValue({ lookupDeadline });

    const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
    const workflow = createWorkflow('parent').sleepUntil({ fn: 'lookupDeadline' }).commit();
    const result = await workflow({ inputData: {} });

    expect(result).toMatchObject({ status: 'success' });
    expect(lookupDeadline).toHaveBeenCalledOnce();
    // Only ids that a pre-fix run could have read as a deadline need the replay-safe branch.
    expect(patched).not.toHaveBeenCalled();
  });

  // Regression for #31056: sleeps dropped their custom id and left no step record, so the live
  // `mastra.status` query showed nothing while a Timer ran and the result had no sleep step.
  describe('sleep step records', () => {
    // Parks the workflow on its next Timer until the returned release is called.
    function holdNextTimer() {
      let release!: () => void;
      const reached = vi.fn();
      sleep.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            reached();
            release = resolve;
          }),
      );
      return { reached, release: () => release() };
    }

    const status = () => signalHandlers.get('mastra.status')?.() as { status: string; steps: Record<string, unknown> };

    it.each([
      ['a literal sleep', (w: any) => w.sleep(5_000, { id: 'delay' }), {}],
      ['an activity-derived sleep', (w: any) => w.sleep('getDelay', { id: 'delay' }), { getDelay: async () => 5_000 }],
      ['a literal sleepUntil', (w: any) => w.sleepUntil(Date.now() + 60_000, { id: 'delay' }), {}],
      [
        'an activity-derived sleepUntil',
        (w: any) => w.sleepUntil({ fn: 'lookupDeadline' }, { id: 'delay' }),
        { lookupDeadline: async () => new Date(Date.now() + 60_000).toISOString() },
      ],
    ])('reports %s as waiting under its custom id, then as succeeded', async (_label, addTimer, activities) => {
      proxyActivities.mockReturnValue(activities);
      const timer = holdNextTimer();

      const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
      const workflow = addTimer(createWorkflow('parent')).commit();
      const run = workflow({ inputData: { value: 42 } });

      await vi.waitFor(() => expect(timer.reached).toHaveBeenCalledOnce());
      expect(status()).toMatchObject({
        status: 'running',
        steps: {
          delay: {
            __temporalStepResult: true,
            status: 'waiting',
            payload: { value: 42 },
            startedAt: expect.any(Number),
          },
        },
      });
      expect(Object.keys(status().steps)).toEqual(['delay']);

      timer.release();
      const result = await run;

      expect(result.result).toEqual({ value: 42 });
      expect(Object.keys(result.steps)).toEqual(['delay']);
      expect(result.steps.delay).toEqual({
        __temporalStepResult: true,
        status: 'success',
        payload: { value: 42 },
        output: { value: 42 },
        startedAt: expect.any(Number),
        endedAt: expect.any(Number),
      });
      const { startedAt, endedAt } = result.steps.delay as { startedAt: number; endedAt: number };
      expect(endedAt).toBeGreaterThanOrEqual(startedAt);
    });

    it('keeps generated ids for sleeps without a nonempty custom id, numbered as before', async () => {
      proxyActivities.mockReturnValue({});

      const { createWorkflow } = await import('./temporal-workflow-runtime.mjs');
      const workflow = createWorkflow('parent')
        .sleep(1)
        .sleep(2, { id: 'custom-sleep' })
        .sleepUntil(4070908800000, { id: '' })
        .sleepUntil(4070908800000, { id: 'custom-deadline' })
        .sleep(3)
        .commit();
      const result = await workflow({ inputData: { value: 1 } });

      expect(Object.keys(result.steps)).toEqual([
        'sleep_0',
        'custom-sleep',
        'sleepUntil_2',
        'custom-deadline',
        'sleep_4',
      ]);
      for (const step of Object.values(result.steps)) {
        expect(step).toEqual(succeeded({ value: 1 }));
      }
      expect(sleep.mock.calls.map(([duration]) => duration).slice(0, 2)).toEqual([1, 2]);
    });
  });
});
