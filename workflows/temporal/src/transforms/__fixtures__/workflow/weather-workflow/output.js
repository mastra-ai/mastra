import { defineSignal, defineQuery, patched, proxyActivities, setHandler, isCancellation, TemporalFailure, ApplicationFailure, CancellationScope, sleep, condition, log, executeChild } from '@temporalio/workflow';

const resumeSignal = defineSignal('mastra.resume');
const statusQuery = defineQuery('mastra.status');
const SLEEP_UNTIL_ACTIVITY_PATCH = 'mastra.sleep-until-identifier-activity';
const TRACING_PATCH = 'mastra.tracing';
const CONTROL_FLOW_SPANS_PATCH = 'mastra.tracing.control-flow-spans';
// The span core gives a parallel, a branch, a loop or a sleep: same type, name and attributes.
function controlFlowSpan(entry) {
  switch (entry.type) {
    case 'sleep':
      return {
        type: 'workflow_sleep',
        name: `sleep: ${entry.duration ? `${entry.duration}ms` : 'dynamic'}`,
        attributes: {
          durationMs: entry.duration,
          sleepType: entry.fn ? 'dynamic' : 'fixed',
          entryId: entry.id
        }
      };
    case 'sleepUntil':
      return {
        type: 'workflow_sleep',
        name: `sleepUntil: ${entry.date ?? 'dynamic'}`,
        attributes: {
          untilDate: entry.date,
          sleepType: entry.fn ? 'dynamic' : 'fixed',
          entryId: entry.id
        }
      };
    case 'parallel':
      return {
        type: 'workflow_parallel',
        name: `parallel: '${entry.steps.length} branches'`,
        attributes: {
          branchCount: entry.steps.length,
          parallelSteps: entry.steps.map(step => step.id ?? step.workflowType ?? step.step.id)
        }
      };
    case 'conditional':
      return {
        type: 'workflow_conditional',
        name: `conditional: '${entry.steps.length} conditions'`,
        attributes: {
          conditionCount: entry.steps.length
        }
      };
    case 'loop':
      return {
        type: 'workflow_loop',
        name: `loop: '${entry.loopType}'`,
        attributes: {
          loopType: entry.loopType
        }
      };
    case 'foreach':
      return {
        type: 'workflow_loop',
        name: `loop: 'foreach'`,
        attributes: {
          loopType: 'foreach'
        }
      };
    default:
      return undefined;
  }
}

// The step error an Activity or child Workflow put in its failure details. Failures without them
// (timeouts, Activities from an older Worker) give the innermost cause's type and message.
function readStepFailure(error) {
  let current = error;
  while (current) {
    const details = current.details?.[0];
    if (details?.error) {
      return {
        error: details.error,
        ...(details.tripwire && {
          tripwire: details.tripwire
        })
      };
    }
    if (!current.cause) {
      break;
    }
    current = current.cause;
  }
  return {
    error: {
      name: current?.type ?? current?.name ?? 'Error',
      message: current?.message ?? String(error)
    }
  };
}

// Records a step as failed, in the core StepResult shape, before its failure ends the run.
function recordFailure(stepResults, id, payload, startedAt, error) {
  stepResults[id] = {
    __temporalStepResult: true,
    status: 'failed',
    payload,
    ...readStepFailure(error),
    startedAt,
    endedAt: Date.now()
  };
}
class TemporalExecutionEngine {
  startToCloseTimeout;
  activityHandle;
  spanActivityHandle;
  resumePayloads = new Map();
  suspendedSteps = new Set();
  resumeLabels = new Map();
  currentResult;
  initData;
  initialState;
  tracing;
  // The ids of the run span, which results carry as core's do.
  trace;
  // The open span of the run. A suspension ends it, and the resume opens the next one.
  runSpan;
  suspendedSpan;
  // The start of the resumed run span, which every step resumed with it waits for.
  runSpanStart;
  controlFlowSpans;
  // The control-flow entry that runs now, with its open span. No two run at once: the steps of a
  // parallel, a branch or a loop are single steps or child runs.
  controlFlow;
  constructor(params) {
    this.startToCloseTimeout = params?.options?.startToCloseTimeout ?? '1 minute';
    this.activityHandle = proxyActivities({
      startToCloseTimeout: this.startToCloseTimeout,
      ...(params?.options?.retry !== undefined && {
        retry: params.options.retry
      })
    });
    setHandler(resumeSignal, payload => {
      const id = this.resumeTarget(payload);
      if (id !== undefined && !this.resumePayloads.has(id)) {
        this.resumePayloads.set(id, payload);
      }
    });
    setHandler(statusQuery, () => this.currentResult);
  }
  async execute(params) {
    this.initData = params.input;
    this.initialState = params.initialState;
    this.executionContext = {
      ...(params.requestContext !== undefined && {
        requestContext: params.requestContext
      }),
      ...(params.runId !== undefined && {
        runId: params.runId
      }),
      ...(params.resourceId !== undefined && {
        resourceId: params.resourceId
      }),
      ...(params.validateInputs !== undefined && {
        validateInputs: params.validateInputs
      }),
      workflowId: params.workflowId
    };
    let result = params.input;
    const stepResults = {};
    this.currentResult = {
      status: 'running',
      input: params.input,
      state: params.initialState,
      steps: stepResults
    };
    this.tracing = params.tracing;
    this.controlFlowSpans = params.controlFlowSpans;
    if (this.tracing) {
      await this.startRunSpan({
        input: params.input,
        tracingOptions: params.tracingOptions
      });
    }
    try {
      for (const entry of params.graph.steps) {
        result = await this.executeEntry(entry, result, stepResults);
      }
    } catch (error) {
      if (this.runSpan) {
        await this.failSpan(this.runSpan, error);
      }
      // An error that isn't a Temporal failure comes from Workflow code. It fails only the Workflow
      // Task, which Temporal retries, so a fixed Worker can still finish the run.
      if (isCancellation(error) || !(error instanceof TemporalFailure)) {
        throw error;
      }

      // The run still fails in Temporal. The details let start() return step records and the
      // step's own error, which a thrown ActivityFailure would lose.
      const failure = readStepFailure(error);
      throw ApplicationFailure.create({
        message: failure.error.message,
        type: failure.error.name,
        cause: error,
        details: [{
          ...failure,
          steps: stepResults,
          ...this.trace
        }]
      });
    }
    if (this.runSpan) {
      await this.endSpan(this.runSpan, {
        status: 'success',
        output: result
      });
    }
    this.currentResult = {
      status: 'success',
      input: params.input,
      result,
      state: params.initialState,
      steps: stepResults,
      ...this.trace
    };
    return this.currentResult;
  }
  resumeTarget(payload) {
    if (payload?.step !== undefined) {
      return this.suspendedSteps.has(payload.step) ? payload.step : undefined;
    }
    if (payload?.label !== undefined) {
      const labeledStep = this.resumeLabels.get(payload.label);
      return labeledStep !== undefined && this.suspendedSteps.has(labeledStep) ? labeledStep : undefined;
    }
    return this.suspendedSteps.size === 1 ? [...this.suspendedSteps][0] : undefined;
  }

  // Spans are made by Activities, so replay makes none. Callers await these methods only when the
  // run records a trace: an extra await in a run without one changes the order of its commands,
  // and its history from before tracing no longer replays.
  //
  // A span Activity runs outside the run's cancellation scope, so a cancelled run still ends the
  // spans it started. One that fails leaves the run without that span and never fails the run.
  // It does not take the timeout and retries of the steps: its own short window limits how long a
  // Worker that cannot run it, such as one from before the upgrade, holds the run or its cancellation.
  async spanActivity(name, params) {
    this.spanActivityHandle ??= proxyActivities({
      startToCloseTimeout: '10 seconds',
      scheduleToCloseTimeout: '30 seconds'
    });
    try {
      return await CancellationScope.nonCancellable(() => this.spanActivityHandle[name]({
        ...this.executionContext,
        ...params
      }));
    } catch {
      return undefined;
    }
  }
  async startRunSpan(params) {
    this.runSpan = await this.startSpan({
      tracing: this.tracing,
      ...params
    });
    if (this.runSpan?.snapshot) {
      this.trace = {
        traceId: this.runSpan.snapshot.traceId,
        spanId: this.runSpan.snapshot.id
      };
    } else if (this.trace) {
      // A resume whose span did not start keeps the trace, but has no span of its own to name.
      this.trace = {
        traceId: this.trace.traceId
      };
    }
    // A resume inside a control-flow entry opens the entry's next span under the resumed run span.
    if (this.controlFlow && this.runSpan) {
      await this.startControlFlowSpan();
    }
  }
  async startControlFlowSpan() {
    const {
      span,
      input
    } = this.controlFlow;
    this.controlFlow.open = await this.startSpan({
      ...this.under(this.runSpan, span),
      input
    });
  }

  // Steps go under the open control-flow span, as in core.
  get parentSpan() {
    return this.controlFlow?.open ?? this.runSpan;
  }
  async inControlFlowSpan(span, input, run) {
    // A sleep span has no input and no output, as in core.
    const hasData = span.type !== 'workflow_sleep';
    this.controlFlow = {
      span,
      input: hasData ? input : undefined
    };
    await this.startControlFlowSpan();
    try {
      const output = await run();
      if (this.controlFlow.open) {
        await this.endSpan(this.controlFlow.open, {
          status: 'success',
          ...(hasData && {
            output
          })
        });
      }
      return output;
    } catch (error) {
      if (this.controlFlow.open) {
        await this.failSpan(this.controlFlow.open, error);
      }
      throw error;
    } finally {
      this.controlFlow = undefined;
    }
  }
  async startSpan(params) {
    // An unsampled trace has no spans, so nothing under it asks the Worker for one.
    if (params.tracing.parent?.sampled === false) {
      return {
        context: params.tracing.parent
      };
    }
    return this.spanActivity('mastra.span.start', params);
  }
  async endSpan(span, result) {
    if (span.snapshot) {
      await this.spanActivity('mastra.span.end', {
        snapshot: span.snapshot,
        ...result
      });
    }
  }

  // The resume of a suspended step starts the next run span.
  async suspendRunSpan() {
    const span = this.runSpan;
    const controlFlowSpan = this.controlFlow?.open;
    this.suspendedSpan = span;
    this.runSpan = undefined;
    this.runSpanStart = undefined;
    if (controlFlowSpan) {
      this.controlFlow.open = undefined;
      await this.endSpan(controlFlowSpan, {
        status: 'suspended'
      });
    }
    await this.endSpan(span, {
      status: 'suspended'
    });
  }

  // An error from Workflow code ends no span: Temporal retries the Workflow Task.
  async failSpan(span, error) {
    if (isCancellation(error)) {
      await this.endSpan(span, {
        status: 'canceled'
      });
    } else if (error instanceof TemporalFailure) {
      const failure = readStepFailure(error);
      await this.endSpan(span, {
        status: failure.tripwire ? 'tripwire' : 'failed',
        ...failure
      });
    }
  }

  // What a step or a child run needs to put its span under `span`. The Worker rebuilds `span` from
  // its snapshot to start the new span as its child. The snapshot leaves out the span's data, which
  // can be large and would go into the history of every Activity.
  // `spanOptions` asks for a span that is not a step span.
  under(span, spanOptions) {
    if (!span) {
      return undefined;
    }
    const {
      input,
      output,
      attributes,
      ...parentSnapshot
    } = span.snapshot ?? {};
    return {
      tracing: {
        ...this.tracing,
        parent: span.context,
        parentSnapshot: span.snapshot && parentSnapshot,
        ...(spanOptions && {
          span: spanOptions
        })
      }
    };
  }

  // Records a sleep as waiting while its Timer runs and as succeeded with its input as output
  // after, as core does. Only the step records change, never the scheduled Timer.
  async waitTimer(stepResults, id, payload, duration) {
    const startedAt = Date.now();
    stepResults[id] = {
      __temporalStepResult: true,
      status: 'waiting',
      payload,
      startedAt
    };
    await sleep(duration);
    stepResults[id] = {
      __temporalStepResult: true,
      status: 'success',
      payload,
      output: payload,
      startedAt,
      endedAt: Date.now()
    };
    return payload;
  }

  // The run is suspended when a step waits for its resume and no parallel step next to it still
  // runs or has failed. A client that waits for the run reads this status.
  reportStatus(stepResults, group) {
    const suspended = group?.running > 0 || group?.failed ? [] : [...this.suspendedSteps];
    this.currentResult = {
      status: suspended.length > 0 ? 'suspended' : 'running',
      input: this.initData,
      state: this.initialState,
      steps: stepResults,
      ...(suspended.length > 0 && {
        suspended: suspended.map(id => [id]),
        suspendPayload: Object.fromEntries(suspended.map(id => [id, stepResults[id].suspendPayload])),
        resumeLabels: Object.fromEntries([...this.resumeLabels].map(([label, stepId]) => [label, {
          stepId
        }])),
        ...this.trace
      })
    };
  }

  // Record steps in the core StepResult shape ({ status, payload, output, startedAt, endedAt }).
  async recordStep(stepResults, id, payload, run, group) {
    const startedAt = Date.now();
    const attempt = async resumeData => {
      try {
        return await run(resumeData);
      } catch (error) {
        recordFailure(stepResults, id, payload, startedAt, error);
        throw error;
      }
    };
    let output = await attempt();
    let suspendPayload;
    let resumeData;
    let tracingOptions;
    while (output?.__temporalSuspension === true) {
      suspendPayload = output.suspendPayload;
      stepResults[id] = {
        __temporalStepResult: true,
        status: 'suspended',
        payload,
        suspendPayload,
        suspendedAt: Date.now()
      };
      for (const [label, target] of Object.entries(output.resumeLabels ?? {})) {
        if (target?.stepId === id) {
          this.resumeLabels.set(label, id);
        }
      }
      this.suspendedSteps.add(id);
      if (group) {
        group.running--;
      }
      this.reportStatus(stepResults, group);
      try {
        // The run is suspended only when nothing in it still runs. A sibling branch that still runs
        // keeps the run span open, so its failure still fails the run span.
        if (this.runSpan?.snapshot && group?.running > 0) {
          await condition(() => this.resumePayloads.has(id) || group.failed || group.running === 0);
        }
        if (this.runSpan?.snapshot && !this.resumePayloads.has(id) && !group?.failed) {
          // The run reports the suspension and takes resumes while its span exports.
          await this.suspendRunSpan();
        }
        await condition(() => this.resumePayloads.has(id) || group?.failed === true);
        // A failed sibling branch ends the run, so the step stays suspended in the records.
        if (!this.resumePayloads.has(id)) {
          return output;
        }
        resumeData = this.resumePayloads.get(id)?.resumeData;
        tracingOptions = this.resumePayloads.get(id)?.tracingOptions;
        this.resumePayloads.delete(id);
      } finally {
        this.suspendedSteps.delete(id);
        if (group) {
          group.running++;
        }
        for (const [label, stepId] of this.resumeLabels.entries()) {
          if (stepId === id) {
            this.resumeLabels.delete(label);
          }
        }
      }
      this.reportStatus(stepResults, group);
      if (this.suspendedSpan) {
        const suspendedSpan = this.suspendedSpan;
        this.suspendedSpan = undefined;
        this.runSpanStart = this.startRunSpan({
          input: resumeData,
          resumeFrom: suspendedSpan.context,
          tracingOptions
        }).then(() => {
          // A resumed span that did not start leaves the next resume to try again.
          if (!this.runSpan) {
            this.suspendedSpan = suspendedSpan;
          }
        });
      }
      if (this.runSpanStart) {
        await this.runSpanStart;
      }
      output = await attempt(resumeData);
    }
    stepResults[id] = {
      __temporalStepResult: true,
      status: 'success',
      payload,
      output,
      ...(suspendPayload !== undefined && {
        suspendPayload
      }),
      ...(resumeData !== undefined && {
        resumeData
      }),
      startedAt,
      endedAt: Date.now()
    };
    this.reportStatus(stepResults, group);
    return output;
  }

  // A condition is an Activity the app registers itself, so its span starts and ends in two more.
  evaluate(conditionId, inputData, name, conditionIndex) {
    const run = () => this.activityHandle[conditionId](this.activityParams(inputData));
    const parent = this.under(this.controlFlow?.open, {
      type: 'workflow_conditional_eval',
      name,
      attributes: {
        conditionIndex
      }
    });
    return parent ? this.evaluateInSpan(parent, inputData, run) : run();
  }
  async evaluateInSpan(parent, inputData, run) {
    const span = await this.startSpan({
      ...parent,
      input: inputData
    });
    try {
      const output = await run();
      if (span) {
        await this.endSpan(span, {
          status: 'success',
          output
        });
      }
      return output;
    } catch (error) {
      if (span) {
        await this.failSpan(span, error);
      }
      throw error;
    }
  }
  activityParams(inputData, extra = {}) {
    return {
      inputData,
      ...extra,
      ...this.executionContext
    };
  }

  // A run without control-flow spans goes straight to the entry: one more await changes the order
  // of its commands.
  executeEntry(entry, inputData, stepResults, group) {
    const run = () => this.runEntry(entry, inputData, stepResults, group);
    const span = this.controlFlowSpans && this.runSpan && controlFlowSpan(entry);
    return span ? this.inControlFlowSpan(span, inputData, run) : run();
  }
  async runEntry(entry, inputData, stepResults, group) {
    switch (entry.type) {
      case 'step':
        {
          log.info('step', {
            stepId: entry.step.id
          });
          return this.recordStep(stepResults, entry.step.id, inputData, resumeData => this.activityHandle[entry.step.id](this.activityParams(inputData, {
            initData: this.initData,
            ...(resumeData !== undefined && {
              resumeData
            }),
            ...this.under(this.parentSpan)
          })), group);
        }
      case 'childWorkflow':
        {
          log.info('childWorkflow', {
            workflowType: entry.workflowType
          });
          const id = entry.id ?? entry.workflowType;
          return this.recordStep(stepResults, id, inputData, async () => {
            const parent = this.under(this.parentSpan);
            // The child run outlasts any one Activity, so its step span starts and ends in two.
            const span = parent && (await this.startSpan({
              ...parent,
              stepId: id,
              input: inputData
            }));
            let childResult;
            try {
              childResult = await executeChild(entry.workflowType, {
                args: [{
                  inputData,
                  ...this.executionContext,
                  ...this.under(span)
                }]
              });
            } catch (error) {
              if (span) {
                await this.failSpan(span, error);
              }
              throw error;
            }
            const shouldUnwrapChildResult = childResult !== null && typeof childResult === 'object' && ('result' in childResult || childResult.status === 'success' && 'steps' in childResult);
            const output = shouldUnwrapChildResult ? childResult.result : childResult;
            if (span) {
              await this.endSpan(span, {
                status: 'success',
                output
              });
            }
            return output;
          });
        }
      case 'mapping':
        {
          log.info('mapping', {
            mappingId: entry.id
          });
          return this.recordStep(stepResults, entry.id, inputData, () => this.activityHandle[entry.id](this.activityParams(inputData, {
            initData: this.initData,
            ...this.under(this.runSpan)
          })));
        }
      case 'sleep':
        {
          const duration = entry.duration ?? (entry.fn ? await this.activityHandle[entry.fn](this.activityParams(inputData)) : 0);
          log.info('sleep', {
            id: entry.id,
            duration
          });
          return this.waitTimer(stepResults, entry.id, inputData, duration);
        }
      case 'sleepUntil':
        {
          let date;
          if (entry.date != null) {
            date = new Date(entry.date);
          } else if (entry.fn && entry.legacyDate != null && !patched(SLEEP_UNTIL_ACTIVITY_PATCH)) {
            // Replaying a run recorded before the fix: that run started a Timer for this date-like
            // identifier name, so scheduling the activity here would fail the Workflow Task as
            // non-deterministic. `legacyDate` is the deadline that same name used to resolve to.
            date = new Date(entry.legacyDate);
          } else if (entry.fn) {
            date = new Date(await this.activityHandle[entry.fn](this.activityParams(inputData)));
          } else {
            date = new Date();
          }
          log.info('sleepUntil', {
            id: entry.id,
            date: date.toISOString()
          });
          const duration = Math.max(0, date.getTime() - Date.now());
          return this.waitTimer(stepResults, entry.id, inputData, duration);
        }
      case 'parallel':
        {
          const entryId = parallelEntry => parallelEntry.type === 'childWorkflow' ? parallelEntry.workflowType : parallelEntry.step.id;
          log.info('parallel', {
            steps: entry.steps.map(entryId)
          });
          // Waits for every branch, as a local run does, so a failed run keeps the others' records.
          // A failed branch also ends the wait of a suspended one, which would otherwise keep the run
          // open until a resume. The flag is per group so a later parallel starts clean. `running`
          // counts the branches that neither ended nor wait for a resume.
          const group = {
            failed: false,
            running: entry.steps.length
          };
          const settled = await Promise.allSettled(entry.steps.map(step => this.executeEntry(step, inputData, stepResults, group).then(output => {
            group.running--;
            this.reportStatus(stepResults, group);
            // The last running branch ended while another waits for its resume.
            if (this.runSpan?.snapshot && group.running === 0 && this.suspendedSteps.size > 0) {
              return this.suspendRunSpan().then(() => output);
            }
            return output;
          }, error => {
            group.running--;
            group.failed = true;
            throw error;
          })));
          const failures = settled.filter(outcome => outcome.status === 'rejected');
          // Same order as in execute(), whatever the branch order: a cancelled run ends Canceled, and
          // an error from Workflow code wins so Temporal retries the Workflow Task.
          const rejected = failures.find(outcome => isCancellation(outcome.reason)) ?? failures.find(outcome => !(outcome.reason instanceof TemporalFailure)) ?? failures[0];
          if (rejected) {
            throw rejected.reason;
          }
          const out = {};
          entry.steps.forEach((step, i) => {
            out[entryId(step)] = settled[i].value;
          });
          return out;
        }
      case 'conditional':
        {
          log.info('conditional', {
            conditions: entry.serializedConditions.map(condition => condition.id)
          });
          const evaluate = () => entry.serializedConditions.map((condition, conditionIndex) => this.evaluate(condition.id, inputData, `condition '${conditionIndex}'`, conditionIndex));
          let condResults;
          if (this.controlFlow?.open) {
            // A failed condition cancels the others: the run fails at once, and their spans end before it does.
            const scope = new CancellationScope();
            const evaluations = [];
            try {
              condResults = await scope.run(() => {
                evaluations.push(...evaluate());
                return Promise.all(evaluations);
              });
            } catch (error) {
              scope.cancel();
              await Promise.allSettled(evaluations);
              throw error;
            }
          } else {
            condResults = await Promise.all(evaluate());
          }
          const out = {};
          for (let i = 0; i < entry.steps.length; i++) {
            if (condResults[i]) {
              const stepId = entry.steps[i].step.id;
              out[stepId] = await this.recordStep(stepResults, stepId, inputData, resumeData => this.activityHandle[stepId](this.activityParams(inputData, {
                initData: this.initData,
                ...(resumeData !== undefined && {
                  resumeData
                }),
                ...this.under(this.parentSpan)
              })));
            }
          }
          return out;
        }
      case 'loop':
        {
          log.info('loop', {
            step: entry.step.id,
            loopType: entry.loopType
          });
          let current = inputData;
          let iteration = 0;
          while (true) {
            const payload = current;
            current = await this.recordStep(stepResults, entry.step.id, payload, resumeData => this.activityHandle[entry.step.id](this.activityParams(payload, {
              initData: this.initData,
              ...(resumeData !== undefined && {
                resumeData
              }),
              ...this.under(this.parentSpan)
            })));
            const shouldContinue = Boolean(await this.evaluate(entry.serializedCondition.id, current, `condition: '${entry.loopType}'`, iteration++));
            if (entry.loopType === 'dowhile' ? !shouldContinue : shouldContinue) {
              break;
            }
          }
          return current;
        }
      case 'foreach':
        {
          const items = Array.isArray(inputData) ? inputData : [];
          // Concurrency may be a resolver function evaluated per run.
          const configured = typeof entry.opts.concurrency === 'function' ? entry.opts.concurrency({
            inputData,
            getInitData: () => this.initData
          }) : entry.opts.concurrency ?? 1;
          const concurrency = Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : 1;
          log.info('foreach', {
            step: entry.step.id,
            concurrency
          });
          const startedAt = Date.now();
          const results = new Array(items.length);
          let index = 0;
          // An item that starts after another item fails still goes under the foreach span.
          const parent = this.under(this.parentSpan);
          const workers = Array.from({
            length: Math.min(concurrency, items.length)
          }, async () => {
            while (true) {
              const i = index++;
              if (i >= items.length) {
                break;
              }
              results[i] = await this.activityHandle[entry.step.id](this.activityParams(items[i], {
                initData: this.initData,
                ...parent
              }));
            }
          });
          try {
            await Promise.all(workers);
          } catch (error) {
            recordFailure(stepResults, entry.step.id, inputData, startedAt, error);
            throw error;
          }
          stepResults[entry.step.id] = {
            __temporalStepResult: true,
            status: 'success',
            payload: inputData,
            output: results,
            startedAt,
            endedAt: Date.now()
          };
          return results;
        }
      default:
        return inputData;
    }
  }
}
function createWorkflow(workflowId, options) {
  const stepFlow = [];
  let autoId = 0;
  const nextId = prefix => `${prefix}_${autoId++}`;
  // A nonempty custom id wins, as in core; the generated id is still taken so later ids keep their numbers.
  const timerId = (prefix, timerOptions) => {
    const generated = nextId(prefix);
    return typeof timerOptions?.id === 'string' && timerOptions.id !== '' ? timerOptions.id : generated;
  };
  const workflow = async startArgs => {
    const engine = new TemporalExecutionEngine({
      options
    });
    const tracing = startArgs?.tracing && patched(TRACING_PATCH) ? startArgs.tracing : undefined;
    return engine.execute({
      workflowId,
      runId: startArgs?.runId,
      resourceId: startArgs?.resourceId,
      requestContext: startArgs?.requestContext,
      // A child Workflow gets its parent's setting in startArgs, as nested workflows do in Mastra.
      validateInputs: startArgs?.validateInputs ?? options?.validateInputs ?? true,
      // Each workflow of the run uses its own tracing policy, as in Mastra. A client that sends no
      // policies predates them, and every workflow keeps the policy of the one that started the run.
      tracing: tracing?.tracingPolicies ? {
        ...tracing,
        tracingPolicy: tracing.tracingPolicies[workflowId]
      } : tracing,
      controlFlowSpans: tracing !== undefined && patched(CONTROL_FLOW_SPANS_PATCH),
      tracingOptions: startArgs?.tracingOptions,
      graph: {
        id: workflowId,
        steps: stepFlow
      },
      input: startArgs?.inputData,
      initialState: startArgs?.initialState
    });
  };
  return Object.assign(workflow, {
    then(stepId) {
      stepFlow.push({
        type: 'step',
        step: {
          id: stepId
        }
      });
      return workflow;
    },
    thenWorkflow(workflowType, id) {
      stepFlow.push({
        type: 'childWorkflow',
        workflowType,
        id
      });
      return workflow;
    },
    map(mappingId) {
      stepFlow.push({
        type: 'mapping',
        id: mappingId
      });
      return workflow;
    },
    sleep(durationOrFnId, timerOptions) {
      const id = timerId('sleep', timerOptions);
      if (typeof durationOrFnId === 'number') {
        stepFlow.push({
          type: 'sleep',
          id,
          duration: durationOrFnId
        });
      } else {
        stepFlow.push({
          type: 'sleep',
          id,
          fn: durationOrFnId
        });
      }
      return workflow;
    },
    sleepUntil(dateOrFnId, timerOptions) {
      const id = timerId('sleepUntil', timerOptions);
      if (dateOrFnId && typeof dateOrFnId === 'object' && typeof dateOrFnId.fn === 'string') {
        // Transform-emitted `{ fn }` wrapper: the identifier is always a deadline activity, even when
        // its name parses as a date (e.g. "jan1"), which the string branch below would misread.
        // Runs recorded before that fix read such a name as a literal deadline, so carry the
        // deadline it used to resolve to for the replay-safe fallback in executeEntry.
        const name = dateOrFnId.fn;
        stepFlow.push({
          type: 'sleepUntil',
          id,
          fn: name,
          ...(isNaN(Date.parse(name)) ? {} : {
            legacyDate: new Date(name).toISOString()
          })
        });
      } else if (dateOrFnId instanceof Date) {
        stepFlow.push({
          type: 'sleepUntil',
          id,
          date: dateOrFnId.toISOString()
        });
      } else if (typeof dateOrFnId === 'number' || typeof dateOrFnId === 'string' && !isNaN(Date.parse(dateOrFnId))) {
        stepFlow.push({
          type: 'sleepUntil',
          id,
          date: new Date(dateOrFnId).toISOString()
        });
      } else {
        stepFlow.push({
          type: 'sleepUntil',
          id,
          fn: dateOrFnId
        });
      }
      return workflow;
    },
    parallel(entries) {
      stepFlow.push({
        type: 'parallel',
        steps: entries
      });
      return workflow;
    },
    branch(pairs) {
      stepFlow.push({
        type: 'conditional',
        serializedConditions: pairs.map(pair => ({
          id: pair[0]
        })),
        steps: pairs.map(pair => ({
          type: 'step',
          step: {
            id: pair[1]
          }
        }))
      });
      return workflow;
    },
    dowhile(stepId, condId) {
      stepFlow.push({
        type: 'loop',
        step: {
          id: stepId
        },
        serializedCondition: {
          id: condId
        },
        loopType: 'dowhile'
      });
      return workflow;
    },
    dountil(stepId, condId) {
      stepFlow.push({
        type: 'loop',
        step: {
          id: stepId
        },
        serializedCondition: {
          id: condId
        },
        loopType: 'dountil'
      });
      return workflow;
    },
    foreach(stepId, opts) {
      stepFlow.push({
        type: 'foreach',
        step: {
          id: stepId
        },
        opts: {
          concurrency: opts?.concurrency ?? 1
        }
      });
      return workflow;
    },
    commit() {
      return workflow;
    }
  });
}
const weatherWorkflow = args => {
  return createWorkflow('weather-workflow').then("fetch-weather").then("plan-activities").sleep(3000).then("plan-activities")(args);
};

export { weatherWorkflow };