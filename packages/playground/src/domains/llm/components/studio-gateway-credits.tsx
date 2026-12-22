import { GatewayCreditsProvider } from '@mastra/playground-ui/domains/llm';
import { useLLMProviders } from '@mastra/react/hooks/llm';
import type { ReactNode } from 'react';
import { gatewayCredits } from '../model-setup';

/**
 * Hands the chat the Mastra Gateway's credits, so a run they stop offers to add more. Credits are bought on Mastra in
 * a new tab, so they're read again when the viewer comes back.
 */
export function StudioGatewayCredits({ children }: { children: ReactNode }) {
  const { data } = useLLMProviders({ queryOptions: { refetchOnWindowFocus: true } });
  const credits = gatewayCredits(data?.providers ?? []);
  return <GatewayCreditsProvider credits={credits}>{children}</GatewayCreditsProvider>;
}
