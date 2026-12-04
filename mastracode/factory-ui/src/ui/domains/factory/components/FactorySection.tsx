import { useBoardCatalog, useIntakeRoutesQuery } from '@mastra/react/hooks/factory';
import { Button } from '@mastra/playground-ui/components/Button';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { FactoryBoardsNav, orderedBoards } from '@mastra/playground-ui/domains/factory';
import { useMemo } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { NavLink, useLocation, useParams, useResolvedPath } from 'react-router';

import { useServerFeatures } from '../../../../hooks/useServerFeatures';
import { boardConfigPath, boardIntakePath, newBoardPath } from '../../boardConfig/boardConfigPaths';
import { boardPath } from '../boardCatalog';
import { rememberedBoardPath } from '../services/boardViews';
import { useOverlays } from '../../../lib/overlays';
import { HrefLink } from '../../../ui/HrefLink';
import {
  useLastKnownBoards,
  useLastKnownCanCreateBoard,
  useLastKnownHasKnowledge,
  useRememberFactory,
} from '../../../layouts/navMemory';
import type { RememberedBoard } from '../../../layouts/navMemory';
import { IconBrain } from '@mastra/playground-ui/icons/central/IconBrain';
import { IconSettingsSliderHor } from '@mastra/playground-ui/icons/central/IconSettingsSliderHor';

export function FactorySection() {
  const { factoryId } = useParams<{ factoryId: string }>();
  const features = useServerFeatures();
  const catalog = useBoardCatalog(factoryId);
  const overlays = useOverlays();
  // Only organization admins may add a board; the server refuses everyone else.
  const intakeRoutes = useIntakeRoutesQuery(factoryId);
  // Until each answer arrives, the nav shows it as it was last time, so a reload doesn't move: the boards by name,
  // New board, Knowledge. Only a first visit, with nothing remembered, holds their place with skeletons.
  const canAddBoard = useLastKnownCanCreateBoard(factoryId, intakeRoutes.data?.canEdit);
  const loadedBoards = useMemo(
    () => (catalog.data ? orderedBoards(catalog.data).map(({ id, title }) => ({ id, title })) : undefined),
    [catalog.data],
  );
  const boards = useLastKnownBoards(factoryId, loadedBoards);
  const hasKnowledge = useLastKnownHasKnowledge(factoryId, features.data && Boolean(features.data.knowledge));
  useRememberFactory(factoryId);

  if (!factoryId) return null;

  return (
    <FactoryNav
      factoryId={factoryId}
      boards={boards}
      error={catalog.isError}
      onRetry={() => void catalog.refetch()}
      retrying={catalog.isFetching}
      canAddBoard={canAddBoard}
      newBoardPending={canAddBoard === undefined && intakeRoutes.isPending}
      hasKnowledge={hasKnowledge}
      onNavigate={() => overlays.close('sidebar')}
    />
  );
}

export interface FactoryNavProps {
  factoryId: string;
  /** Undefined while they load and none are remembered: skeleton rows. */
  boards: RememberedBoard[] | undefined;
  error?: boolean;
  onRetry?: () => void;
  retrying?: boolean;
  canAddBoard: boolean | undefined;
  /** Whether the viewer may add a board isn't known yet: a skeleton row holds New board's place. */
  newBoardPending?: boolean;
  hasKnowledge: boolean | undefined;
  onNavigate?: () => void;
}

/** The Factory's nav (its boards, New board, Knowledge). The boot shell draws it too, from what it showed last time. */
export function FactoryNav({
  factoryId,
  boards,
  error,
  onRetry,
  retrying,
  canAddBoard,
  newBoardPending,
  hasKnowledge,
  onNavigate,
}: FactoryNavProps) {
  const { pathname } = useLocation();
  const isActive = (href: string) => {
    const path = href.split('?')[0];
    return pathname === path || pathname.startsWith(`${path}/`);
  };
  // Settings open on the intake page, which covers all boards, beside the board in view or the first board from anywhere else.
  const configured =
    boards?.find(board => {
      const path = boardPath(factoryId, board.id);
      return pathname === path || pathname.startsWith(`${path}/`);
    }) ?? boards?.[0];

  return (
    <nav className="flex flex-col gap-2" aria-label="Factory">
      <FactoryBoardsNav
        boards={boards?.map(board => ({
          id: board.id,
          title: board.title,
          href: rememberedBoardPath(factoryId, board.id),
        }))}
        error={error}
        onRetry={onRetry}
        retrying={retrying}
        isActive={isActive}
        newBoardHref={canAddBoard ? newBoardPath(factoryId) : undefined}
        newBoardPending={newBoardPending}
        onNavigate={onNavigate}
        LinkComponent={HrefLink}
        headerAction={
          configured && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Board settings"
              tooltip="Board settings"
              render={<NavLink to={boardIntakePath(factoryId, configured.id)} onClick={onNavigate} />}
            >
              <IconSettingsSliderHor aria-hidden />
            </Button>
          )
        }
        boardAction={board => (
          <Sidebar.NavAction
            aria-label={`Configure ${board.title}`}
            tooltip="Configure board"
            className="group-focus-within/nav-row:flex group-hover/nav-row:flex pointer-fine:hidden"
            render={<NavLink to={boardConfigPath(factoryId, board.id)} onClick={onNavigate} />}
          >
            <IconSettingsSliderHor aria-hidden />
          </Sidebar.NavAction>
        )}
      />
      {hasKnowledge ? (
        <Sidebar.NavList>
          <FactoryLink
            to={`/factories/${factoryId}/knowledge`}
            icon={IconBrain}
            label="Knowledge"
            onNavigate={onNavigate}
          />
        </Sidebar.NavList>
      ) : null}
    </nav>
  );
}

function FactoryLink({
  to,
  icon: Icon,
  label,
  action,
  onNavigate,
}: {
  to: string;
  icon: ComponentType<{ size?: number }>;
  label: string;
  /** Revealed on hover or focus, beside the link rather than inside it. */
  action?: ReactNode;
  onNavigate?: () => void;
}) {
  const { pathname } = useLocation();
  const { pathname: targetPathname } = useResolvedPath(to);
  const isActive = pathname === targetPathname || pathname.startsWith(`${targetPathname}/`);

  return (
    <Sidebar.NavLink
      link={{ name: label, url: to }}
      isActive={isActive}
      action={action}
      render={
        <NavLink to={to} onClick={onNavigate}>
          <Icon />
          <Sidebar.NavLabel>{label}</Sidebar.NavLabel>
        </NavLink>
      }
    />
  );
}
