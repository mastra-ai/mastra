import { createAgentRouter } from '../src/mastra/core/agent-router.ts';
import type { ProtectedStop } from '../src/mastra/core/feature-flags/critical-control.ts';
import type { FlagExecution } from '../src/mastra/core/feature-flags/resolver.ts';

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false;
type Expect<Condition extends true> = Condition;

type ShippingRoute = { agentId: 'shipping' };
declare const evaluate: () => Promise<FlagExecution>;
declare const getStop: () => ProtectedStop | undefined;
const select = (): ShippingRoute => ({ agentId: 'shipping' });

const shippingRouter = createAgentRouter({ evaluate, select });
const protectedRouter = createAgentRouter<ShippingRoute>({ evaluate, select, getStop });

type ShippingRouteResult = Expect<
  Equal<Awaited<ReturnType<typeof shippingRouter.route>>, ShippingRoute & { answer: string }>
>;
type ShippingGenerationResult = Expect<
  Equal<Awaited<ReturnType<typeof shippingRouter.generate>>, ShippingRoute & { answer: string }>
>;
type ProtectedRouteResult = Expect<
  Equal<
    Awaited<ReturnType<typeof protectedRouter.route>>,
    ShippingRoute & ({ answer: string } | { stop: ProtectedStop })
  >
>;
