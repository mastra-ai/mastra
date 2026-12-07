import type { ToolsInput } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';

type FlagContext = Pick<RequestContext, 'getRaw'>;
type Context = { requestContext: FlagContext };
type Flag<Value> = { read(context: FlagContext): Value };

export function instructionByFlag(flag: Flag<boolean>, text: { enabled: string; disabled: string }, base = '') {
  return ({ requestContext }: Context) => {
    const instructions = flag.read(requestContext) ? text.enabled : text.disabled;
    return base ? `${base} ${instructions}` : instructions;
  };
}

export function toolsByFlag<Tools extends ToolsInput>(flag: Flag<boolean>, tools: Tools) {
  return ({ requestContext }: Context): Tools | Record<string, never> => (flag.read(requestContext) ? tools : {});
}

export function modelByFlag<Variant extends string, const Model>(
  flag: Flag<Variant>,
  models: Record<NoInfer<Variant>, Model>,
) {
  return ({ requestContext }: Context) => models[flag.read(requestContext)];
}
