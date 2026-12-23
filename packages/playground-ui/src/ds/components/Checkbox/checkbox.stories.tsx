import type { Meta, StoryObj } from '@storybook/react-vite';
import { Field, FieldLabel } from '../Field';
import { Checkbox } from './checkbox';

const SURFACES: { token: string; label: string; className: string }[] = [
  { token: 'sidebar', label: 'sidebar (studio shell)', className: 'bg-sidebar' },
  { token: 'background', label: 'background (main frame)', className: 'bg-background' },
  { token: 'card', label: 'card (raised surface)', className: 'bg-card' },
  { token: 'muted', label: 'muted (quiet step)', className: 'bg-muted' },
];

function SurfaceFrame({ className, label, children }: { className: string; label: string; children: React.ReactNode }) {
  return (
    <div className={`rounded-2xl border border-border p-4 ${className}`}>
      <p className="mb-4 text-meta tracking-wide text-muted-foreground uppercase">{label}</p>
      {children}
    </div>
  );
}

function CheckboxStateGrid({ idPrefix }: { idPrefix: string }) {
  return (
    <div className="grid grid-cols-[5rem_repeat(5,minmax(0,1fr))] items-center gap-x-4 gap-y-3 text-caption text-muted-foreground">
      <span />
      <span>Default</span>
      <span>Checked</span>
      <span>Mixed</span>
      <span>Disabled</span>
      <span>Disabled on</span>

      <span className="text-foreground">State</span>
      <Checkbox aria-label={`${idPrefix} default`} />
      <Checkbox aria-label={`${idPrefix} checked`} checked onCheckedChange={() => {}} />
      <Checkbox aria-label={`${idPrefix} mixed`} checked="indeterminate" onCheckedChange={() => {}} />
      <Checkbox aria-label={`${idPrefix} disabled`} disabled />
      <Checkbox aria-label={`${idPrefix} disabled checked`} checked disabled onCheckedChange={() => {}} />
    </div>
  );
}

const meta: Meta<typeof Checkbox> = {
  title: 'Design System/Elements/Checkbox',
  component: Checkbox,
  parameters: {
    layout: 'centered',
  },
  argTypes: {
    disabled: {
      control: { type: 'boolean' },
    },
    checked: {
      control: { type: 'radio' },
      options: [false, true, 'indeterminate'],
    },
  },
};

export default meta;
type Story = StoryObj<typeof Checkbox>;

export const Default: Story = {
  args: {},
};

export const Checked: Story = {
  args: {
    checked: true,
  },
};

export const Disabled: Story = {
  args: {
    disabled: true,
  },
};

export const DisabledChecked: Story = {
  args: {
    disabled: true,
    checked: true,
  },
};

export const Indeterminate: Story = {
  args: {
    checked: 'indeterminate',
  },
};

export const AllStates: Story = {
  parameters: {
    layout: 'centered',
  },
  render: () => (
    <div className="grid min-w-104 gap-4 rounded-lg border border-border bg-background p-4">
      <div className="grid grid-cols-[9rem_repeat(4,minmax(0,1fr))] items-center gap-x-4 gap-y-3 text-caption text-muted-foreground">
        <span />
        <span>Default</span>
        <span>Checked</span>
        <span>Mixed</span>
        <span>Focus</span>

        <span className="text-foreground">Enabled</span>
        <Checkbox aria-label="enabled unchecked" />
        <Checkbox aria-label="enabled checked" checked onCheckedChange={() => {}} />
        <Checkbox aria-label="enabled mixed" checked="indeterminate" onCheckedChange={() => {}} />
        <Checkbox aria-label="focused checked" checked onCheckedChange={() => {}} />

        <span className="text-foreground">Disabled</span>
        <Checkbox aria-label="disabled unchecked" disabled />
        <Checkbox aria-label="disabled checked" checked disabled onCheckedChange={() => {}} />
        <Checkbox aria-label="disabled mixed" checked="indeterminate" disabled onCheckedChange={() => {}} />
        {/* A disabled checkbox can't take focus. */}
        <span />
      </div>
    </div>
  ),
  // The Focus column is the checkbox's own focus ring, on real keyboard focus.
  play: async ({ canvasElement }) => {
    canvasElement.querySelector<HTMLElement>('[role="checkbox"][aria-label="focused checked"]')?.focus();
  },
};

export const OnSurfaces: Story = {
  parameters: {
    layout: 'padded',
  },
  render: () => (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      {SURFACES.map(({ token, label, className }) => (
        <SurfaceFrame key={token} className={className} label={label}>
          <CheckboxStateGrid idPrefix={token} />
        </SurfaceFrame>
      ))}
    </div>
  ),
};

export const WithLabel: Story = {
  render: args => (
    <Field orientation="horizontal">
      <Checkbox {...args} />
      <FieldLabel>Accept terms and conditions</FieldLabel>
    </Field>
  ),
};

/** `size="sm"`: a 14px box, for a dense filter list beside 12px labels. */
export const Small: Story = {
  render: () => (
    <Field orientation="horizontal">
      <Checkbox size="sm" defaultChecked />
      <FieldLabel size="smaller">Show only selected</FieldLabel>
    </Field>
  ),
};

/** `FieldLabel variant="option"` wraps the checkbox, so the whole row is one target with a hover fill. */
export const OptionRows: Story = {
  render: () => (
    <div className="flex w-60 flex-col">
      {['Agents', 'Workflows', 'Tools'].map((label, index) => (
        <Field key={label}>
          <FieldLabel variant="option" size="smaller">
            <Checkbox size="sm" defaultChecked={index === 0} />
            {label}
          </FieldLabel>
        </Field>
      ))}
    </div>
  ),
};

export const CheckboxGroup: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <Field orientation="horizontal">
        <Checkbox />
        <FieldLabel>Option 1</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <Checkbox defaultChecked />
        <FieldLabel>Option 2</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <Checkbox />
        <FieldLabel>Option 3</FieldLabel>
      </Field>
    </div>
  ),
};
