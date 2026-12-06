import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import * as React from 'react';
import { CopyIcon, CopyLabel } from '@/ds/components/CopyButton/copy-feedback';
import { copyLabels } from '@/ds/components/CopyButton/copy-labels';
import { MenuActionsContext } from '@/ds/primitives/menu-actions-context';
import { menuItemClass } from '@/ds/primitives/menu-item';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

const CLOSE_AFTER_COPY_MS = 1000;

export type CopyMenuItemProps = Omit<
  MenuPrimitive.Item.Props,
  'children' | 'closeOnClick' | 'onClick' | 'ref' | 'render'
> & {
  /** What it copies. */
  value: string;
  /** What it copies, e.g. "organization ID": the item reads "Copy organization ID", then "Organization ID copied". */
  label: string;
};

/**
 * A menu item that copies. The menu stays open long enough to show the checkmark and "… copied" on the item, then closes.
 * It stays if the copy failed, or if another item is highlighted by then, so it never closes under a second choice.
 */
export function CopyMenuItem({ value, label, className, ...props }: CopyMenuItemProps) {
  const { status, copyToClipboard } = useCopyToClipboard({ label });
  const labels = copyLabels(label);
  const menuActions = React.useContext(MenuActionsContext);
  const itemRef = React.useRef<HTMLDivElement>(null);
  const closeTimer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const latestCopy = React.useRef(0);

  function closeMenu() {
    const item = itemRef.current;
    const highlighted = item?.closest('[role=menu]')?.querySelector('[data-highlighted]');
    // No item: the menu closed on its own, and may be open again.
    if (item && (!highlighted || highlighted === item)) menuActions?.current?.close();
  }

  async function copy() {
    clearTimeout(closeTimer.current);
    const press = ++latestCopy.current;
    const copied = await copyToClipboard(value);
    // Only the latest press decides: an earlier one that resolves late must not close under it.
    if (press !== latestCopy.current) return;
    clearTimeout(closeTimer.current);
    if (copied) closeTimer.current = setTimeout(closeMenu, CLOSE_AFTER_COPY_MS);
  }

  return (
    <MenuPrimitive.Item
      ref={itemRef}
      closeOnClick={false}
      onClick={() => void copy()}
      className={cn(menuItemClass, className)}
      {...props}
    >
      <CopyIcon status={status} />
      <CopyLabel status={status} copied={labels.copied} failed={labels.failed}>
        {labels.idle}
      </CopyLabel>
    </MenuPrimitive.Item>
  );
}
