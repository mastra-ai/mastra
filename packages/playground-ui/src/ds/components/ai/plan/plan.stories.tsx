import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '../../Button';
import { TooltipProvider } from '../../Tooltip';
import {
  Plan,
  PlanActionGroup,
  PlanBody,
  PlanContent,
  PlanControls,
  PlanCopyButton,
  PlanExpandButton,
  PlanHeader,
  PlanHeaderActions,
  PlanIntro,
  PlanLabel,
  PlanMain,
  PlanPath,
  PlanStatus,
  PlanTitle,
} from './plan';

const planMarkdown = `## Implementation

1. Move the reusable plan preview into the shared UI package.
2. Keep approval-specific behavior in the consuming application.
3. Add a Storybook fixture so the shared surface can be reviewed on its own.

## Validation

- Run the package test suite.
- Build the package.
- Build Storybook.

\`\`\`ts
export function renderPlan(markdown: string) {
  return (
    <Plan>
      <PlanBody>
        <PlanContent>{markdown}</PlanContent>
      </PlanBody>
    </Plan>
  );
}
\`\`\``;

const longPlanMarkdown = Array.from({ length: 12 }, (_, index) => `${index + 1}. Verify step ${index + 1}.`).join('\n');

const shortPlanMarkdown = '1. Move the plan preview into the shared package.\n2. Add a story for it.';

const decisions = [
  { label: 'Approved', variant: 'green' },
  { label: 'Changes requested', variant: 'orange' },
  { label: 'Rejected', variant: 'red' },
] as const;

const meta: Meta<typeof Plan> = {
  title: 'AI/Plan',
  component: Plan,
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="w-full max-w-3xl p-4">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
    docs: {
      description: {
        component:
          'A plan the agent proposes, shared by Studio and Factory. A long plan is cut short until you expand it, and its text can be copied. The app supplies the decision and its buttons.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Plan>;

/** A plan to read, with nothing to decide. */
export const Default: Story = {
  render: () => (
    <Plan>
      <PlanHeader>
        <PlanLabel />
        <PlanHeaderActions>
          <PlanCopyButton
            content={`Review migration plan\n\nFile: /workspace/.mastracode/plans/migration.md\n\n${planMarkdown}`}
          />
        </PlanHeaderActions>
      </PlanHeader>
      <PlanBody>
        <PlanIntro>
          <PlanTitle>Review migration plan</PlanTitle>
          <PlanPath>/workspace/.mastracode/plans/migration.md</PlanPath>
        </PlanIntro>
        <PlanMain>
          <PlanContent>{planMarkdown}</PlanContent>
          <PlanControls />
        </PlanMain>
      </PlanBody>
    </Plan>
  ),
};

/** A long plan stays short until you expand it. */
export const Collapsed: Story = {
  render: () => (
    <Plan>
      <PlanHeader>
        <PlanLabel />
      </PlanHeader>
      <PlanBody>
        <PlanIntro>
          <PlanTitle>Review generated plan</PlanTitle>
          <PlanPath>/workspace/.mastracode/plans/generated-plan.md</PlanPath>
        </PlanIntro>
        <PlanMain>
          <PlanContent>{`## Checklist\n\n${longPlanMarkdown}`}</PlanContent>
          <PlanControls />
        </PlanMain>
      </PlanBody>
    </Plan>
  ),
};

/** Factory: the run waits for the person to approve the plan or send it back. */
export const AwaitingDecision: Story = {
  render: () => (
    <Plan role="group" aria-label="Plan approval">
      <PlanHeader>
        <PlanLabel />
        <PlanHeaderActions>
          <PlanCopyButton content={planMarkdown} />
        </PlanHeaderActions>
      </PlanHeader>
      <PlanBody>
        <PlanIntro>
          <PlanTitle>Review migration plan</PlanTitle>
          <PlanPath>/workspace/.mastracode/plans/migration.md</PlanPath>
        </PlanIntro>
        <PlanMain>
          <PlanContent>{planMarkdown}</PlanContent>
          <PlanControls>
            <PlanActionGroup align="end">
              <Button type="button" size="sm" variant="primary" aria-label="Approve the plan and build it">
                Approve & build
              </Button>
            </PlanActionGroup>
            <span className="flex justify-center">
              <PlanExpandButton />
            </span>
            <PlanActionGroup>
              <Button type="button" size="sm" aria-label="Reject the plan">
                Reject
              </Button>
            </PlanActionGroup>
          </PlanControls>
        </PlanMain>
      </PlanBody>
    </Plan>
  ),
};

/** Studio: once answered, the plan says what was decided. */
export const Decided: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      {decisions.map(({ label, variant }) => (
        <Plan key={label} role="group" aria-label="Submitted plan">
          <PlanHeader>
            <PlanLabel />
            <PlanHeaderActions>
              <PlanStatus variant={variant}>{label}</PlanStatus>
              <PlanCopyButton content={shortPlanMarkdown} />
            </PlanHeaderActions>
          </PlanHeader>
          <PlanBody>
            <PlanIntro>
              <PlanTitle>Review migration plan</PlanTitle>
            </PlanIntro>
            <PlanMain>
              <PlanContent>{shortPlanMarkdown}</PlanContent>
            </PlanMain>
          </PlanBody>
        </Plan>
      ))}
    </div>
  ),
};
