import { CommandGroup, CommandItem, CommandItemText, CommandShortcut } from '@mastra/playground-ui/components/Command';
import { Factory } from 'lucide-react';

import type { GlobalSearchSelectHandler } from '../services/searchNavigation';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import type { FactoryProject } from '@internal/factory-contract';

function factoryContext(repositorySlugs: string[]): string {
  if (repositorySlugs.length === 0) return 'No repositories linked';
  return repositorySlugs.join(', ');
}

export function GlobalSearchFactoriesResults({
  factories,
  activeFactoryId,
  onSelect,
}: {
  factories: FactoryProject[];
  activeFactoryId: string | undefined;
  onSelect: GlobalSearchSelectHandler;
}) {
  const { links } = useSessionHost();
  if (factories.length === 0) return null;

  return (
    <CommandGroup heading="Factories">
      {factories.map(factory => {
        const repositorySlugs = factory.repositories.map(repository => repository.slug);
        return (
          <CommandItem
            key={factory.id}
            value={`${factory.name} ${factory.id}`}
            keywords={[...repositorySlugs, 'Factory']}
            onSelect={() => onSelect(links.project(factory.id), false)}
          >
            <Factory />
            <CommandItemText title={factory.name} description={factoryContext(repositorySlugs)} />
            {factory.id === activeFactoryId && <CommandShortcut>Current</CommandShortcut>}
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}
