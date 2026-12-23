import type { ReactNode } from 'react';

export interface StepDeckStepProps {
  title: string;
  /** One line under the title, kept close to it as the card's header. */
  description?: string;
  children: ReactNode;
}

export function StepDeckStep({ children }: StepDeckStepProps) {
  return children;
}
