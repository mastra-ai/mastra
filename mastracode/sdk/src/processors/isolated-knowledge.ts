/**
 * An isolated thread (`isolatedMemory`) starts with no memory of earlier conversations. Knowledge
 * pages outlive conversations, so an isolated thread also runs without Knowledge: no Knowledge
 * tools, no Knowledge usage instructions and no pinned pages.
 *
 * The Agent adds its own Knowledge instructions and pins processors only when no configured
 * processor holds their ids. Resolving these two in their place, per request, turns both off for
 * an isolated thread, and the instructions stand-in also removes the Knowledge tools from each step.
 */
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { InputProcessor, Processor, ProcessInputStepArgs } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { MastraCodeState } from '../schema.js';

/** Set to false to keep Knowledge on isolated threads; their memory stays isolated either way. */
export const ISOLATED_MEMORY_SKIPS_KNOWLEDGE = true;

// The ids of the processors an Agent adds for its Knowledge (`@mastra/core` knowledge/instructions and knowledge/pinned).
const KNOWLEDGE_INSTRUCTIONS_PROCESSOR_ID = 'knowledge-instructions-processor';
const PINNED_KNOWLEDGE_STATE_ID = 'knowledge';

class KnowledgeToolsOff implements Processor<typeof KNOWLEDGE_INSTRUCTIONS_PROCESSOR_ID> {
  readonly id = KNOWLEDGE_INSTRUCTIONS_PROCESSOR_ID;
  readonly name = 'Isolated thread: no Knowledge tools or instructions';

  constructor(private readonly toolNames: ReadonlySet<string>) {}

  processInputStep({ tools }: ProcessInputStepArgs) {
    if (!tools) return;
    return { tools: Object.fromEntries(Object.entries(tools).filter(([name]) => !this.toolNames.has(name))) };
  }
}

class KnowledgePinsOff implements Processor<typeof PINNED_KNOWLEDGE_STATE_ID> {
  readonly id = PINNED_KNOWLEDGE_STATE_ID;
  readonly name = 'Isolated thread: no pinned Knowledge';

  processInputStep() {}
}

/** The processors that turn Knowledge off for this request's thread, or none when the thread keeps it. */
export function isolatedKnowledgeProcessors(
  requestContext: RequestContext,
  knowledgeToolNames: ReadonlySet<string>,
): InputProcessor[] {
  if (!ISOLATED_MEMORY_SKIPS_KNOWLEDGE) return [];
  const controller = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState> | undefined;
  if (controller?.state?.isolatedMemory !== true) return [];
  return [new KnowledgeToolsOff(knowledgeToolNames), new KnowledgePinsOff()];
}
