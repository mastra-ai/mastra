import { Form as FormPrimitive } from '@base-ui/react/form';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';

import { inputFocusBorderWithin } from '@/ds/primitives/form-element';
import { cn } from '@/lib/utils';

const formVariants = cva('flex flex-col', {
  variants: {
    variant: {
      // Fields and actions stacked as the blocks of a card, 16px apart.
      default: 'gap-4',
      // A prompt box: one rounded, bordered box that holds a message field (`Textarea variant="prompt"`) and its
      // send action. The box shows focus while the field inside has it.
      prompt: cn(
        'rounded-2xl border border-border bg-background transition-colors duration-normal ease-out-custom motion-reduce:transition-none',
        inputFocusBorderWithin,
      ),
    },
  },
  defaultVariants: {
    variant: 'default',
  },
});

type FormProps = Omit<FormPrimitive.Props, 'className'> &
  VariantProps<typeof formVariants> & {
    className?: string;
  };

function Form({ className, variant, ...props }: FormProps) {
  return <FormPrimitive data-slot="form" className={cn(formVariants({ variant }), className)} {...props} />;
}

export { Form };
export type { FormProps };
