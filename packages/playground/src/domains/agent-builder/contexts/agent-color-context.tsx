/* eslint-disable react-refresh/only-export-components */
import { hueColors, hueForName } from '@mastra/playground-ui/utils/colors';
import type { CategoricalHue } from '@mastra/playground-ui/utils/colors';
import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';

export type AgentColors = {
  hue: CategoricalHue;
  background: string;
  foreground: string;
  tint: string;
};

const AgentColorContext = createContext<AgentColors | null>(null);

interface AgentColorProviderProps {
  agentId: string;
  children: ReactNode;
}

export const AgentColorProvider = ({ agentId, children }: AgentColorProviderProps) => {
  const value = useMemo<AgentColors>(() => {
    if (!agentId) {
      throw new Error('AgentColorProvider requires a non-empty agentId');
    }

    const hue = hueForName(agentId);
    return { hue, ...hueColors(hue) };
  }, [agentId]);

  return <AgentColorContext.Provider value={value}>{children}</AgentColorContext.Provider>;
};

export const useAgentColor = (): AgentColors => {
  const value = useContext(AgentColorContext);
  if (value === null) {
    throw new Error('useAgentColor must be used inside an AgentColorProvider');
  }
  return value;
};
