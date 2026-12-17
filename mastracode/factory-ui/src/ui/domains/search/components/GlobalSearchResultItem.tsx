import { CommandItem, CommandItemText, CommandShortcut } from '@mastra/playground-ui/components/Command';
import { Metadata } from '@mastra/playground-ui/components/Metadata';
import type { ReactNode } from 'react';

/** A session or card row: its title, the context that tells it apart, and its #number. */
export function GlobalSearchResultItem({
  icon,
  result,
  onSelect,
}: {
  icon: ReactNode;
  result: {
    title: string;
    context: readonly string[];
    identifier?: string;
    value: string;
    keywords?: readonly string[];
  };
  onSelect: () => void;
}) {
  const keywords = result.keywords ? [...result.keywords] : undefined;
  return (
    // cmdk reads keywords only when an item's value changes; these change with every typed word while
    // the value holds still, so the item registers afresh for each search.
    <CommandItem key={keywords?.join('\n')} value={result.value} keywords={keywords} onSelect={onSelect}>
      {icon}
      <CommandItemText
        title={result.title}
        description={
          <Metadata singleLine>
            {result.context.map((part, index) => (
              <Metadata.Item key={index} className={index === 0 ? 'shrink-0' : undefined}>
                {part}
              </Metadata.Item>
            ))}
          </Metadata>
        }
      />
      {result.identifier && <CommandShortcut>{result.identifier}</CommandShortcut>}
    </CommandItem>
  );
}
