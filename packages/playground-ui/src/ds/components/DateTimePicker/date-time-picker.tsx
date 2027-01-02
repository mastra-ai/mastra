import { format, isValid, parse } from 'date-fns';
import * as React from 'react';
import type { DayPickerSingleProps } from 'react-day-picker';
import { useDebouncedCallback } from 'use-debounce';

import { DatePicker } from './date-picker';
import { Button } from '@/ds/components/Button';
import type { ButtonProps } from '@/ds/components/Button';
import { Field, FieldError, FieldLabel } from '@/ds/components/Field';
import { Input } from '@/ds/components/Input';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { IconCalendar1 } from '@/ds/icons/central/IconCalendar1';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { controlTriggerOpenStateFor } from '@/ds/primitives/control-size';
import { fieldTriggerStyle } from '@/ds/primitives/form-element';
import { cn } from '@/lib/utils';
import { formatDate } from '@/utils/date-format';
import type { DatePreset } from '@/utils/date-format';

type CommonProps = Omit<DayPickerSingleProps, 'mode' | 'selected' | 'onSelect'> & {
  value: Date | undefined | null;
  minValue?: Date | null;
  maxValue?: Date | null;
  defaultTimeStrValue?: string;
  onValueChange: (date: Date | undefined) => void;
};

type DefaultTriggerLook = Pick<ButtonProps, 'variant' | 'size'>;

export type DateTimePickerProps =
  | (CommonProps & DefaultTriggerLook & { children?: never; className?: string; placeholder?: string })
  | (CommonProps & {
      children: React.ReactNode;
      className?: never;
      placeholder?: string;
      variant?: never;
      size?: never;
    });

export const DateTimePicker: React.FC<DateTimePickerProps> = ({
  value,
  minValue,
  maxValue,
  defaultTimeStrValue,
  onValueChange,
  children,
  className,
  placeholder,
  variant,
  size,
  ...props
}) => {
  const [openPopover, setOpenPopover] = React.useState(false);

  return (
    <Popover open={openPopover} onOpenChange={setOpenPopover}>
      <PopoverTrigger asChild>
        {children ? (
          children
        ) : (
          <DefaultTrigger
            value={value}
            placeholder={placeholder}
            variant={variant}
            size={size}
            className={className}
            data-testid="datepicker-button"
          />
        )}
      </PopoverTrigger>
      <PopoverContent
        className="backdrop-blur-4xl w-auto max-w-66 bg-muted p-0!"
        align="start"
        data-testid="datepicker-calendar"
      >
        <DateTimePickerContent
          value={value}
          minValue={minValue}
          maxValue={maxValue}
          onValueChange={onValueChange}
          setOpenPopover={setOpenPopover}
          defaultTimeStrValue={defaultTimeStrValue}
          {...props}
        />
      </PopoverContent>
    </Popover>
  );
};

/** `09:00 AM` or `9:00 AM` (the `defaultTimeStrValue` format) or `09:00`, as the time field's `HH:mm`. */
function toTimeFieldValue(timeStr: string | undefined): string {
  if (!timeStr) return '';
  for (const pattern of ['HH:mm', 'h:mm a']) {
    const parsed = parse(timeStr.trim(), pattern, new Date());
    if (isValid(parsed)) return format(parsed, 'HH:mm');
  }
  return '';
}

/** The text field's value: English in any locale, since it's read back with `new Date()`, which only parses English. */
function toTypedText(date: Date | string): string {
  // oxlint-disable-next-line playground-ui/date-locale -- parsed back, see above
  return format(date, 'PP p');
}

/** The day at the `HH:mm` time, or the day as it is when there's no time. */
function getCompoundDate({ date, timeStr = '' }: { date: Date; timeStr?: string }): Date | null {
  if (!isValid(date)) {
    return null;
  }

  if (timeStr) {
    const newDate = parse(timeStr, 'HH:mm', date);
    if (isValid(newDate)) {
      return newDate;
    }
  }

  return date;
}

export const DateTimePickerContent = ({
  value,
  minValue,
  maxValue,
  onValueChange,
  setOpenPopover,
  placeholder,
  className,
  defaultTimeStrValue,
  ...props
}: CommonProps & {
  setOpenPopover?: (open: boolean) => void;
  placeholder?: string;
  className?: string;
}) => {
  const [localErrorMsg, setLocalErrorMsg] = React.useState<string | null>(null);
  const [timeStrValue, setTimeStrValue] = React.useState<string>(() =>
    value ? format(value, 'HH:mm') : toTimeFieldValue(defaultTimeStrValue) || '00:00',
  );
  const [dateInputValue, setDateInputValue] = React.useState<string>(value ? toTypedText(value) : '');
  const [selected, setSelected] = React.useState<Date | undefined>(value ? new Date(value) : undefined);

  const debouncedDateUpdate = useDebouncedCallback((date: Date) => {
    if (isValid(date)) {
      setSelected(date);
      onValueChange?.(date);
      setOpenPopover?.(false);
    }
  }, 500);

  const handleInputChange: React.ChangeEventHandler<HTMLInputElement> = e => {
    setDateInputValue(e.currentTarget.value);
    const date = new Date(e.currentTarget.value);
    debouncedDateUpdate(date);
  };

  const updateInputValue = (date: Date | string) => {
    if (isValid(date)) {
      if (maxValue && date > maxValue) {
        setLocalErrorMsg(`The selected date should be before ${formatDate(maxValue, 'date-time')}`);
        setDateInputValue('');
      } else if (minValue && date < minValue) {
        setLocalErrorMsg(`The selected date should be after ${formatDate(minValue, 'date-time')}`);
        setDateInputValue('');
      } else {
        setDateInputValue(toTypedText(date));
        setLocalErrorMsg('');
      }
    } else {
      setDateInputValue('');
      setLocalErrorMsg('');
    }
  };

  const dateInputValueDate = new Date(dateInputValue);
  const dateInputValueIsValid = isValid(dateInputValueDate);
  // A cleared time field leaves the last valid time in the date text, so there's nothing to apply.
  const timeFilled = timeStrValue !== '';
  const newValueDefined = timeFilled && dateInputValueIsValid && dateInputValueDate.getTime() !== value?.getTime();

  const handleDaySelect = (date: Date | undefined) => {
    setSelected(date);
    if (date) {
      const newDate = getCompoundDate({ date, timeStr: timeStrValue });
      updateInputValue(newDate || '');
    } else {
      updateInputValue('');
    }
  };

  const handleMonthSelect = (date: Date | undefined) => {
    setSelected(date);
    if (date) {
      const newDate = getCompoundDate({ date, timeStr: timeStrValue });
      updateInputValue(newDate || '');
    } else {
      updateInputValue('');
    }
  };

  const handleTimeStrChange = (val: string) => {
    setTimeStrValue(val);

    if (dateInputValueIsValid) {
      const newDate = getCompoundDate({ date: dateInputValueDate, timeStr: val });
      updateInputValue(newDate || '');
    }
  };

  const handleCancel = () => {
    setOpenPopover?.(false);
  };

  const handleApply = () => {
    if (isValid(dateInputValueDate)) {
      onValueChange(dateInputValueDate);
    }
    setOpenPopover?.(false);
  };

  const handleClear = () => {
    onValueChange(undefined);
    setSelected(undefined);
    setDateInputValue('');
    setTimeStrValue('');
    setOpenPopover?.(false);
  };

  return (
    <div
      aria-label="Choose date"
      className={cn('relative flex flex-col', className)}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          setOpenPopover?.(false);
        }
      }}
    >
      <Field invalid={Boolean(localErrorMsg)} className="m-4 mb-0 w-auto!">
        <FieldLabel className="sr-only">Date</FieldLabel>
        <Input type="text" value={dateInputValue} onChange={handleInputChange} placeholder={placeholder} />
        <FieldError>{localErrorMsg}</FieldError>
      </Field>

      <DatePicker
        mode="single"
        month={selected}
        selected={selected}
        onMonthChange={handleMonthSelect}
        onSelect={handleDaySelect}
        {...props}
      />

      <Input
        type="time"
        size="sm"
        aria-label="Time"
        value={timeStrValue}
        onChange={e => handleTimeStrChange(e.target.value)}
        className="m-4 mt-0 w-auto"
      />

      <div className="m-4 mt-0 grid grid-cols-[1fr_2fr] gap-2">
        {newValueDefined && (
          <Button icon={<IconCrossMedium />} tabIndex={0} size="md" onClick={handleClear} type="button">
            Clear
          </Button>
        )}
        <Button
          icon={newValueDefined ? <IconCheckmark2Medium /> : <IconCrossMedium />}
          tabIndex={0}
          type="button"
          size="md"
          variant={newValueDefined ? 'primary' : 'default'}
          onClick={() => {
            newValueDefined ? handleApply() : handleCancel();
          }}
        >
          {newValueDefined ? `Apply` : `Cancel`}
        </Button>
      </div>
    </div>
  );
};

type DefaultButtonProps = Pick<
  ButtonProps,
  'variant' | 'size' | 'tooltip' | 'disabled' | 'id' | 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'
> & {
  className?: string;
  placeholder?: string;
  value: Date | undefined | null;
  /** How the picked value reads. `date-time` by default; `date-long` for a field that holds a day. */
  preset?: Extract<DatePreset, 'date-time' | 'date-long'>;
};

export const DefaultTrigger = React.forwardRef<HTMLButtonElement, DefaultButtonProps>(
  ({ value, placeholder, variant = 'default', size, preset = 'date-time', className, ...props }, ref) => {
    return (
      <Button
        ref={ref}
        variant={variant}
        size={size}
        className={cn(
          'justify-start',
          variant === 'default' && fieldTriggerStyle,
          controlTriggerOpenStateFor(variant),
          className,
        )}
        icon={<IconCalendar1 />}
        {...props}
      >
        {value ? (
          <span className="text-foreground">{formatDate(value, preset)}</span>
        ) : (
          <span className={variant === 'default' ? 'text-placeholder' : 'text-muted-foreground'}>
            {placeholder ?? 'Pick a date'}
          </span>
        )}
      </Button>
    );
  },
);
