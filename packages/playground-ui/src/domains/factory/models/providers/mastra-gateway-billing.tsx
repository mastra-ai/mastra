import { useMastraGatewayCreditsQuery } from '@mastra/react/hooks/factory';

import { formatCost } from '@/utils/cost';

const BILLING = 'Pay with your organization’s Mastra credits';

export function MastraGatewayBilling() {
  const { data: credits } = useMastraGatewayCreditsQuery();
  if (credits?.unlimited || credits?.remaining === undefined) return BILLING;
  return `${BILLING} (${formatCost(credits.remaining)} left)`;
}
