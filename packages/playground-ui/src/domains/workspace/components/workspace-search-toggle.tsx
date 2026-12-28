import { useWorkspaceContext } from './use-workspace-context';
import { Button } from '@/ds/components/Button';
import { SearchIcon } from '@/ds/icons';

/** Icon button that swaps the tree for the search, like VS Code's search view. */
export function WorkspaceSearchToggle() {
  const { isSearching, setSearching } = useWorkspaceContext();
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      tooltip="Search files and skills"
      aria-pressed={isSearching}
      onClick={() => setSearching(!isSearching)}
    >
      <SearchIcon />
    </Button>
  );
}
