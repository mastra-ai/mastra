import { SearchInput, listSearchProps } from '@/ds/components/SearchInput';

export interface DatasetItemsSearchProps {
  /** The text typed so far; the host debounces it into its items request. */
  value: string;
  onChange: (query: string) => void;
}

/** Searches the items. */
export function DatasetItemsSearch({ value, onChange }: DatasetItemsSearchProps) {
  return (
    <div className="max-w-120 flex-1">
      <SearchInput
        {...listSearchProps}
        label="Search items"
        placeholder="Search items"
        value={value}
        onValueChange={onChange}
      />
    </div>
  );
}

/** The search while the host loads the dataset: in place, disabled. */
export function DatasetItemsSearchSkeleton() {
  return (
    <div className="max-w-120 flex-1">
      <SearchInput
        {...listSearchProps}
        label="Search items"
        placeholder="Search items"
        onValueChange={() => {}}
        disabled
      />
    </div>
  );
}
