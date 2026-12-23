import type { Meta, StoryObj } from '@storybook/react-vite';
import { Field, FieldError, FieldLabel } from '../Field';
import { Form } from '../Form';
import { Textarea } from './textarea';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';

const meta: Meta<typeof Textarea> = {
  title: 'Design System/Elements/Textarea',
  component: Textarea,
  parameters: {
    layout: 'centered',
  },
  argTypes: {
    variant: {
      control: { type: 'select' },
      options: ['default', 'unstyled', 'inline', 'prompt'],
    },
    size: {
      control: { type: 'select' },
      options: ['sm', 'md', 'lg'],
    },
    disabled: {
      control: { type: 'boolean' },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Textarea>;

export const Default: Story = {
  args: {
    placeholder: 'Type something',
    className: 'w-75',
  },
};

export const Variants: Story = {
  render: () => (
    <div className="flex w-75 flex-col gap-3">
      <Textarea variant="default" placeholder="default" />
      <Textarea variant="unstyled" placeholder="unstyled" />
      <Textarea variant="inline" placeholder="inline" />
    </div>
  ),
};

/** `inline` edits a description where it is shown; `autoGrow` lets it take the height of what is typed. */
export const InlineAutoGrow: Story = {
  render: () => (
    <Textarea
      variant="inline"
      autoGrow
      aria-label="Description"
      defaultValue={'Answers billing questions.\nEscalates refunds over 500 USD to a person.'}
      className="w-75"
    />
  ),
};

/** `prompt` is the text of a prompt box: no frame of its own, in a `Form variant="prompt"` that draws the box and
 * its focus border. */
export const Prompt: Story = {
  render: () => (
    <Form variant="prompt" onSubmit={event => event.preventDefault()} className="w-100">
      <Textarea variant="prompt" size="lg" aria-label="Describe your agent" placeholder="Describe your agent" />
    </Form>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div className="flex w-75 flex-col gap-3">
      <Textarea size="sm" placeholder="sm" />
      <Textarea size="md" placeholder="md" />
      <Textarea size="lg" placeholder="lg" />
    </div>
  ),
};

export const Error: Story = {
  args: {
    placeholder: 'Invalid input',
  },
  render: args => (
    <Field invalid className="w-75">
      <FieldLabel>Description</FieldLabel>
      <Textarea {...args} />
      <FieldError>Enter a description.</FieldError>
    </Field>
  ),
};

export const Disabled: Story = {
  args: {
    placeholder: 'Disabled',
    disabled: true,
    className: 'w-75',
  },
};

export const OnDifferentSurfaces: Story = {
  render: () => (
    <div className="flex w-96 flex-col gap-4">
      <div className="rounded-lg border border-border bg-sidebar p-4">
        <Textarea placeholder="On bg-sidebar" />
      </div>
      <div className="rounded-lg border border-border bg-background p-4">
        <Textarea placeholder="On bg-background" />
      </div>
      <div className={`${raisedSurfaceStyle} rounded-lg p-4`}>
        <Textarea placeholder="On bg-card" />
      </div>
      <div className="rounded-lg border border-border bg-muted p-4">
        <Textarea placeholder="On bg-muted" />
      </div>
    </div>
  ),
};
