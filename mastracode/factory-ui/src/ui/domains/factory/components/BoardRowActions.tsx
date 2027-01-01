import { toast } from '@mastra/playground-ui/components/Toaster';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { FactoryBoardMenu } from '@mastra/playground-ui/domains/factory';
import type { FactoryBoardsNavBoard } from '@mastra/playground-ui/domains/factory';
import { IconSettingsSliderHor } from '@mastra/playground-ui/icons/central/IconSettingsSliderHor';
import { useCanEditBoard, useEditBoardMutation } from '@mastra/react/hooks/factory';
import { NavLink } from 'react-router';

import { useOverlays } from '../../../lib/overlays';
import { HrefLink } from '../../../ui/HrefLink';
import { boardConfigPath } from '../../boardConfig/boardConfigPaths';

/** What a board's sidebar row offers: its menu for someone who may edit the board, else a link to its settings. */
export function BoardRowActions({ factoryId, board }: { factoryId: string; board: FactoryBoardsNavBoard }) {
  const canEdit = useCanEditBoard(factoryId, board.id);
  const edit = useEditBoardMutation(factoryId, board.id);
  const overlays = useOverlays();
  const configureHref = boardConfigPath(factoryId, board.id);
  const closeSidebar = () => overlays.close('sidebar');

  if (canEdit) {
    return (
      <FactoryBoardMenu
        board={board}
        onRename={name => edit.mutateAsync({ name })}
        onIconChange={icon => edit.mutate({ icon }, { onError: error => toast.error(error.message) })}
        configureHref={configureHref}
        onNavigate={closeSidebar}
        LinkComponent={HrefLink}
      />
    );
  }

  return (
    <Sidebar.NavAction
      aria-label={`Configure ${board.title}`}
      tooltip="Configure board"
      className="group-focus-within/nav-row:flex group-hover/nav-row:flex pointer-fine:hidden"
      render={<NavLink to={configureHref} onClick={closeSidebar} />}
    >
      <IconSettingsSliderHor aria-hidden />
    </Sidebar.NavAction>
  );
}
