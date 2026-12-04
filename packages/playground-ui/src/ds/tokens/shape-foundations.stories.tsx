import type { Meta, StoryObj } from '@storybook/react-vite';
import { spacingScale } from '../../../oxlint/index.js';
import { Txt } from '../components/Txt/Txt';
import { BorderRadius } from './borders';
import { FoundationPage, FoundationSection, Specimen, SpecimenGroup } from './foundations-layout';
import { Sizes } from './sizes';

const meta: Meta = {
  title: 'Design System/Foundations/Shape',
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Radius, spacing and the control sizes. Spacing is one multiplier, so a size can take any step; padding, margin and gap keep to a ladder of twelve rungs that the playground-ui/spacing-scale lint rule enforces.',
      },
    },
  },
};

export default meta;
type Story = StoryObj;

type RadiusToken = keyof typeof BorderRadius;
type SizeToken = keyof typeof Sizes;

const radiusNotes: Record<RadiusToken, string> = {
  none: 'Flush edge, table cell',
  sm: 'Chip, tag, small marker',
  md: 'Control: input, button, menu item',
  lg: 'Card, container',
  xl: 'Popover, dialog, floating panel',
};

// The rungs come from the lint rule itself, so this page shows exactly what
// `playground-ui/spacing-scale` lets through. Each role is the distance the
// design system already uses for it (Field, Form, Card, PageLayout).
type SpacingRung = (typeof spacingScale)[number];

const spacingRoles: Record<SpacingRung, string> = {
  '0': 'Flush',
  px: 'A 1px nudge, such as tucking an edge under a border',
  '0.5': 'Lines of one item: a name over its note',
  '1': 'A title over its description',
  '1.5': 'An icon beside its label',
  '2': 'A label over its field; controls in a row',
  '3': 'Card padding; the rows of a list',
  '4': 'Blocks inside a card: fields, a chart, a table',
  '6': 'Cards in a grid; the sections of a page',
  '8': 'The page gutter; the padding of a section',
  '12': 'The end of a page, under its last section',
  '16': 'Regions that stand apart, such as a canvas and its status',
};

const rungPx = (rung: SpacingRung) => (rung === 'px' ? 1 : Number(rung) * 4);

const breakpoints = [
  { token: '--breakpoint-2xl', width: '1536px', use: 'A laptop on an external display — Tailwind stops here' },
  { token: '--breakpoint-3xl', width: '1700px', use: 'Where the container stops growing and gets capped' },
  { token: '--breakpoint-4xl', width: '2000px', use: 'Ultrawide and 5K, where two panes can become three' },
];

const sizeKeys = Object.keys(Sizes) as SizeToken[];
const iconKeys = sizeKeys.filter(key => key.startsWith('icon-'));
const controlKeys = sizeKeys.filter(key => key.startsWith('control-'));
// `dropdown` caps a popup rather than sizing a control, so it sits in the note.
const elementKeys = sizeKeys.filter(
  key => !key.startsWith('icon-') && !key.startsWith('control-') && key !== 'dropdown',
);

const SizeRow = ({ token }: { token: SizeToken }) => (
  <div className="grid grid-cols-[minmax(0,13rem)_minmax(0,1fr)] items-center gap-4 border-b border-border py-2 last:border-b-0">
    <Txt variant="meta" font="mono" tone="muted" className="truncate">
      --spacing-{token}
    </Txt>
    <div
      role="img"
      aria-label={`${token} height`}
      className="w-full max-w-40 rounded-md border border-border bg-fill"
      style={{ height: `var(--spacing-${token})` }}
    />
  </div>
);

export const ShapeFoundations: Story = {
  name: 'Shape foundations',
  render: () => (
    <FoundationPage
      eyebrow={`Shape / ${Object.keys(BorderRadius).length + 1 + sizeKeys.length + breakpoints.length} tokens`}
      title="Shape foundations"
      description="Radius carries how solid a surface is meant to feel, spacing steps along one ladder, and the control sizes are named so a button, a field and a row agree on one height."
      note="Sizes take any multiple of --spacing (max-w-140, h-36). Padding, margin and gap stay on the ladder: the spacing-scale lint rule flags gap-5 or p-[13px] and names the rungs on either side."
      noteAside="Utilities: rounded-*, p-/m-/gap-*, h-*, w-*."
    >
      <FoundationSection
        label="Radius"
        description="Five steps, chosen by how large the surface is — a chip is not rounded like a dialog."
      >
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          {(Object.keys(BorderRadius) as RadiusToken[]).map(token => (
            <Specimen key={token} name={`--radius-${token}`} note={radiusNotes[token]}>
              <div
                role="img"
                aria-label={`radius ${token}`}
                className="h-20 border border-border-strong bg-fill"
                style={{ borderRadius: `var(--radius-${token})` }}
              />
            </Specimen>
          ))}
        </div>
      </FoundationSection>

      <FoundationSection
        label="Spacing"
        description="Twelve rungs on a 4px grid. The rung is the number in the utility, so gap-4 and p-4 are the same 16px. The in-between steps (10, 14, 20, 40px) are left out: two distances 4px apart read as a mistake, not a choice."
      >
        <div className="min-w-0">
          {spacingScale.map(rung => (
            <div
              key={rung}
              className="grid grid-cols-[3rem_3rem_minmax(0,1fr)] items-center gap-4 border-b border-border py-2 last:border-b-0 sm:grid-cols-[3rem_3rem_minmax(0,20rem)_minmax(0,1fr)]"
            >
              <Txt variant="meta" font="mono" tone="muted">
                {rung}
              </Txt>
              <Txt variant="meta" font="mono" tone="faint">
                {rungPx(rung)}px
              </Txt>
              <Txt variant="caption" tone="muted" className="min-w-0">
                {spacingRoles[rung]}
              </Txt>
              <div
                role="img"
                aria-label={`spacing ${rung}, ${rungPx(rung)}px`}
                className="hidden h-3 rounded-sm bg-fill-strong sm:block"
                style={{ width: `${rungPx(rung)}px` }}
              />
            </div>
          ))}
        </div>
      </FoundationSection>

      <FoundationSection
        label="Sizes"
        description="Named rungs, so every control in a row lands on the same baseline instead of a guessed pixel value. Each is declared once as a named spacing, which is what lets one token drive h-*, w-* and size-* alike. `dropdown` (300px) is the one cap rather than a height: it bounds how far a popup may grow."
      >
        <SpecimenGroup label="Icons">
          <div className="flex flex-wrap items-end gap-6">
            {iconKeys.map(token => (
              <div key={token} className="w-32">
                <Specimen name={`--spacing-${token}`} note={`${Sizes[token]} glyph box`}>
                  <div
                    role="img"
                    aria-label={`${token} icon box`}
                    className="rounded-sm bg-fill-strong"
                    style={{ height: `var(--spacing-${token})`, width: `var(--spacing-${token})` }}
                  />
                </Specimen>
              </div>
            ))}
          </div>
        </SpecimenGroup>

        <SpecimenGroup label="Controls">
          <div className="min-w-0">
            {controlKeys.map(token => (
              <SizeRow key={token} token={token} />
            ))}
          </div>
        </SpecimenGroup>

        <SpecimenGroup label="Elements">
          <div className="min-w-0">
            {elementKeys.map(token => (
              <SizeRow key={token} token={token} />
            ))}
          </div>
        </SpecimenGroup>
      </FoundationSection>

      <FoundationSection
        label="Breakpoints"
        description="Tailwind's ladder ends at 2xl, which assumes the widest reader is on a laptop. A studio is left open on a desk monitor all day, so two rungs are added above it — and they are the only non-standard ones, so a sm: or lg: in this codebase means exactly what it means anywhere else."
      >
        <div className="min-w-0">
          {breakpoints.map(breakpoint => (
            <div
              key={breakpoint.token}
              className="grid grid-cols-[minmax(0,10rem)_5rem_minmax(0,1fr)] items-baseline gap-4 border-b border-border py-2 last:border-b-0"
            >
              <Txt variant="meta" font="mono" tone="muted">
                {breakpoint.token}
              </Txt>
              <Txt variant="meta" font="mono" tone="faint">
                {breakpoint.width}
              </Txt>
              <Txt variant="caption" tone="muted" className="min-w-0">
                {breakpoint.use}
              </Txt>
            </div>
          ))}
        </div>
      </FoundationSection>
    </FoundationPage>
  ),
};
