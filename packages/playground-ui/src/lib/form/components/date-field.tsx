import type { AutoFormFieldProps } from '@autoform/react';
import { isValid } from 'date-fns';
import React, { useState, useEffect } from 'react';
import { Button } from '@/ds/components/Button';
import { DatePicker, DefaultTrigger } from '@/ds/components/DateTimePicker';
import { useFieldControlAria } from '@/ds/components/Field';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';

export const DateField: React.FC<AutoFormFieldProps> = ({ inputProps, field }) => {
  const { key, ...props } = inputProps;
  const [value, setValue] = useState<Date | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const fieldAria = useFieldControlAria();

  useEffect(() => {
    if (field.default) {
      const date = new Date(field.default);
      if (isValid(date)) {
        setValue(date);
      }
    }
  }, [field]);

  const handleSelect = (date: Date | undefined) => {
    setValue(date);
    if (date) {
      props.onChange({
        target: { value: date.toISOString(), name: inputProps.name },
      });
    }
    setOpen(false);
  };

  const handleClear = () => {
    setValue(undefined);
    props.onChange({
      target: { value: '', name: inputProps.name },
    });
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <DefaultTrigger {...fieldAria} value={value} preset="date-long" size="lg" className="w-full" />
      </PopoverTrigger>
      <PopoverContent className="w-auto" padding="flush" align="start">
        <DatePicker mode="single" selected={value} onSelect={handleSelect} month={value} onMonthChange={setValue} />
        {value && (
          <div className="p-3 pt-0">
            <Button icon={<IconCrossMedium />} variant="default" size="lg" className="w-full" onClick={handleClear}>
              Clear
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
};
