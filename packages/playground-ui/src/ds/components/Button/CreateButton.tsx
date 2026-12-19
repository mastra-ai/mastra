import React, { useRef } from 'react';
import { Button } from './Button';
import type { ButtonProps } from './Button';
import { Kbd } from '@/ds/components/Kbd';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { useKeydown } from '@/lib/keyboard';
import { mergeRefs } from '@/lib/merge-refs';

export const CREATE_BUTTON_SHORTCUT = 'c';

export interface CreateButtonProps extends Omit<ButtonProps, 'icon' | 'tooltip' | 'variant' | 'size'> {
  /** Replaces the `Plus` icon, only for a state that stands in for creating (a permission lock). Defaults to `Plus`. */
  icon?: React.ReactNode;
  /** Tooltip text. The `C` shortcut hint is appended automatically. */
  tooltip: string;
  /** Set to `false` to unbind the `C` shortcut (the button stays clickable). Defaults to `true`. */
  shortcutEnabled?: boolean;
}

/**
 * A page's main action, the one look every page header uses for it: a primary button at the
 * default size with a `Plus` icon, the `C` key bound to its click. Label it "New <thing>" when it
 * creates something, "Add <thing>" when it brings in something that exists elsewhere (a provider key,
 * a connection). Mount at most one per view: several instances would compete for the shortcut, and a
 * page has one main action. Actions of a section within the page are plain `Button`s.
 */
export const CreateButton = React.forwardRef<HTMLElement, CreateButtonProps>(
  ({ tooltip, shortcutEnabled = true, icon = <IconPlusMedium />, disabled, children, ...props }, forwardedRef) => {
    const buttonRef = useRef<HTMLElement>(null);

    useKeydown(
      { [CREATE_BUTTON_SHORTCUT]: () => buttonRef.current?.click() },
      { enabled: shortcutEnabled && !disabled },
    );

    return (
      <Button
        ref={mergeRefs(buttonRef, forwardedRef)}
        icon={icon}
        disabled={disabled}
        tooltip={
          <span className="inline-flex items-center gap-1.5">
            {tooltip}
            <Kbd size="xs">C</Kbd>
          </span>
        }
        {...props}
        variant="primary"
        size="md"
      >
        {children}
      </Button>
    );
  },
);
CreateButton.displayName = 'CreateButton';
