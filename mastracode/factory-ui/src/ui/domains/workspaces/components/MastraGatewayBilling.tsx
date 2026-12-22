import { MastraGatewayBilling as SharedMastraGatewayBilling } from '@mastra/playground-ui/domains/factory';

import { useMastraGatewayCreditsQuery } from '../../../../hooks/use-providers';

/** How Mastra Gateway bills, with the balance once it is read. */
export function MastraGatewayBilling() {
  const { data: credits } = useMastraGatewayCreditsQuery();
  return <SharedMastraGatewayBilling credits={credits} />;
}
