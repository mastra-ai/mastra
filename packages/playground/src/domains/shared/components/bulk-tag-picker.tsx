import { Button } from '@mastra/playground-ui/components/Button';
import type { ButtonProps } from '@mastra/playground-ui/components/Button';
import { Input } from '@mastra/playground-ui/components/Input';
import { Popover, PopoverTrigger, PopoverContent } from '@mastra/playground-ui/components/Popover';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconCrossMedium } from '@mastra/playground-ui/icons/central/IconCrossMedium';
import { IconTag } from '@mastra/playground-ui/icons/central/IconTag';
import { useState } from 'react';

export function BulkTagPicker({
  selectedCount,
  vocabulary,
  onApplyTag,
  onRemoveTag,
  onNewTag,
  size = 'sm',
}: {
  selectedCount: number;
  vocabulary: string[];
  onApplyTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  onNewTag: (tag: string) => void;
  size?: ButtonProps['size'];
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');

  const filtered = vocabulary.filter(t => t.toLowerCase().includes(search.toLowerCase()));
  const canCreate = search.trim() && !vocabulary.includes(search.trim());

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size={size} icon={<IconTag />}>
          Tag {selectedCount} items
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-56" padding="menu" align="end">
        <Input
          value={search}
          onChange={e => setSearch(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && search.trim()) {
              e.preventDefault();
              if (canCreate) {
                onNewTag(search.trim());
              } else {
                onApplyTag(search.trim());
              }
              setSearch('');
            }
          }}
          placeholder="Search or create tag"
          size="sm"
          className="mb-1"
          autoFocus
        />
        <div className="max-h-40 space-y-0.5 overflow-y-auto">
          {filtered.map(tag => (
            <div key={tag} className="flex items-center justify-between rounded px-2 py-1 hover:bg-fill-subtle">
              <button type="button" onClick={() => onApplyTag(tag)} className="flex-1 text-left text-muted-foreground">
                <Txt as="span" variant="caption" className="block">
                  {tag}
                </Txt>
              </button>
              <button
                type="button"
                onClick={() => onRemoveTag(tag)}
                className="ml-2 text-subtle-foreground hover:text-destructive-foreground"
              >
                <IconCrossMedium className="size-icon-xs" />
              </button>
            </div>
          ))}
          {canCreate && (
            <button
              type="button"
              onClick={() => {
                onNewTag(search.trim());
                setSearch('');
              }}
              className="w-full rounded px-2 py-1 text-left text-info-indicator hover:bg-fill-subtle"
            >
              <Txt as="span" variant="caption" className="block">
                Create &amp; apply &quot;{search.trim()}&quot;
              </Txt>
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
