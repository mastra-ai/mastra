import { GatewayCreditsNotice } from '@mastra/playground-ui/domains/llm';

import { useMastraGatewayCreditsQuery } from '../../../../hooks/use-providers';

/** Warns when Mastra Gateway has no credits left; nothing while the balance is unknown. */
export function MastraGatewayCreditsNotice() {
  const { data: credits } = useMastraGatewayCreditsQuery();
  return credits ? <GatewayCreditsNotice credits={credits} /> : null;
}
