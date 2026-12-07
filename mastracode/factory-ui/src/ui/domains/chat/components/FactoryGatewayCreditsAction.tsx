import { AddGatewayCreditsAction } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/AddGatewayCreditsAction';
import { useMastraGatewayCreditsQuery } from '@mastra/react/hooks/factory';

/** Adds Mastra gateway credits once the gateway says whether the viewer can. */
export function FactoryGatewayCreditsAction() {
  const { data: credits } = useMastraGatewayCreditsQuery();
  return credits ? <AddGatewayCreditsAction credits={credits} /> : null;
}
