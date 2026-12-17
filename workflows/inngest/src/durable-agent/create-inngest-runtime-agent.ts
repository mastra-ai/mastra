import { DurableAgent } from '@mastra/core/agent/durable';
import type { DurableAgent as DurableAgentType } from '@mastra/core/agent/durable';
import type { PubSub } from '@mastra/core/events';
import type { Inngest } from 'inngest';

import { InngestPubSub } from '../pubsub';
import type { CreateInngestAgentOptions } from './create-inngest-agent';
import { InngestDurableStepIds } from './create-inngest-agentic-workflow';
import { inngestExecutionEngineClass } from './inngest-execution-engine';

/**
 * Spike: an Inngest agent that runs through Core's durable runtime instead of its own copy of the
 * run lifecycle. The wrapper is a `DurableAgent` whose engine starts the loop as Inngest functions.
 * @internal
 */
export function createInngestRuntimeAgent(
  options: Pick<CreateInngestAgentOptions, 'agent' | 'inngest' | 'id' | 'name' | 'pubsub' | 'cache' | 'retries'>,
): DurableAgentType & { readonly inngest: Inngest } {
  const { agent, inngest, id, name, pubsub, cache, retries } = options;
  let wrapper: DurableAgentType | undefined;
  const Engine = inngestExecutionEngineClass({ inngest, retries, getAgentPubsub: () => wrapper!.pubsub });

  class InngestRuntimeAgent extends DurableAgent {
    protected static override readonly executionEngine = Engine;
    readonly inngest = inngest;
  }

  const innerPubsub: PubSub = pubsub ?? new InngestPubSub(inngest, InngestDurableStepIds.AGENTIC_LOOP);
  wrapper = new InngestRuntimeAgent({ agent, id, name, pubsub: innerPubsub, cache });
  return wrapper as DurableAgentType & { readonly inngest: Inngest };
}
