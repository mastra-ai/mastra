import type { featureFlags } from '../src/configs/feature-flags.ts';
import type {
  booleanFlag,
  FlagDefinition,
  FlagPayload,
  variantFlag,
} from '../src/mastra/core/feature-flags/flag-definitions.ts';

type Equal<Left, Right> = [Left, Right] extends [Right, Left] ? true : false;
type Expect<Condition extends true> = Condition;

type BooleanPayload = Expect<Equal<FlagPayload<ReturnType<typeof booleanFlag>>, never>>;
type BooleanWithOptionalParser = Expect<Equal<FlagPayload<FlagDefinition & ReturnType<typeof booleanFlag>>, never>>;
type VariantWithoutPayload = Expect<Equal<FlagPayload<ReturnType<typeof variantFlag<'example', 'stable'>>>, never>>;
type VariantWithPayload = Expect<
  Equal<FlagPayload<(typeof featureFlags)['experimentalModel']>, Readonly<{ maxSteps: number }>>
>;
