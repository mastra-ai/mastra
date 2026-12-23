export type TracesListLoadingMoreProps = {
  /** Announced to assistive tech, e.g. `Loading more traces`. */
  label: string;
};

/** Under the rows while the host loads the next page. */
export function TracesListLoadingMore({ label }: TracesListLoadingMoreProps) {
  return (
    <div
      role="status"
      aria-label={label}
      className="col-span-full flex justify-center py-4 text-body text-muted-foreground opacity-50"
    >
      Loading more data...
    </div>
  );
}
