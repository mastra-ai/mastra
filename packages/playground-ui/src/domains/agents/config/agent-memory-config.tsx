import { AgentMemoryConfigFields } from './agent-memory-config-fields';
import { getMemorySections } from './agent-memory-config-sections';
import type { AgentMemoryConfigSupport, AgentMemoryConfigValues } from './agent-memory-config-sections';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';

export type { AgentMemoryConfigSupport, AgentMemoryConfigValues } from './agent-memory-config-sections';

export interface AgentMemoryConfigProps {
  /** The agent's memory configuration, as the host loaded it. */
  config: AgentMemoryConfigValues;
  /** Which parts the host can report; all are shown by default. */
  support?: AgentMemoryConfigSupport;
}

/**
 * An agent's memory settings: the general ones first, then semantic recall and observational memory in their
 * own folds. Observational memory starts folded unless the general settings are left out.
 */
export function AgentMemoryConfig({ config, support = {} }: AgentMemoryConfigProps) {
  return (
    <div className="flex flex-col gap-3">
      {getMemorySections(config, support).map(section =>
        section.title === 'General' ? (
          <AgentMemoryConfigFields key={section.title} items={section.items} />
        ) : (
          <Collapsible
            key={section.title}
            defaultOpen={section.title !== 'Observational Memory' || support.general === false}
          >
            <CollapsibleTrigger>
              <Txt as="span" variant="body-sm">
                {section.title}
              </Txt>
              <DisclosureChevron direction="right" className="ml-auto size-4" />
            </CollapsibleTrigger>
            <CollapsibleContent gap="field">
              <AgentMemoryConfigFields items={section.items} />
            </CollapsibleContent>
          </Collapsible>
        ),
      )}
    </div>
  );
}
