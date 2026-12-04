import { ClearFiltersButton } from '@mastra/playground-ui/components/ClearFiltersButton';
import { SearchInput } from '@mastra/playground-ui/components/SearchInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mastra/playground-ui/components/Select';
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
  /** Tags and providers are still loading: the selects stay in place, disabled on "Any". */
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
  return (
    <div className={cn('sticky top-0 mx-auto flex flex-wrap gap-1.5 bg-background py-5', className)}>
      <SearchInput
        label="Search templates"
        placeholder="Search templates"
        size="sm"
        value={searchTerm}
        onValueChange={onSearchChange}
      />
      <Select value={selectedTag} onValueChange={onTagChange} disabled={isLoading}>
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
      <Select value={selectedProvider} onValueChange={onProviderChange} disabled={isLoading}>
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
