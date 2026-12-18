import { useMemo } from 'react';
import type { ReactNode } from 'react';

import { HrefLink } from '../../../ui/HrefLink';
import { threadPath } from '../../workspaces/services/factoryPaths';
import { CardPanelHostContext } from '@mastra/playground-ui/domains/factory';
import type { CardPanelHost } from '@mastra/playground-ui/domains/factory';
import { relationshipPath } from '../services/relationshipPath';
import { AlertActivity } from './AlertActivity';
import { CardRunState } from './CardRunState';

/** Factory's card panel host: router links and the card's board run. */
export function RouterCardPanelHost({ factoryId, children }: { factoryId: string; children: ReactNode }) {
  const host = useMemo<CardPanelHost>(
    () => ({
      LinkComponent: HrefLink,
      relatedCardHref: (item, session) =>
        session ? threadPath(factoryId, session) : relationshipPath(item, factoryId),
      cardRunState: (item, boards) => (
        <>
          <CardRunState item={item} factoryId={factoryId} boards={boards} />
          <AlertActivity item={item} />
        </>
      ),
    }),
    [factoryId],
  );
  return <CardPanelHostContext.Provider value={host}>{children}</CardPanelHostContext.Provider>;
}
