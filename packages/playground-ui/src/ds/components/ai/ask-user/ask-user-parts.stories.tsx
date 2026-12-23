import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import * as AskUser from './ask-user';
import type { AskUserAnswer, AskUserPayload, AskUserResult } from './ask-user';
import { AskUserPromptAnswers } from '@/domains/factory/session/thread/chat/components/AskUserPromptAnswers';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';

interface PromptCardProps {
  payload: AskUserPayload;
  isSubmitting?: boolean;
  onSubmit: (answer: AskUserAnswer) => void;
}

/** Factory's transcript prompt card (`TranscriptPromptCards`), composed from the parts. */
function FactoryPromptCard({ payload, isSubmitting = false, onSubmit }: PromptCardProps) {
  const options = payload.options ?? [];
  const selectionMode = options.length > 0 ? payload.selectionMode : 'single_select';
  return (
    <AskUser.Root className="my-2" selectionMode={selectionMode} disabled={isSubmitting} onSubmit={onSubmit}>
      <AskUser.Body>
        <AskUser.Question>{payload.question ?? 'The agent has a question'}</AskUser.Question>
        <AskUserPromptAnswers options={options} selectionMode={selectionMode} />
        {isSubmitting ? <AskUser.Pending className="mt-3 block" /> : null}
      </AskUser.Body>
    </AskUser.Root>
  );
}

const meta = {
  title: 'AI/Ask User/Parts',
  component: FactoryPromptCard,
  subcomponents: {
    'AskUser.Root': AskUser.Root,
    'AskUser.Body': AskUser.Body,
    'AskUser.Question': AskUser.Question,
    'AskUser.Options': AskUser.Options,
    'AskUser.Option': AskUser.Option,
    'AskUser.CustomAnswer': AskUser.CustomAnswer,
    'AskUser.TextAnswer': AskUser.TextAnswer,
    'AskUser.Submit': AskUser.Submit,
    'AskUser.Pending': AskUser.Pending,
    'AskUser.Output': AskUser.Output,
    AskUserContainer: AskUser.AskUserContainer,
    AskUserLabel: AskUser.AskUserLabel,
  },
  args: {
    onSubmit: fn(),
    payload: { question: 'Which database should the migration run against?' },
  },
  decorators: [
    Story => (
      <div className="w-full max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'The ask-user parts as hosts compose them. Factory builds its transcript prompt card from `Root`, `Body`, `Question`, the answer controls and `Pending`; Studio frames an MCP server’s questions in `AskUserContainer`, `AskUserLabel` and `Body`, and shows a recorded answer with `Output`. `AskUser` (in AI/Ask User) is the same composition with the result built in.',
      },
    },
  },
} satisfies Meta<typeof FactoryPromptCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** No suggested answers: a text field with its own submit button. Enter submits too. */
export const FreeTextAnswer: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const submit = canvas.getByRole('button', { name: 'Submit answer' });
    await expect(submit).toBeDisabled();
    const answer = canvas.getByRole('textbox', { name: args.payload.question });
    await userEvent.type(answer, '   ');
    await expect(submit).toBeDisabled();
    await userEvent.clear(answer);
    await userEvent.type(answer, 'The staging database{Enter}');
    await expect(args.onSubmit).toHaveBeenCalledOnce();
    await expect(args.onSubmit).toHaveBeenCalledWith('The staging database');
  },
};

const singleSelect: AskUserPayload = {
  question: 'Which database should the migration run against?',
  selectionMode: 'single_select',
  options: [
    { label: 'Staging', description: 'A copy of production, refreshed nightly.', recommended: true },
    { label: 'Production', description: 'Live customer data.' },
  ],
};

/** Suggested answers submit on selection; the submit button only appears for a custom answer. */
export const SuggestedAnswers: Story = {
  args: { payload: singleSelect },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Recommended')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: 'Submit answer' })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole('radio', { name: /Staging/ }));
    await expect(args.onSubmit).toHaveBeenCalledOnce();
    await expect(args.onSubmit).toHaveBeenCalledWith('Staging');
  },
};

export const CustomAnswer: Story = {
  args: { payload: singleSelect },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('radio', { name: 'Other…' }));
    const submit = canvas.getByRole('button', { name: 'Submit answer' });
    await expect(submit).toBeDisabled();
    await userEvent.type(canvas.getByRole('textbox', { name: 'Your answer' }), 'A fresh scratch database');
    await userEvent.click(submit);
    await expect(args.onSubmit).toHaveBeenCalledWith('A fresh scratch database');
  },
};

/** Several answers at once: the submit button sits under the options and waits for a choice. */
export const MultiSelectAnswers: Story = {
  args: {
    payload: {
      question: 'Which checks should run before the merge?',
      selectionMode: 'multi_select',
      options: [
        { label: 'Unit tests' },
        { label: 'Typecheck', recommended: true },
        { label: 'End-to-end tests', description: 'Takes about twenty minutes.' },
      ],
    },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const submit = canvas.getByRole('button', { name: 'Submit answer' });
    await expect(submit).toBeDisabled();
    await userEvent.click(canvas.getByRole('checkbox', { name: /Unit tests/ }));
    await userEvent.click(canvas.getByRole('checkbox', { name: /Typecheck/ }));
    await expect(args.onSubmit).not.toHaveBeenCalled();
    await userEvent.click(submit);
    await expect(args.onSubmit).toHaveBeenCalledWith(['Unit tests', 'Typecheck']);
  },
};

/** While the answer is on its way, every control is disabled and `Pending` announces it. */
export const Submitting: Story = {
  args: { payload: singleSelect, isSubmitting: true },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('status')).toHaveTextContent('Submitting…');
    for (const radio of canvas.getAllByRole('radio')) await expect(radio).toHaveAttribute('aria-disabled', 'true');
    await expect(canvas.getByRole('group', { name: 'Custom answer' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(canvas.getByRole('radio', { name: /Production/ }));
    await expect(args.onSubmit).not.toHaveBeenCalled();
  },
};

function RecordedAnswer({ result, question }: { result: AskUserResult; question: string }) {
  return (
    <AskUser.Root disabled onSubmit={() => {}}>
      <AskUser.Body>
        <AskUser.Question>{question}</AskUser.Question>
        <AskUser.Output result={result} />
      </AskUser.Body>
    </AskUser.Root>
  );
}

/** A question already answered, as Studio shows it in history: the answer replaces the controls. */
export const Answered: Story = {
  render: args => <RecordedAnswer question={args.payload.question} result={{ content: 'User answered: Staging' }} />,
  play: async ({ canvasElement }) => {
    const output = within(canvasElement).getByRole('status');
    await expect(output).toHaveTextContent('Answered');
    await expect(output).toHaveTextContent('User answered: Staging');
  },
};

export const AnswerFailed: Story = {
  render: args => (
    <RecordedAnswer
      question={args.payload.question}
      result={{ content: 'The answer could not be submitted.', isError: true }}
    />
  ),
  play: async ({ canvasElement }) => {
    const output = within(canvasElement).getByRole('alert');
    await expect(output).toHaveTextContent('Error');
    await expect(output).toHaveTextContent('The answer could not be submitted.');
  },
};

/**
 * Studio's frame for questions an MCP server asks mid-call (`McpInputRequestTool`): the container and label without
 * `Root`, around whatever form the server requested.
 */
export const LabeledContainer: Story = {
  render: () => (
    <AskUser.AskUserContainer className="mb-4">
      <AskUser.AskUserLabel>GitHub needs input to continue create_pull_request</AskUser.AskUserLabel>
      <AskUser.Body>
        <div className="flex flex-col gap-4">
          <Notice variant="info">Answers are sent once every question has one.</Notice>
          <Txt tone="muted">Which branch should the pull request target?</Txt>
          <div className="flex gap-2">
            <Button type="button" variant="primary">
              Accept
            </Button>
            <Button type="button" variant="ghost">
              Cancel
            </Button>
          </div>
        </div>
      </AskUser.Body>
    </AskUser.AskUserContainer>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('GitHub needs input to continue create_pull_request')).toBeVisible();
    await expect(canvasElement.querySelector('[data-slot="ask-user"]')).toContainElement(
      canvas.getByRole('button', { name: 'Accept' }),
    );
  },
};
