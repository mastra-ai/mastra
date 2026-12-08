import { useState, useTransition } from 'react';
import { useWorkspaceContext } from './use-workspace-context';
import { Button } from '@/ds/components/Button';
import { Input } from '@/ds/components/Input';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';

/** The search field. Mounted only while searching, so reopening the search starts from an empty field. */
export function WorkspaceSearchInput() {
  const { setSearching, setQuery } = useWorkspaceContext();
  const [value, setValue] = useState('');
  const [, startTransition] = useTransition();

  return (
    <div className="flex items-center gap-1">
      <Input
        type="search"
        size="sm"
        autoFocus
        aria-label="Search query"
        placeholder="Search files and skills"
        value={value}
        onChange={event => {
          const next = event.target.value;
          setValue(next);
          startTransition(() => setQuery(next));
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') setSearching(false);
        }}
      />
      <Button variant="ghost" size="icon-sm" tooltip="Close search" onClick={() => setSearching(false)}>
        <IconCrossMedium />
      </Button>
    </div>
  );
}
