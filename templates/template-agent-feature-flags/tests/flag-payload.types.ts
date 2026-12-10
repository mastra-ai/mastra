import type { featureFlags } from '../src/configs/feature-flags.ts';
import type {
  booleanFlag,
  FlagDefinition,
  FlagPayload,
  variantFlag,
} from '../src/mastra/core/feature-flags/flag-definitions.ts';

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false;
type Expect<Condition extends true> = Condition;

type BooleanPayload = Expect<Equal<FlagPayload<ReturnType<typeof booleanFlag>>, never>>;
type BooleanWithOptionalParser = Expect<Equal<FlagPayload<FlagDefinition & ReturnType<typeof booleanFlag>>, never>>;
type VariantWithoutPayload = Expect<Equal<FlagPayload<ReturnType<typeof variantFlag<'example', 'stable'>>>, never>>;
type VariantWithPayload = Expect<
  Equal<FlagPayload<(typeof featureFlags)['experimentalModel']>, Readonly<{ maxSteps: number }>>
>;
