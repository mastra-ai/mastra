import { ClearFiltersButton } from '@mastra/playground-ui/components/ClearFiltersButton';
import { SearchInput } from '@mastra/playground-ui/components/SearchInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mastra/playground-ui/components/Select';
import { Skeleton } from '@mastra/playground-ui/components/Skeleton';
import { cn } from '@mastra/playground-ui/utils/cn';

type TemplatesToolsProps = {
  selectedTag: string;
  onTagChange: (value: string) => void;
  tagOptions: { value: string; label: string }[];
  selectedProvider: string;
  providerOptions: { value: string; label: string }[];
  onProviderChange: (value: string) => void;
  searchTerm: string;
  onSearchChange: (value: string) => void;
  onReset?: () => void;
  className?: string;
  isLoading?: boolean;
};

export function TemplatesTools({
  tagOptions,
  selectedTag,
  providerOptions,
  selectedProvider,
  onTagChange,
  onProviderChange,
  searchTerm,
  onSearchChange,
  onReset,
  className,
  isLoading,
}: TemplatesToolsProps) {
  if (isLoading) {
    return (
      <div
        role="status"
        aria-label="Loading filters"
        className={cn('mx-auto flex flex-wrap gap-1.5 py-5', className)}
      >
        {['w-60', 'w-28', 'w-28'].map((width, i) => (
          <Skeleton key={i} aria-hidden className={cn('h-control-sm rounded-full', width)} />
        ))}
      </div>
    );
  }

  return (
    <div className={cn('sticky top-0 mx-auto flex flex-wrap gap-1.5 bg-background py-5', className)}>
      <SearchInput
        label="Search templates"
        placeholder="Search templates"
        size="sm"
        value={searchTerm}
        onValueChange={onSearchChange}
      />
      <Select value={selectedTag} onValueChange={onTagChange}>
        <SelectTrigger aria-label="Search by tag" size="sm" className="w-auto">
          <SelectValue placeholder="Select an option" />
        </SelectTrigger>
        <SelectContent>
          {tagOptions.map(option => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select value={selectedProvider} onValueChange={onProviderChange}>
        <SelectTrigger aria-label="Search by provider" size="sm" className="w-auto">
          <SelectValue placeholder="Select an option" />
        </SelectTrigger>
        <SelectContent>
          {providerOptions.map(option => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {onReset && <ClearFiltersButton onClick={onReset} />}
    </div>
  );
}
