import { OnboardingStepCard as SharedStepCard } from '@mastra/playground-ui/domains/factory/onboarding';
import type { OnboardingStepCardProps as SharedProps } from '@mastra/playground-ui/domains/factory/onboarding';
import { ONBOARDING_SECTIONS } from '../../services/onboardingSteps';
import type { OnboardingSection } from '../../services/onboardingSteps';

export type OnboardingStepCardProps = Omit<SharedProps, 'index' | 'label'> & {
  section: OnboardingSection;
  /** Replaces the section's number when a card before it is left out (Accounts in local mode). */
  index?: number;
};

/** Factory's step card, numbered and labelled from its section. */
export function OnboardingStepCard({ section, index, ...props }: OnboardingStepCardProps) {
  const meta = ONBOARDING_SECTIONS[section];
  return <SharedStepCard index={index ?? meta.index} label={meta.label} {...props} />;
}
