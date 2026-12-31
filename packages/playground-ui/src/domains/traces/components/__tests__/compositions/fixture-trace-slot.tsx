import type { ReactNode } from 'react';
import { useFixtureTrace } from './use-fixture-trace';

/** A slot of the panel: its `skeleton` while the specs' trace request is in flight, its part once it lands. */
export function FixtureTraceSlot({ skeleton, children }: { skeleton: ReactNode; children: ReactNode }) {
  const { isLoading } = useFixtureTrace();
  if (isLoading) return skeleton;
  return children;
}
