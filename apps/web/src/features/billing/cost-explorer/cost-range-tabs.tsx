'use client';

import { useState } from 'react';
import type { DateRange } from 'react-day-picker';

import { Calendar } from '@kortix/ui/calendar';
import {
  nextRangeDraft,
  resolvePreset,
  toCalendarSelection,
  toUtcDayRange,
  type CostRange,
  type CostRangePreset,
} from '@kortix/ui/date-range-picker';
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';

import { useTranslations } from '@/i18n/use-translations';

const PRESETS: readonly Exclude<CostRangePreset, 'custom'>[] = ['24h', '7d', '30d', '90d'];

/**
 * The period control: one row of short presets and a Custom tab. Custom opens
 * a range calendar under itself; the first click marks the start, the second
 * commits the range. A preset is resolved against the click instant, the same
 * way the old picker did, so the explorer's clock anchor still moves only on
 * an explicit range change.
 */
export function CostRangeTabs({
  value,
  onChange,
}: {
  value: CostRange;
  onChange: (next: CostRange) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange | undefined>(undefined);
  const selected: DateRange = draft ?? toCalendarSelection(value);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setDraft(undefined);
  };

  const handleCalendarSelect = (_range: DateRange | undefined, day: Date) => {
    const step = nextRangeDraft(draft, day);
    if (step.kind === 'pending') {
      setDraft(step.draft);
      return;
    }
    setDraft(undefined);
    onChange(toUtcDayRange(step.from, step.to));
    setOpen(false);
  };

  return (
    <Tabs
      value={value.preset}
      onValueChange={(next) => {
        if (next === 'custom') return;
        onChange(resolvePreset(next as Exclude<CostRangePreset, 'custom'>, new Date()));
      }}
    >
      <TabsList type="secondary" size="xs" aria-label={tI18nComplete.raw('text0a5d5c335cd8')}>
        {PRESETS.map((preset) => (
          <TabsTrigger key={preset} value={preset} className="tabular-nums">
            {preset}
          </TabsTrigger>
        ))}
        <Popover open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger asChild>
            <TabsTrigger value="custom">
              {tI18nComplete.raw('text494ca78f7374')}
            </TabsTrigger>
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={8} className="w-auto p-0">
            <Calendar
              mode="range"
              selected={selected}
              onSelect={handleCalendarSelect}
              defaultMonth={selected.from}
            />
          </PopoverContent>
        </Popover>
      </TabsList>
    </Tabs>
  );
}
