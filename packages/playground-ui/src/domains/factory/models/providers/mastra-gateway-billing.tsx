import type { MastraGatewayCredits } from '@mastra/client-js';

import { formatCost } from '@/utils/cost';

const BILLING = 'Pay with your organization’s Mastra credits';

/** How Mastra Gateway bills, with the balance left when `credits` has one. Without `credits` it names the billing alone. */
export function MastraGatewayBilling({ credits }: { credits?: MastraGatewayCredits }) {
  if (credits?.unlimited || credits?.remaining === undefined) return BILLING;
  return `${BILLING} (${formatCost(credits.remaining)} left)`;
}
