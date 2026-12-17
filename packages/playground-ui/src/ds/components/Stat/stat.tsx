import { StatCaption, StatLabel, StatRoot, StatValue } from './stat-parts';

export type { StatProps } from './stat-parts';

export const Stat = Object.assign(StatRoot, {
  Label: StatLabel,
  Value: StatValue,
  Caption: StatCaption,
});
