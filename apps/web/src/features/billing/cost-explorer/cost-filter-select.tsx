'use client';

import { useState, type ReactNode } from 'react';

import { Checkbox } from '@kortix/ui/checkbox';
import {
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPopover,
  CommandPopoverContent,
  CommandPopoverTrigger,
} from '@kortix/ui/command';
import { IconChevronDown, IconClose } from '@kortix/ui/kortix-icons';

export interface CostFilterOption {
  id: string;
  label: string;
  /** The mark before the label: a workspace icon, a person's avatar. */
  leading?: ReactNode;
}

/**
 * One filter of the Usage page: `Project  All workspaces ▾`. The trigger
 * names the filter in muted text and the current choice in ink. The popover
 * has a search field, the "all" row with how many there are, then the list
 * under its heading. One choice at a time: picking a row applies it and
 * closes; picking the row already chosen goes back to "all".
 */
export function CostFilterSelect({
  label,
  allLabel,
  allLeading,
  groupLabel,
  searchPlaceholder,
  emptyLabel,
  options,
  value,
  onChange,
}: {
  label: string;
  allLabel: string;
  allLeading?: ReactNode;
  groupLabel: string;
  searchPlaceholder: string;
  emptyLabel: string;
  options: readonly CostFilterOption[];
  /** The chosen option's id; null = all. */
  value: string | null;
  onChange: (next: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const selected = value ? options.find((option) => option.id === value) : undefined;
  const needle = search.trim().toLowerCase();
  const visible = needle
    ? options.filter((option) => option.label.toLowerCase().includes(needle))
    : options;

  const choose = (next: string | null) => {
    onChange(next === value ? null : next);
    setOpen(false);
    setSearch('');
  };

  return (
    <CommandPopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch('');
      }}
    >
      <CommandPopoverTrigger>
        <button
          type="button"
          className="hover:bg-hover focus-visible:ring-ring/50 inline-flex h-8 max-w-64 min-w-0 items-center gap-1.5 rounded-md px-2 text-sm outline-none focus-visible:ring-2"
        >
          <span className="text-muted-foreground shrink-0">{label}</span>
          {selected?.leading ?? (selected ? null : allLeading)}
          <span className="text-foreground truncate">{selected?.label ?? allLabel}</span>
          <IconChevronDown aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
        </button>
      </CommandPopoverTrigger>
      <CommandPopoverContent side="bottom" align="end" className="w-72">
        <CommandInput placeholder={searchPlaceholder} value={search} onValueChange={setSearch} />
        <CommandList className="max-h-80">
          <CommandGroup>
            <CommandItem value="__all__" onSelect={() => choose(null)} className="gap-2">
              <Checkbox checked={value === null} tabIndex={-1} aria-hidden="true" />
              {allLeading}
              <span className="min-w-0 flex-1 truncate">{allLabel}</span>
              <span className="text-muted-foreground text-xs tabular-nums">{options.length}</span>
            </CommandItem>
          </CommandGroup>
          {visible.length > 0 ? (
            <CommandGroup heading={groupLabel}>
              {visible.map((option) => (
                <CommandItem
                  key={option.id}
                  value={option.id}
                  onSelect={() => choose(option.id)}
                  className="gap-2"
                >
                  <Checkbox checked={value === option.id} tabIndex={-1} aria-hidden="true" />
                  {option.leading}
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : (
            // The "all" row always matches, so cmdk's own empty state never
            // shows: the no-match line is ours.
            <p className="text-muted-foreground px-3 py-2 text-sm">{emptyLabel}</p>
          )}
        </CommandList>
      </CommandPopoverContent>
    </CommandPopover>
  );
}

/**
 * A filter that is set by drilling in, not picked from a list: `Session
 * d8b66ce8 ×`. It reads like the dropdown triggers beside it; the click
 * clears it, which is the way back to the list it was picked from.
 */
export function CostFilterChip({
  label,
  value,
  title,
  clearLabel,
  onClear,
}: {
  label: string;
  value: string;
  title?: string;
  clearLabel: string;
  onClear: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClear}
      aria-label={`${clearLabel}: ${label} ${value}`}
      title={title}
      className="hover:bg-hover focus-visible:ring-ring/50 inline-flex h-8 max-w-64 min-w-0 items-center gap-1.5 rounded-md px-2 text-sm outline-none focus-visible:ring-2"
    >
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="text-foreground truncate tabular-nums">{value}</span>
      <IconClose aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
    </button>
  );
}
