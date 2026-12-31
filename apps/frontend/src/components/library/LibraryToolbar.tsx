import { useId, useRef } from "react";
import { IconSearch, IconX } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { SORT_OPTIONS, STATUS_FILTERS, type SortField, type StatusFilter } from "./libraryData";

const LABEL = "text-[13px] font-medium text-muted-foreground";

const CHIP =
  "inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-medium transition-colors duration-base ease-standard focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none";

/**
 * Search, sort and status filters. All state lives in the page; this only presents it. Search reflects typing
 * immediately (the debounce is applied by the page before the server is asked). Filters are a labelled group of
 * toggle buttons with `aria-pressed`; sorting is a native select. Controls are full width on narrow screens and
 * the filters wrap rather than scroll.
 */
export function LibraryToolbar({
  search,
  onSearchChange,
  onClearSearch,
  status,
  onStatusChange,
  sort,
  onSortChange,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  onClearSearch: () => void;
  status: StatusFilter;
  onStatusChange: (value: StatusFilter) => void;
  sort: SortField;
  onSortChange: (value: SortField) => void;
}) {
  const searchId = useId();
  const sortId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  // The Clear button only exists while there is text, so activating it removes the focused element. Moving focus
  // to the search field in the same handler (before React commits the removal) keeps keyboard users in place.
  const clearSearch = () => {
    onClearSearch();
    searchRef.current?.focus();
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div role="search" aria-label="Search courses" className="flex min-w-0 flex-1 flex-col gap-1.5 sm:max-w-md">
          <label htmlFor={searchId} className={LABEL}>
            Search courses
          </label>
          <div className="relative">
            <IconSearch
              aria-hidden="true"
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              ref={searchRef}
              id={searchId}
              type="text"
              autoComplete="off"
              enterKeyHint="search"
              placeholder="Search by title"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
              className={cn("pl-10", search !== "" && "pr-11")}
            />
            {search !== "" && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={clearSearch}
                className="absolute right-0 top-0 inline-flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <IconX aria-hidden="true" className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
        <div className="flex flex-col gap-1.5 sm:w-56">
          <label htmlFor={sortId} className={LABEL}>
            Sort by
          </label>
          <Select id={sortId} value={sort} onChange={(event) => onSortChange(event.target.value as SortField)}>
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((filter) => {
          const selected = status === filter.value;
          return (
            <button
              key={filter.value}
              type="button"
              aria-pressed={selected}
              onClick={() => onStatusChange(filter.value)}
              className={cn(
                CHIP,
                selected
                  ? "border-transparent bg-primary text-primary-foreground"
                  : "border-border bg-surface text-foreground-secondary hover:bg-interactive",
              )}
            >
              {filter.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
