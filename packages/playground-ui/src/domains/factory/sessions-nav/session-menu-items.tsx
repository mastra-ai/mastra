import type { ReactNode } from 'react';

import { ContextMenu } from '@/ds/components/ContextMenu';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { useMaybeSidebar } from '@/ds/components/Sidebar';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPin } from '@/ds/icons/central/IconPin';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { IconUnpin } from '@/ds/icons/central/IconUnpin';
import { TrashIcon } from '@/ds/icons/TrashIcon';

export type SessionMenuKind = 'context' | 'dropdown';

export interface SessionMenuActions {
  /** Omit when the viewer may not rename this session. */
  onRename?: () => void;
  /** Omit when the viewer may not delete this session. */
  onDelete?: () => void;
  /** Set while the session waits on an approval this viewer may give. */
  onAnswerApproval?: (decision: 'approve' | 'decline') => void;
  answeringApproval?: boolean;
  /** Host items after "Open in new tab", such as links to the session's sources. */
  linkItems?: (menu: SessionMenuKind) => ReactNode;
  /** Host items after "Rename", such as sharing. */
  extraItems?: (menu: SessionMenuKind) => ReactNode;
}

export function SessionMenuItems({
  menu,
  url,
  pinned,
  onPinChange,
  onRename,
  onDelete,
  onAnswerApproval,
  answeringApproval,
  linkItems,
  extraItems,
}: SessionMenuActions & {
  menu: SessionMenuKind;
  url: string;
  pinned: boolean;
  onPinChange: (pinned: boolean) => void;
}) {
  const Menu = menu === 'context' ? ContextMenu : DropdownMenu;
  const Link = useMaybeSidebar()?.LinkComponent ?? 'a';

  return (
    <>
      <Menu.Item render={<Link href={url} target="_blank" rel="noopener noreferrer" />}>
        <IconSquareArrowTopRight />
        Open in new tab
      </Menu.Item>
      {linkItems?.(menu)}
      <Menu.Separator />
      {onAnswerApproval ? (
        <>
          <Menu.Item disabled={answeringApproval} onClick={() => onAnswerApproval('approve')}>
            <IconCheckmark2Medium />
            Approve
          </Menu.Item>
          <Menu.Item disabled={answeringApproval} onClick={() => onAnswerApproval('decline')}>
            <IconCrossMedium />
            Decline
          </Menu.Item>
          <Menu.Separator />
        </>
      ) : null}
      <Menu.Item onClick={() => onPinChange(!pinned)}>
        {pinned ? <IconUnpin /> : <IconPin />}
        {pinned ? 'Unpin' : 'Pin session'}
      </Menu.Item>
      {onRename ? (
        <Menu.Item onClick={onRename}>
          <IconPencil />
          Rename
        </Menu.Item>
      ) : null}
      {extraItems?.(menu)}
      {onDelete ? (
        <Menu.Item variant="destructive" onClick={onDelete}>
          <TrashIcon />
          Delete
        </Menu.Item>
      ) : null}
    </>
  );
}
