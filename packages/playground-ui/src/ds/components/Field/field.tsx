import { Field as FieldPrimitive } from '@base-ui/react/field';
import { Fieldset as FieldsetPrimitive } from '@base-ui/react/fieldset';
import * as React from 'react';

import { FieldAriaContext, useFieldAriaIds } from './field-control-aria';
import { InfoTooltip } from '@/ds/components/Tooltip';
import { IconExclamationCircle } from '@/ds/icons/central/IconExclamationCircle';
import { Icon } from '@/ds/icons/Icon';
import { cn } from '@/lib/utils';

type FieldProps = Omit<FieldPrimitive.Root.Props, 'className'> & {
  className?: string;
  orientation?: 'vertical' | 'horizontal' | 'responsive';
  /**
   * The control takes the field's height: a vertical field stacks as a column, so a `flex-1` control (an editor
   * filling a panel) gets what the label and the messages leave.
   */
  fill?: boolean;
};

// A row that holds a label and its description (`FieldContent`) beside a control lines the control up with the
// label, not with the middle of the stack. A 16px checkbox or radio drops 2px to centre on the 20px label line.
const besideContentClassName = cn(
  'has-[>[data-slot=field-content]]:items-start',
  '[&:has(>[data-slot=field-content])>:is([data-slot=checkbox],[data-slot=radio-group-item])]:mt-0.5',
);

const orientationClassName = {
  vertical: 'grid gap-2',
  horizontal: cn(
    'flex items-center gap-2 has-[>[data-slot=field-label]:first-child,>[data-slot=field-label-row]:first-child]:justify-between',
    besideContentClassName,
    // A label before a stacked control (a select over its description) sits on the control's first line.
    'has-[>[data-slot=field-label]:first-child]:has-[>[data-slot=field-content]]:items-baseline',
  ),
  responsive: 'flex flex-col gap-2 sm:flex-row sm:items-center',
} satisfies Record<NonNullable<FieldProps['orientation']>, string>;

function Field({ className, orientation = 'vertical', invalid = false, fill = false, children, ...props }: FieldProps) {
  const id = React.useId();
  const [hasDescription, setHasDescription] = React.useState(false);
  const [required, setRequired] = React.useState(false);
  const ariaIds = React.useMemo(
    () => ({
      labelId: `${id}-label`,
      descriptionId: `${id}-description`,
      errorId: `${id}-error`,
      controlId: `${id}-control`,
      requiredId: `${id}-required`,
      invalid,
      required,
      setRequired,
      hasDescription,
      setHasDescription,
    }),
    [id, invalid, required, hasDescription],
  );

  return (
    <FieldAriaContext.Provider value={ariaIds}>
      <FieldPrimitive.Root
        invalid={invalid}
        data-slot="field"
        data-orientation={orientation}
        className={cn(
          'min-w-0 text-foreground',
          orientationClassName[orientation],
          fill && orientation === 'vertical' && 'flex flex-col',
          className,
        )}
        {...props}
      >
        {children}
        {/* For controls that can't take `aria-required`; see `useFieldControlAria`. */}
        {required ? (
          <span id={ariaIds.requiredId} hidden>
            (required)
          </span>
        ) : null}
      </FieldPrimitive.Root>
    </FieldAriaContext.Provider>
  );
}

type FieldContentProps = React.ComponentProps<'div'>;

function FieldContent({ className, ...props }: FieldContentProps) {
  return <div data-slot="field-content" className={cn('grid min-w-0 flex-1 gap-2', className)} {...props} />;
}

type FieldItemProps = Omit<FieldPrimitive.Item.Props, 'className'> & {
  className?: string;
};

function FieldItem({ className, ...props }: FieldItemProps) {
  const isInsideField = useFieldAriaIds() !== null;
  const ItemScope = isInsideField ? FieldPrimitive.Item : FieldPrimitive.Root;

  return (
    <FieldAriaContext.Provider value={null}>
      <ItemScope
        data-slot="field-item"
        className={cn('flex min-w-0 items-center gap-2', besideContentClassName, className)}
        {...props}
      />
    </FieldAriaContext.Provider>
  );
}

/** The asterisk is generated content, so it stays out of the label's text and the control's name. */
function RequiredMark() {
  return (
    <span
      aria-hidden
      data-slot="field-required-mark"
      className="ml-0.5 text-destructive-foreground after:content-['*'] in-data-disabled:text-muted-foreground"
    />
  );
}

/** For a mark no control can announce through `aria-required`. */
function RequiredText() {
  return (
    <>
      {' '}
      <span className="sr-only">(required)</span>
    </>
  );
}

function OptionalMark() {
  return (
    <>
      {' '}
      <span data-slot="field-optional-mark" className="ml-1 text-muted-foreground">
        (optional)
      </span>
    </>
  );
}

type FieldLabelProps = Omit<FieldPrimitive.Label.Props, 'className' | 'id'> & {
  className?: string;
  /**
   * The form can't be submitted while this field is empty, as it stands now: pass a condition for a field that
   * is required only in some states. Adds the red asterisk and `aria-required` on the field's control.
   */
  required?: boolean;
  /**
   * The field may stay empty, in a form where no label has an asterisk. Adds a muted "(optional)". Next to
   * required fields leave it off: no asterisk already means optional.
   */
  optional?: boolean;
  size?: 'smaller' | 'default' | 'bigger';
  /**
   * `option` is one choice in a list (a filter's values): the label wraps its checkbox and spans the row, 8px from
   * its sides, and takes a light fill on hover.
   */
  variant?: 'default' | 'option';
  /** What the field is for, shown in a tooltip on a muted info icon after the label. */
  info?: React.ReactNode;
};

/** The label's plain text (`{name} (JSON)` included), or undefined when it holds elements. */
function plainText(node: React.ReactNode) {
  const parts = React.Children.toArray(node);
  if (!parts.every(part => typeof part === 'string' || typeof part === 'number')) return undefined;
  return parts.join('');
}

/** How the info icon is named: "About <label>", from the label's text or, for a label with elements, the label itself. */
function infoTooltipName({ label, labelId, aboutId }: { label: React.ReactNode; labelId?: string; aboutId: string }) {
  const labelText = plainText(label);
  if (labelText) return { 'aria-label': `About ${labelText}` };
  if (labelId) return { 'aria-labelledby': `${aboutId} ${labelId}` };
  return { 'aria-label': 'About this field' };
}

/** The info icon after a label. Outside the `<label>`, so hovering or clicking it never focuses the field. */
function FieldLabelInfo({
  children,
  label,
  labelId,
}: {
  children: React.ReactNode;
  label: React.ReactNode;
  labelId?: string;
}) {
  const aboutId = React.useId();
  const name = infoTooltipName({ label, labelId, aboutId });
  const isNamedByLabel = 'aria-labelledby' in name;

  return (
    <>
      <InfoTooltip {...name}>{children}</InfoTooltip>
      {isNamedByLabel ? (
        <span id={aboutId} hidden>
          About
        </span>
      ) : null}
    </>
  );
}

function FieldLabel({
  className,
  required = false,
  optional = false,
  size = 'default',
  variant = 'default',
  info,
  children,
  onClick,
  ...props
}: FieldLabelProps) {
  const field = useFieldAriaIds();
  const setRequired = field?.setRequired;

  React.useEffect(() => {
    if (!required || !setRequired) return;
    setRequired(true);
    return () => setRequired(false);
  }, [required, setRequired]);

  const focusManualControl: FieldLabelProps['onClick'] = event => {
    onClick?.(event);
    if (!field || event.defaultPrevented) return;
    event.currentTarget.ownerDocument.getElementById(field.controlId)?.focus();
  };

  const label = (
    <FieldPrimitive.Label
      id={field?.labelId}
      data-slot="field-label"
      className={cn(
        'inline-flex shrink-0 items-center text-label text-foreground data-disabled:text-muted-foreground',
        // Only the text is clickable, not the empty width beside it. A label that wraps its
        // checkbox, switch or radio is a row target, so it keeps stretching. Zero specificity, so a
        // width from `className` (`sr-only`, `w-24`) still wins.
        '[:where(&:not(:has([role=checkbox],[role=switch],[role=radio])))]:w-fit',
        'not-data-disabled:has-[[role=checkbox],[role=switch],[role=radio]]:cursor-pointer',
        'not-data-disabled:[:is([data-slot=field],[data-slot=field-item]):has(>[role=checkbox],>[role=switch],>[role=radio])_&]:cursor-pointer',
        'data-disabled:cursor-not-allowed',
        // A label that wraps its control sits 8px from it, as a control beside its label does.
        'has-[[role=checkbox],[role=switch],[role=radio]]:gap-2',
        size === 'smaller' && 'text-column',
        size === 'bigger' && 'text-body',
        variant === 'option' &&
          'w-full rounded-md px-2 py-1.5 transition-colors duration-fast not-data-disabled:hover:bg-fill-subtle motion-reduce:transition-none',
        className,
      )}
      onClick={focusManualControl}
      {...props}
    >
      {children}
      {required ? <RequiredMark /> : null}
      {required && !field ? <RequiredText /> : null}
      {optional && !required ? <OptionalMark /> : null}
    </FieldPrimitive.Label>
  );

  if (!info) return label;
  return (
    <span data-slot="field-label-row" className="flex w-fit items-center gap-1">
      {label}
      <FieldLabelInfo label={children} labelId={field?.labelId}>
        {info}
      </FieldLabelInfo>
    </span>
  );
}

type FieldDescriptionProps = Omit<FieldPrimitive.Description.Props, 'className' | 'id'> & {
  className?: string;
};

function FieldDescription({ className, ...props }: FieldDescriptionProps) {
  const field = useFieldAriaIds();
  const setHasDescription = field?.setHasDescription;

  React.useEffect(() => {
    if (!setHasDescription) return;
    setHasDescription(true);
    return () => setHasDescription(false);
  }, [setHasDescription]);

  return (
    <FieldPrimitive.Description
      id={field?.descriptionId}
      data-slot="field-description"
      className={cn('-mt-1 text-caption text-muted-foreground', className)}
      {...props}
    />
  );
}

type FieldErrorProps = Omit<FieldPrimitive.Error.Props, 'className' | 'match' | 'render'> & {
  className?: string;
};

const fieldErrorClassName = '-mt-1 flex gap-1 text-body-sm text-destructive-foreground';

function FieldErrorIcon() {
  return (
    <Icon size="xs" className="mt-1 shrink-0" aria-hidden>
      <IconExclamationCircle />
    </Icon>
  );
}

function FieldError({ className, children, ...props }: FieldErrorProps) {
  const field = useFieldAriaIds();

  if (children) {
    return (
      <FieldPrimitive.Error
        key="external"
        id={field?.errorId}
        match
        role="alert"
        data-slot="field-error"
        className={cn(fieldErrorClassName, className)}
        {...props}
      >
        <FieldErrorIcon />
        <span className="min-w-0">{children}</span>
      </FieldPrimitive.Error>
    );
  }

  return (
    <FieldPrimitive.Error
      key="native"
      id={field?.errorId}
      role="alert"
      data-slot="field-error"
      className={cn(fieldErrorClassName, className)}
      {...props}
      render={({ children: message, ...errorProps }) => (
        <div {...errorProps}>
          <FieldErrorIcon />
          <span className="min-w-0">{message}</span>
        </div>
      )}
    />
  );
}

type FieldsetProps = Omit<FieldsetPrimitive.Root.Props, 'className'> & {
  className?: string;
};

/** A group of controls under one legend. The legend sits 8px above them, as a label does above its field. */
function Fieldset({ className, ...props }: FieldsetProps) {
  return (
    <FieldsetPrimitive.Root
      data-slot="fieldset"
      className={cn('m-0 grid min-w-0 gap-2 border-0 p-0', className)}
      {...props}
    />
  );
}

type FieldsetLegendProps = Omit<FieldsetPrimitive.Legend.Props, 'className'> & {
  className?: string;
  required?: boolean;
};

function FieldsetLegend({ className, required = false, children, ...props }: FieldsetLegendProps) {
  return (
    <FieldsetPrimitive.Legend
      data-slot="fieldset-legend"
      className={cn('text-label text-foreground data-disabled:text-muted-foreground', className)}
      {...props}
    >
      {children}
      {required ? (
        <>
          <RequiredMark />
          <RequiredText />
        </>
      ) : null}
    </FieldsetPrimitive.Legend>
  );
}

export { Field, FieldContent, FieldItem, FieldLabel, FieldDescription, FieldError, Fieldset, FieldsetLegend };
export type {
  FieldProps,
  FieldContentProps,
  FieldItemProps,
  FieldLabelProps,
  FieldDescriptionProps,
  FieldErrorProps,
  FieldsetProps,
  FieldsetLegendProps,
};
