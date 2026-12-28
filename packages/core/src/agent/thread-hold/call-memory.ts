import type { MastraMemory } from '../../memory/memory';
import type { RequestContext } from '../../request-context';
import type { Agent } from '../agent';

/** The agent's memory for one call. A memory function runs once, however often it is asked. */
export class CallMemory {
  #loading?: Promise<MastraMemory | undefined>;

  constructor(
    private readonly agent: Pick<Agent<any, any, any, any>, 'getMemory'>,
    readonly requestContext: RequestContext | undefined,
    memory?: MastraMemory,
  ) {
    if (memory) this.#loading = Promise.resolve(memory);
  }

  /** `false` when a memory function would have to run without the request context it may read. */
  get canLoad(): boolean {
    return this.requestContext !== undefined || this.#loading !== undefined;
  }

  load(): Promise<MastraMemory | undefined> {
    if (this.#loading) return this.#loading;

    const loading = this.agent.getMemory({ requestContext: this.requestContext });
    this.#loading = loading;
    // A failure is not kept, so the next caller tries again.
    loading.catch(() => {
      this.#loading = undefined;
    });

    return loading;
  }
}
