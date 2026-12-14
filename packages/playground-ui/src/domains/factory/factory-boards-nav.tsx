import type { InstalledBoardInfo } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { BoardIcon } from './board/board-icons';
import { defaultBoard, orderedBoards } from './board/ordered-boards';
import { SidebarEmptyNote, SidebarLoadError, SidebarNavigationSkeleton } from './sidebar-list-states';
import { Sidebar, useMaybeSidebarState } from '@/ds/components/Sidebar';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import type { LinkComponent } from '@/ds/types/link-component';

/** A board from the catalog, as the host received it. */
export type FactoryBoardsNavBoard = Pick<InstalledBoardInfo, 'id' | 'title' | 'icon'>;

export type FactoryBoardsNavProps = {
  /** The catalog's boards, in any order; undefined while loading. The default board lists first. */
  boards: readonly FactoryBoardsNavBoard[] | undefined;
  /** Where a board's link goes. */
  boardHref: (board: FactoryBoardsNavBoard) => string;
  error?: boolean;
  onRetry?: () => void;
  retrying?: boolean;
  isActive?: (href: string) => boolean;
  /** Shown only to people who may add a board. */
  newBoardHref?: string;
  /** Beside the Boards header, e.g. board settings, for the board in view or else the default board. */
  headerAction?: (board: FactoryBoardsNavBoard) => ReactNode;
  /** Revealed beside a board on hover or focus. */
  boardAction?: (board: FactoryBoardsNavBoard) => ReactNode;
  /** Called when a board or New board link is followed, e.g. to close a mobile sidebar. */
  onNavigate?: () => void;
  /** Router link; defaults to the Sidebar's. */
  LinkComponent?: LinkComponent;
};

/**
 * The Boards section of a Factory sidebar. Links go through the Sidebar's
 * `LinkComponent`, so each host keeps its own router.
 */
export function FactoryBoardsNav({
  boards,
  boardHref,
  error,
  onRetry,
  retrying,
  isActive,
  newBoardHref,
  headerAction,
  boardAction,
  onNavigate,
  LinkComponent,
}: FactoryBoardsNavProps) {
  const sidebarLink = useMaybeSidebarState()?.LinkComponent;
  const Link: LinkComponent = LinkComponent ?? sidebarLink ?? 'a';
  const listed = boards && orderedBoards(boards);
  const inView = boards && boardInView(boards, boardHref, isActive);
  return (
    <section className="flex flex-col gap-1" aria-label="Boards">
      <Sidebar.NavHeader className="mt-0" action={inView && headerAction?.(inView)}>
        Boards
      </Sidebar.NavHeader>
      <Sidebar.NavList>
        {error ? (
          <li>
            <SidebarLoadError onRetry={onRetry} retrying={retrying}>
              Couldn’t load boards
            </SidebarLoadError>
          </li>
        ) : !listed ? (
          <li>
            <SidebarNavigationSkeleton label="Loading boards" rows={2} />
          </li>
        ) : listed.length === 0 ? (
          <li>
            <SidebarEmptyNote>No boards installed.</SidebarEmptyNote>
          </li>
        ) : (
          listed.map(board => (
            <Sidebar.NavLink
              key={board.id}
              link={{ name: board.title, url: boardHref(board) }}
              isActive={isActive?.(boardHref(board))}
              action={boardAction?.(board)}
              render={
                <Link href={boardHref(board)} onClick={onNavigate}>
                  <BoardIcon icon={board.icon} />
                  <Sidebar.NavLabel>{board.title}</Sidebar.NavLabel>
                </Link>
              }
            />
          ))
        )}
        {newBoardHref && (
          <Sidebar.NavLink
            link={{ name: 'New board', url: newBoardHref }}
            isActive={isActive?.(newBoardHref)}
            render={
              <Link href={newBoardHref} onClick={onNavigate}>
                <IconPlusMedium />
                <Sidebar.NavLabel>New board</Sidebar.NavLabel>
              </Link>
            }
          />
        )}
      </Sidebar.NavList>
    </section>
  );
}

/** The board whose page is open, or else the project's default board. */
function boardInView(
  boards: readonly FactoryBoardsNavBoard[],
  boardHref: (board: FactoryBoardsNavBoard) => string,
  isActive: ((href: string) => boolean) | undefined,
): FactoryBoardsNavBoard | undefined {
  return boards.find(board => isActive?.(boardHref(board))) ?? defaultBoard(boards);
}
