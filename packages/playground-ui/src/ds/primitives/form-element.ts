// Disabled controls resolve to dedicated muted roles rather than a blanket opacity:
// an opacity wash inherits whatever sits behind the control, so the same disabled
// field clears contrast on one surface and fails on another. The `not-disabled:`
// guards on each variant keep hover and active fills from painting over these.
export const sharedFormElementDisabledStyle = 'disabled:cursor-not-allowed disabled:text-muted-foreground';

// Focus indicator for the (green-less) input family. Instead of a heavy ring we
// reinforce the existing 1px border: on focus it brightens to a translucent
// `foreground` (theme-aware — light on dark surfaces, dark on light) that clears
// WCAG 1.4.11 non-text contrast (3:1) on any surface, where the resting `border`
// token alone does not. `focus-visible` for the bare control, `focus-within` for
// wrapper variants (InputGroup) whose focus lives on a nested input.
export const inputFocusBorderVisible = 'focus-visible:border-border-focus';
export const inputFocusBorderWithin = 'focus-within:border-border-focus';

// Canonical focus indicator for a bare interactive control (Button, etc.) in the
// non-accent input/border language: suppress the browser outline and let the 1px
// border brighten to the same translucent neutral the input family uses. This is
// what unifies button focus with input focus (no green accent ring). Wrappers
// whose focus lives on a nested control use `inputFocusBorderWithin` instead.
export const controlFocusBorderVisible = `outline-hidden focus-visible:outline-hidden ${inputFocusBorderVisible}`;

// On the page a field is the same fill as a card, so a filter input and the panel beside
// it read as one system. Inside a card or dialog it is a light tint, which the surface
// sets through `--field`. `shadow-input` carries the 1px rim, so a field draws no border
// of its own.
//
// Hover washes the fill, focus repaints the rim. Both go through `shadow-input`:
// an `<input>` cannot carry a pseudo-element, so `--surface-tint` reaches into an
// inset layer of that utility and gives a field the same state layer a `Card` gets
// from `state-layer` — the rung a filter chip's segments already wear, which is the
// weight a resting field should move by. Brightening the rim on hover instead made
// every field in a form announce the pointer: the boundary is the loudest part of a
// surface that has no border of its own, so it is reserved for focus, where being
// unmissable is the point. Disabled is the exception that drops the card fill for
// the lowest translucent rung, which is how a disabled field reads as recessed.
//
// Focus repaints that rim to `--border-focus`, the one focus colour, rather than
// drawing an outline beside it. Wrappers whose focus lives on a nested control
// (InputGroup, a chip) take the `within` flavour.
//
// Caller appends a radius (`rounded-full` for single-line inputs, `rounded-xl` for
// textareas).
// `:not([data-popup-open]…)` because a trigger's open rung is a plain attribute
// selector and would otherwise lose to this compound one while the pointer is
// still on the trigger that opened the popup. `data-popup-open` alone is not enough:
// Base UI also sets it while a tooltip or hover card is open. A menu, select or popover
// trigger is `aria-expanded` as well, and a combobox's input group is a `group`.
const surfaceTintHover =
  '[&:hover:not(:focus-visible):not(:disabled):not([data-popup-open]:where([aria-expanded=true],[role=group]))]:[--surface-tint:var(--field-hover)]';
export const surfaceRimFocus = 'focus-visible:outline-hidden focus-visible:[--surface-rim:var(--border-focus)]';

// The wrapper itself is never `:disabled` — the control it wraps is — so both
// guards have to ask about descendants.
const surfaceTintHoverWithin =
  '[&:hover:not(:has(:focus-visible)):not(:has(:disabled))]:[--surface-tint:var(--field-hover)]';
const fieldRimFocus = 'focus-visible:outline-hidden focus-visible:[--surface-rim:var(--field-rim-focus)]';
// `:has(:focus-visible)`, not `:focus-within`: focus moved in code after a click (a filter chip's
// neighbour once it is removed) must not light the rim. Text fields always match `:focus-visible`.
const fieldRimFocusWithin = 'has-[:focus-visible]:[--surface-rim:var(--field-rim-focus)]';
export const fieldErrorRim =
  'aria-invalid:[--field-rim:var(--destructive-indicator)] aria-invalid:[--field-rim-focus:var(--destructive-indicator)]';
export const fieldErrorRimWithin =
  'has-[[aria-invalid=true]]:[--field-rim:var(--destructive-indicator)] has-[[aria-invalid=true]]:[--field-rim-focus:var(--destructive-indicator)]';
export function deprecatedErrorAria(error: boolean | undefined): { 'aria-invalid'?: true } {
  return error ? { 'aria-invalid': true } : {};
}
export const fieldTriggerErrorBorder =
  'aria-invalid:border-destructive-indicator aria-invalid:hover:border-destructive-indicator aria-invalid:focus-visible:border-destructive-indicator';
// One color for every placeholder; `fieldTriggerStyle` below gives it to a trigger with nothing picked.
export const fieldPlaceholderStyle = 'placeholder:text-placeholder';

// Mono in a field (a key, an ID) reads at the regular weight, in a cut about as heavy as Mona Sans's regular
// (`--font-mono-control`, set by `fonts.css`): Commit Mono otherwise jumps from a thin 400 to a bold 700. The size
// adjustment is repeated because preflight's `font: inherit` resets it on inputs.
export const fieldMonoStyle =
  '[&.font-mono]:font-(family-name:--font-mono-control,var(--font-mono)) [&.font-mono]:font-normal [&.font-mono]:[font-size-adjust:var(--font-mono-size-adjust,none)]';

// The value takes `text-label` from Button's size recipe, the role Input and InputGroup use, so a picked value and
// a typed one read the same in one row.
export const fieldTriggerStyle =
  'bg-field shadow-input data-[placeholder]:text-placeholder [--control-icon-rest:var(--muted-icon)] ' +
  fieldRimFocus +
  ' disabled:bg-field-disabled aria-disabled:bg-field-disabled data-[disabled]:bg-field-disabled aria-invalid:[--field-rim:var(--destructive-indicator)] aria-invalid:[--field-rim-focus:var(--destructive-indicator)]';

// Width of a select/combobox trigger: fills its field by default. An ancestor that owns control sizing
// (SettingsRow) can set `--field-width: auto` so the trigger hugs its value, and `--field-max-width` to cap it
// (the value truncates past that). A width class passed by the caller still wins, since `cn` drops the default.
export const fieldTriggerWidthStyle = 'w-(--field-width,100%) max-w-(--field-max-width,none) shrink-(--field-shrink,1)';

export const inputSurfaceAndFocusStyle =
  'bg-field shadow-input text-foreground disabled:bg-field-disabled ' +
  surfaceTintHover +
  ' outline-hidden focus-visible:outline-hidden ' +
  fieldRimFocus;

// A writing surface (MarkdownEditor) shows focus with its caret, not a rim.
export const inputSurfaceWithinStyle =
  'bg-field shadow-input text-foreground has-[:disabled]:bg-field-disabled ' +
  surfaceTintHoverWithin +
  ' outline-hidden focus-within:outline-hidden';

export const inputSurfaceAndFocusWithinStyle = inputSurfaceWithinStyle + ' ' + fieldRimFocusWithin;

// The same material, for a neutral control that is a button rather than a field: `Button`'s
// `default` variant, and with it every trigger built on it (Select, Combobox, DateTimePicker).
// A filled neutral control is one material across the system — a `md` input beside a `md`
// button had two resting fills, `--card` and the 6% `--fill` rung, and read as two systems.
//
// A button answers the pointer harder than a field does: a field washes on hover only
// (its rim is reserved for focus), a button washes on hover and again on press. Both go
// through `--surface-tint` for the reason above it — an element with a fill cannot carry a
// pseudo-element state layer. `:not(:active)` on the hover guard keeps the two off each
// other's specificity: they are both arbitrary property setters, so whichever matched last
// would otherwise decide the press.
const controlTintHover =
  '[&:hover:not(:active):not(:disabled):not([data-popup-open]:where([aria-expanded=true],[role=group]))]:[--surface-tint:var(--field-hover)]';
const controlTintActive = '[&:active:not(:disabled)]:[--surface-tint:var(--fill)]';

export const raisedControlSurfaceStyle =
  'bg-field shadow-input text-foreground ' + controlTintHover + ' ' + controlTintActive + ' ' + surfaceRimFocus;

// `filled` was an alias for `default` (both render the filled surface) and has been
// removed from the variant set. An unknown value makes cva emit nothing for the
// variant group, so a field would lose its surface entirely rather than fall back;
// resolve it here instead. Drop this once no published consumer passes `filled`.
export type DeprecatedFilledVariant = 'filled';

export function resolveFieldVariant<TVariant extends string>(
  variant: TVariant | DeprecatedFilledVariant | null | undefined,
): TVariant | 'default' | null | undefined {
  return variant === 'filled' ? 'default' : variant;
}

// Unstyled variant baseline — strips all chrome but still suppresses the
// browser default focus ring so the field sits cleanly inside a styled parent.
export const unstyledFormElementStyle = 'border-0 bg-transparent outline-hidden focus-visible:outline-hidden';

// A value edited where it's shown (a title, a name, a description): no frame at rest, so it reads as the text it
// edits. Hover and focus lay the lightest fill rung under it, and focus also draws the field's focus rim, so the
// field being typed in is never told apart by its fill alone.
export const inlineFieldStyle =
  'rounded-md border-0 bg-transparent outline-hidden focus-visible:outline-hidden ' +
  'not-disabled:hover:bg-fill-subtle focus:bg-fill-subtle ' +
  'focus-visible:shadow-rim focus-visible:[--surface-rim:var(--border-focus)] ' +
  sharedFormElementDisabledStyle;
