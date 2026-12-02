import { Button } from '@mastra/playground-ui/components/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mastra/playground-ui/components/Select';
import { IconCrossMedium } from '@mastra/playground-ui/icons/central/IconCrossMedium';
import type { ReviewListFilters, ReviewListStatus } from '../types';

const STATUS_OPTIONS: Array<{ value: ReviewListStatus; label: string }> = [
  { value: 'review', label: 'Review queue' },
  { value: 'completed', label: 'Completed' },
];

const ALL_TAGS = 'all';

export interface ReviewFilterSelectsProps {
  filters: ReviewListFilters;
  onReset: () => void;
}

/** The status and tag selects, and a reset once either is set. The tag select shows once the items carry tags. */
export function ReviewFilterSelects({ filters, onReset }: ReviewFilterSelectsProps) {
  const { status, onStatusChange, tag, onTagChange, tagOptions } = filters;
  const isFiltered = status !== 'review' || tag !== undefined;

  return (
    <>
      <Select value={status} onValueChange={value => onStatusChange(value === 'completed' ? 'completed' : 'review')}>
        <SelectTrigger aria-label="Status" size="md" className="whitespace-nowrap">
          <SelectValue placeholder="Select an option" />
        </SelectTrigger>
        <SelectContent>
          {STATUS_OPTIONS.map(option => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {tagOptions.length > 0 && (
        <Select value={tag ?? ALL_TAGS} onValueChange={value => onTagChange(value === ALL_TAGS ? undefined : value)}>
          <SelectTrigger aria-label="Tags" size="md" className="whitespace-nowrap">
            <SelectValue placeholder="Select an option" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_TAGS}>All tags</SelectItem>
            {tagOptions.map(option => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {isFiltered && (
        <Button onClick={onReset} size="sm" variant="default" icon={<IconCrossMedium />}>
          Reset
        </Button>
      )}
    </>
  );
}
