import EventEmitter from 'node:events';
import { ReadableStream, WritableStream } from 'node:stream/web';
import type { ReadableStreamGetReaderOptions, ReadableWritablePair, StreamPipeOptions } from 'node:stream/web';
import type { LanguageModelUsage } from '@internal/ai-sdk-v5';
import type { WorkflowResult, WorkflowRunStatus } from '../workflows';
import { DelayedPromise } from './aisdk/v5/compat';
import type { MastraBaseStream } from './base/base';
import { consumeStream } from './base/consume-stream';
import { ChunkFrom } from './types';
import type { StepTripwireData, WorkflowRunOutputChunk, WorkflowStreamEvent } from './types';

type AggregatedLanguageModelUsage = Omit<LanguageModelUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'> & {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  totalTokens: number | undefined;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
};

const primaryUsageKeys = ['inputTokens', 'outputTokens', 'totalTokens'] as const;

export class WorkflowRunOutput<
  TResult extends WorkflowResult<any, any, any, any, 1 | 2> = WorkflowResult<any, any, any, any>,
> implements MastraBaseStream<WorkflowRunOutputChunk> {
  #status: WorkflowRunStatus = 'running';
  #tripwireData: StepTripwireData | undefined;
  #usageCount: AggregatedLanguageModelUsage = {
    inputTokens: undefined,
    outputTokens: undefined,
    totalTokens: undefined,
  };
  #usageCountMissing = new Set<(typeof primaryUsageKeys)[number]>();
  #consumptionStarted = false;
  #baseStream: ReadableStream<WorkflowRunOutputChunk>;
  #emitter = new EventEmitter();
  #bufferedChunks: WorkflowRunOutputChunk[] = [];

  #streamFinished = false;

  #streamError: Error | undefined;

  #finalWorkflowResult: unknown;

  #delayedPromises = {
    usage: new DelayedPromise<LanguageModelUsage>(),
    result: new DelayedPromise<TResult>(),
  };

  /**
   * Unique identifier for this workflow run
   */
  public runId: string;
  /**
   * Unique identifier for this workflow
   */
  public workflowId: string;

  constructor({
    runId,
    workflowId,
    stream,
  }: {
    runId: string;
    workflowId: string;
    stream: ReadableStream<WorkflowRunOutputChunk>;
  }) {
    const self = this;
    this.runId = runId;
    this.workflowId = workflowId;

    this.#baseStream = stream;
    stream
      .pipeTo(
        new WritableStream({
          start() {
            const chunk: WorkflowStreamEvent = {
              type: 'workflow-start',
              runId: self.runId,
              from: ChunkFrom.WORKFLOW,
              payload: {
                workflowId: self.workflowId,
              },
            } as WorkflowStreamEvent;

            self.#bufferedChunks.push(chunk);
            self.#emitter.emit('chunk', chunk);
          },
          write(chunk) {
            if (chunk.type !== 'workflow-step-finish') {
              self.#bufferedChunks.push(chunk);
              self.#emitter.emit('chunk', chunk);
            }

            if (chunk.type === 'workflow-step-output') {
              if ('output' in chunk.payload && chunk.payload.output) {
                const output = chunk.payload.output;
                if (output.type === 'finish') {
                  if (output.payload && 'usage' in output.payload && output.payload.usage) {
                    self.#updateUsageCount(output.payload.usage);
                  } else if (output.payload && 'output' in output.payload && output.payload.output) {
                    const outputPayload = output.payload.output;
                    if ('usage' in outputPayload && outputPayload.usage) {
                      self.#updateUsageCount(outputPayload.usage);
                    }
                  }
                }
              }
            } else if (chunk.type === 'workflow-canceled') {
              self.#status = 'canceled';
            } else if (chunk.type === 'workflow-step-suspended') {
              self.#status = 'suspended';
            } else if (chunk.type === 'workflow-step-result' && chunk.payload.status === 'failed') {
              // Check if the failure was due to a tripwire
              if (chunk.payload.tripwire) {
                self.#status = 'tripwire';
                self.#tripwireData = chunk.payload.tripwire;
              } else {
                self.#status = 'failed';
              }
            } else if (chunk.type === 'workflow-paused') {
              self.#status = 'paused';
            }
          },
          close() {
            if (self.#status === 'running') {
              self.#status = 'success';
            }

            self.#emitter.emit('chunk', {
              type: 'workflow-finish',
              runId: self.runId,
              from: ChunkFrom.WORKFLOW,
              payload: {
                workflowStatus: self.#status,
                metadata: self.#streamError
                  ? {
                      error: self.#streamError,
                      errorMessage: self.#streamError?.message,
                    }
                  : {},
                output: {
                  usage: self.#usageCount,
                },
                ...(self.#status === 'success' && self.#finalWorkflowResult !== undefined
                  ? { finalWorkflowResult: self.#finalWorkflowResult }
                  : {}),
                // Include tripwire data when status is 'tripwire'
                ...(self.#status === 'tripwire' && self.#tripwireData ? { tripwire: self.#tripwireData } : {}),
              },
            });

            self.#delayedPromises.usage.resolve(self.#usageCount);

            Object.entries(self.#delayedPromises).forEach(([key, promise]) => {
              if (promise.status.type === 'pending') {
                promise.reject(new Error(`promise '${key}' was not resolved or rejected when stream finished`));
              }
            });

            self.#streamFinished = true;
            self.#emitter.emit('finish');
          },
        }),
      )
      .catch(reason => {
        self.#finalizeWithError(reason);
      });
  }

  #getDelayedPromise<T>(promise: DelayedPromise<T>): Promise<T> {
    if (!this.#consumptionStarted) {
      void this.consumeStream();
    }
    return promise.promise;
  }

  #updateUsageCount(
    usage:
      | {
          inputTokens?: `${number}` | number;
          outputTokens?: `${number}` | number;
          totalTokens?: `${number}` | number;
          reasoningTokens?: `${number}` | number;
          cachedInputTokens?: `${number}` | number;
          cacheCreationInputTokens?: `${number}` | number;
        }
      | {
          promptTokens?: `${number}` | number;
          completionTokens?: `${number}` | number;
          totalTokens?: `${number}` | number;
          reasoningTokens?: `${number}` | number;
          cachedInputTokens?: `${number}` | number;
          cacheCreationInputTokens?: `${number}` | number;
        },
  ) {
    const primaryUsage = {
      inputTokens:
        'inputTokens' in usage ? usage.inputTokens : 'promptTokens' in usage ? usage.promptTokens : undefined,
      outputTokens:
        'outputTokens' in usage ? usage.outputTokens : 'completionTokens' in usage ? usage.completionTokens : undefined,
      totalTokens: usage.totalTokens,
    };

    for (const key of primaryUsageKeys) {
      const value = primaryUsage[key] === undefined ? undefined : Number(primaryUsage[key]);
      if (value === undefined) {
        this.#usageCountMissing.add(key);
        this.#usageCount[key] = undefined;
      } else if (!this.#usageCountMissing.has(key)) {
        this.#usageCount[key] = (this.#usageCount[key] ?? 0) + value;
      }
    }

    for (const key of ['reasoningTokens', 'cachedInputTokens', 'cacheCreationInputTokens'] as const) {
      const value = usage[key] === undefined ? undefined : Number(usage[key]);
      if (value !== undefined) {
        this.#usageCount[key] = (this.#usageCount[key] ?? 0) + value;
      }
    }
  }

  /**
   * Finalize the run when the underlying stream pipeline rejects.
   *
   * When `pipeTo` rejects, the WritableStream's `close()` never runs, so without
   * this the terminal `workflow-finish` event would never fire, the delayed
   * `result`/`usage` promises would never settle, and every `fullStream` consumer
   * would hang forever. Mirror the `close()` path but mark the run as failed.
   */
  #finalizeWithError(reason: unknown) {
    // A clean close already finalized the run; nothing to do.
    if (this.#streamFinished) {
      return;
    }

    const error = reason instanceof Error ? reason : new Error(String(reason));
    this.#streamError = error;
    // The run terminated because the stream pipeline rejected, so it failed —
    // overwrite any earlier non-terminal status (paused/suspended/canceled/tripwire)
    // so downstream consumers always see a failed terminal status.
    this.#status = 'failed';

    // Emit a terminal finish so fullStream consumers stop waiting and close.
    this.#emitter.emit('chunk', {
      type: 'workflow-finish',
      runId: this.runId,
      from: ChunkFrom.WORKFLOW,
      payload: {
        workflowStatus: this.#status,
        metadata: {
          error: this.#streamError,
          errorMessage: this.#streamError.message,
        },
        output: {
          usage: this.#usageCount,
        },
      },
    });

    // Reject any still-pending delayed promises so result/usage callers see the
    // error instead of awaiting forever.
    Object.entries(this.#delayedPromises).forEach(([_key, promise]) => {
      if (promise.status.type === 'pending') {
        promise.reject(error);
      }
    });

    this.#streamFinished = true;
    this.#emitter.emit('finish');

    console.error('[WorkflowRunOutput] workflow stream pipeline error', error);
  }

  /**
   * @internal
   */
  updateResults(results: TResult) {
    if (results.status === 'success') {
      this.#finalWorkflowResult = results.result;
    }
    this.#delayedPromises.result.resolve(results);
  }

  /**
   * @internal
   */
  rejectResults(error: Error) {
    this.#delayedPromises.result.reject(error);
    this.#status = 'failed';
    this.#streamError = error;
  }

  /**
   * @internal
   */
  resume(stream: ReadableStream<WorkflowRunOutputChunk>) {
    this.#baseStream = stream;
    this.#streamFinished = false;
    this.#consumptionStarted = false;
    this.#status = 'running';
    this.#delayedPromises = {
      usage: new DelayedPromise<LanguageModelUsage>(),
      result: new DelayedPromise<TResult>(),
    };

    const self = this;
    stream
      .pipeTo(
        new WritableStream({
          start() {
            const chunk: WorkflowStreamEvent = {
              type: 'workflow-start',
              runId: self.runId,
              from: ChunkFrom.WORKFLOW,
              payload: {
                workflowId: self.workflowId,
              },
            } as WorkflowStreamEvent;

            self.#bufferedChunks.push(chunk);
            self.#emitter.emit('chunk', chunk);
          },
          write(chunk) {
            if (chunk.type !== 'workflow-step-finish') {
              self.#bufferedChunks.push(chunk);
              self.#emitter.emit('chunk', chunk);
            }

            if (chunk.type === 'workflow-step-output') {
              if ('output' in chunk.payload && chunk.payload.output) {
                const output = chunk.payload.output;
                if (output.type === 'finish') {
                  if (output.payload && 'usage' in output.payload && output.payload.usage) {
                    self.#updateUsageCount(output.payload.usage);
                  } else if (output.payload && 'output' in output.payload && output.payload.output) {
                    const outputPayload = output.payload.output;
                    if ('usage' in outputPayload && outputPayload.usage) {
                      self.#updateUsageCount(outputPayload.usage);
                    }
                  }
                }
              }
            } else if (chunk.type === 'workflow-canceled') {
              self.#status = 'canceled';
            } else if (chunk.type === 'workflow-step-suspended') {
              self.#status = 'suspended';
            } else if (chunk.type === 'workflow-step-result' && chunk.payload.status === 'failed') {
              // Check if the failure was due to a tripwire
              if (chunk.payload.tripwire) {
                self.#status = 'tripwire';
                self.#tripwireData = chunk.payload.tripwire;
              } else {
                self.#status = 'failed';
              }
            } else if (chunk.type === 'workflow-paused') {
              self.#status = 'paused';
            }
          },
          close() {
            if (self.#status === 'running') {
              self.#status = 'success';
            }

            self.#emitter.emit('chunk', {
              type: 'workflow-finish',
              runId: self.runId,
              from: ChunkFrom.WORKFLOW,
              payload: {
                workflowStatus: self.#status,
                metadata: self.#streamError
                  ? {
                      error: self.#streamError,
                      errorMessage: self.#streamError?.message,
                    }
                  : {},
                output: {
                  usage: self.#usageCount,
                },
                ...(self.#status === 'success' && self.#finalWorkflowResult !== undefined
                  ? { finalWorkflowResult: self.#finalWorkflowResult }
                  : {}),
                // Include tripwire data when status is 'tripwire'
                ...(self.#status === 'tripwire' && self.#tripwireData ? { tripwire: self.#tripwireData } : {}),
              },
            });

            self.#streamFinished = true;
            self.#emitter.emit('finish');
          },
        }),
      )
      .catch(reason => {
        self.#finalizeWithError(reason);
      });
  }

  async consumeStream(options?: Parameters<typeof consumeStream>[0]): Promise<void> {
    if (this.#consumptionStarted) {
      return;
    }

    this.#consumptionStarted = true;

    try {
      await consumeStream({
        stream: this.#baseStream as globalThis.ReadableStream,
        onError: options?.onError,
      });
    } catch (error) {
      options?.onError?.(error);
    }
  }

  get fullStream(): ReadableStream<WorkflowRunOutputChunk> {
    const self = this;
    // Holds this subscriber's own detach function once start() registers its
    // listeners. cancel() must only remove this subscriber's handlers — the
    // emitter is shared across every concurrent fullStream/observe consumer of
    // the same run, so removeAllListeners() here would silently kill every
    // other subscriber (see #19743).
    let detach: (() => void) | undefined;
    return new ReadableStream<WorkflowRunOutputChunk>({
      start(controller) {
        // Replay existing buffered chunks
        self.#bufferedChunks.forEach(chunk => {
          controller.enqueue(chunk);
        });

        // If stream already finished, close immediately
        if (self.#streamFinished) {
          controller.close();
          return;
        }

        // Listen for new chunks and stream finish
        const chunkHandler = (chunk: WorkflowRunOutputChunk) => {
          controller.enqueue(chunk);
        };

        const finishHandler = () => {
          self.#emitter.off('chunk', chunkHandler);
          self.#emitter.off('finish', finishHandler);
          controller.close();
        };

        self.#emitter.on('chunk', chunkHandler);
        self.#emitter.on('finish', finishHandler);

        detach = () => {
          self.#emitter.off('chunk', chunkHandler);
          self.#emitter.off('finish', finishHandler);
        };
      },

      pull(_controller) {
        // Only start consumption when someone is actively reading the stream
        if (!self.#consumptionStarted) {
          void self.consumeStream();
        }
      },

      cancel() {
        // Only detach this subscriber's own listeners — never the whole emitter.
        detach?.();
      },
    });
  }

  get status() {
    return this.#status;
  }

  get result() {
    return this.#getDelayedPromise(this.#delayedPromises.result);
  }

  get usage() {
    return this.#getDelayedPromise(this.#delayedPromises.usage);
  }

  /**
   * @deprecated Use `fullStream.locked` instead
   */
  get locked(): boolean {
    console.warn('WorkflowRunOutput.locked is deprecated. Use fullStream.locked instead.');
    return this.fullStream.locked;
  }

  /**
   * @deprecated Use `fullStream.cancel()` instead
   */
  cancel(reason?: any): Promise<void> {
    console.warn('WorkflowRunOutput.cancel() is deprecated. Use fullStream.cancel() instead.');
    return this.fullStream.cancel(reason);
  }

  /**
   * @deprecated Use `fullStream.getReader()` instead
   */
  getReader(
    options?: ReadableStreamGetReaderOptions,
  ): ReadableStreamDefaultReader<WorkflowRunOutputChunk> | ReadableStreamBYOBReader {
    console.warn('WorkflowRunOutput.getReader() is deprecated. Use fullStream.getReader() instead.');
    return this.fullStream.getReader(options as any) as any;
  }

  /**
   * @deprecated Use `fullStream.pipeThrough()` instead
   */
  pipeThrough<T>(
    transform: ReadableWritablePair<T, WorkflowRunOutputChunk>,
    options?: StreamPipeOptions,
  ): ReadableStream<T> {
    console.warn('WorkflowRunOutput.pipeThrough() is deprecated. Use fullStream.pipeThrough() instead.');
    return this.fullStream.pipeThrough(transform as any, options) as ReadableStream<T>;
  }

  /**
   * @deprecated Use `fullStream.pipeTo()` instead
   */
  pipeTo(destination: WritableStream<WorkflowRunOutputChunk>, options?: StreamPipeOptions): Promise<void> {
    console.warn('WorkflowRunOutput.pipeTo() is deprecated. Use fullStream.pipeTo() instead.');
    return this.fullStream.pipeTo(destination, options);
  }

  /**
   * @deprecated Use `fullStream.tee()` instead
   */
  tee(): [ReadableStream<WorkflowRunOutputChunk>, ReadableStream<WorkflowRunOutputChunk>] {
    console.warn('WorkflowRunOutput.tee() is deprecated. Use fullStream.tee() instead.');
    return this.fullStream.tee();
  }

  /**
   * @deprecated Use `fullStream[Symbol.asyncIterator]()` instead
   */
  [Symbol.asyncIterator](): AsyncIterableIterator<WorkflowRunOutputChunk> {
    console.warn(
      'WorkflowRunOutput[Symbol.asyncIterator]() is deprecated. Use fullStream[Symbol.asyncIterator]() instead.',
    );
    return this.fullStream[Symbol.asyncIterator]();
  }

  /**
   * Helper method to treat this object as a ReadableStream
   * @deprecated Use `fullStream` directly instead
   */
  toReadableStream(): ReadableStream<WorkflowRunOutputChunk> {
    console.warn('WorkflowRunOutput.toReadableStream() is deprecated. Use fullStream directly instead.');
    return this.fullStream;
  }
}
