import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { NewBoardAdminOnlyNotice, NewBoardForm, NewBoardFormSkeleton } from '@mastra/playground-ui/domains/factory';
import { useNewBoard } from '@mastra/react/hooks/factory';
import { useNavigate } from 'react-router';

import { boardConfigPath } from '../domains/boardConfig/boardConfigPaths';
import { IntakeNote } from '../domains/boardConfig/components/IntakeNote';
import { useActiveFactory } from '../domains/workspaces/components/FactoryLayout';
import { HrefLink } from '../ui/HrefLink';

/** Factory › New board, opening the board's settings once it exists. */
export function NewBoardPage() {
  const factory = useActiveFactory();
  const { access, ...form } = useNewBoard(factory.id);
  const navigate = useNavigate();

  return (
    <PageLayout
      variant="form"
      backHref={`/factories/${factory.id}`}
      backLabel={factory.name}
      title="New board"
      LinkComponent={HrefLink}
    >
      {access.isPending ? (
        <NewBoardFormSkeleton />
      ) : !access.data?.canEdit ? (
        <NewBoardAdminOnlyNotice />
      ) : (
        <NewBoardForm
          {...form}
          onCreated={key => void navigate(boardConfigPath(factory.id, key))}
          cancelHref={`/factories/${factory.id}`}
          LinkComponent={HrefLink}
        >
          <IntakeNote factoryId={factory.id} />
        </NewBoardForm>
      )}
    </PageLayout>
  );
}
