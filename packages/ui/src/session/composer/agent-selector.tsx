'use client';

import { Button } from '../../primitives/button';
import {
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPopover,
  CommandPopoverContent,
  CommandPopoverTrigger,
  CommandSeparator,
} from '../../primitives/command';
import Hint from '../../primitives/hint';
import { useTranslations } from '../../i18n';
import { useUiHostConfig } from '../../providers/ui-provider';
import { cn } from '../../lib/utils';
import { TRIGGER_CARET_CLASS, triggerVariants } from '../../primitives/trigger-variants';
import type { Agent } from '@kortix/sdk/react';
import { agentDisplayName, isMyKortixAgentName } from '@kortix/shared';
import { CaretDownIcon, CheckIcon } from '@phosphor-icons/react';
import { AgentMark } from '../../internal/components/agent-mark';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { composerSelectableAgents } from './composer-agent-access';
import { primaryAgents as sdkPrimaryAgents } from '@kortix/sdk';

/**
 * A place's own agents, listed first in the picker under `label` (a
 * channel's `#name`); every other agent follows under `restLabel`. Set by a
 * channel's composer (`space-view.tsx`). No provider: one plain list.
 */
export const FeaturedAgentsContext = createContext<{
  label: string;
  restLabel: string;
  names: readonly string[];
} | null>(null);

/**
 * Agents on screen before the popover grows a search field.
 *
 * Seven, the same threshold as the `chat_input` agent control, so both
 * pickers grow a search field at the same roster size. Up to that point the whole set is readable in one glance
 * and a search field is pure chrome — it costs a row of height and a focus
 * stop to filter something the eye has already finished reading. Past it,
 * scanning becomes scrolling and search starts paying for itself.
 */
const SEARCH_MIN_AGENTS = 7;

/**
 * The agent a selector shows: the selected one, even before the roster has it,
 * else the first selectable agent. One rule for the trigger and the chat composer.
 */
export function resolveDisplayedAgentName(primaryAgents: Agent[], selectedAgent: string | null) {
  const current = primaryAgents.find((a) => a.name === selectedAgent);
  return current?.name ?? selectedAgent ?? primaryAgents[0]?.name;
}

/** Is the displayed agent a program agent (`run`)? Its runtime listing names provider `program`: it has no model to pick. */
export function resolveProgramAgent(primaryAgents: Agent[], selectedAgent: string | null): boolean {
  const name = resolveDisplayedAgentName(primaryAgents, selectedAgent);
  return primaryAgents.find((a) => a.name === name)?.model?.providerID === 'program';
}

/** The label `AgentSelector` shows for a selection (null = nothing picked). Other surfaces that name the agent reuse it. */
export function agentDisplayLabel(agents: Agent[], selectedAgent: string | null): string {
  const name = resolveDisplayedAgentName(composerSelectableAgents(agents), selectedAgent);
  if (!name) return 'Agent';
  return agentDisplayName(name, agents.find((a) => a.name === name)?.title);
}

/**
 * The agents a composer picker offers and the name it shows for each. One
 * rule for `AgentSelector` and the `chat_input` control: a host that lists its
 * agents (`offeredAgents`) offers only those and names them with `agentLabels`.
 */
export function useComposerAgentChoices(agents: Agent[], selectedAgent?: string | null, defaultAgent?: string | null) {
  const { offeredAgents, agentLabels } = useUiHostConfig();
  const offered = useMemo(
    () => {
      if (!offeredAgents) return agents;
      const offeredNames = new Set(offeredAgents);
      return agents.filter((a) => offeredNames.has(a.name));
    },
    [agents, offeredAgents],
  );
  // Every agent a person may start; search reaches all of them.
  const startable = useMemo(() => composerSelectableAgents(offered), [offered]);
  // The list leads with primary agents, the one in use and the project default. A host that lists its agents chose them all.
  const primaryAgents = useMemo(
    () => (offeredAgents ? startable : sdkPrimaryAgents(startable, { include: [selectedAgent, defaultAgent] })),
    [offeredAgents, startable, selectedAgent, defaultAgent],
  );
  const label = useCallback(
    (name: string) =>
      agentLabels?.[name] ?? agentDisplayName(name, agents.find((a) => a.name === name)?.title),
    [agentLabels, agents],
  );
  return { offered, primaryAgents, startable, label, agentLabels };
}

export function AgentSelector({
  agents,
  selectedAgent,
  onSelect,
  disabled = false,
  triggerLabelClassName,
  unavailableHint,
  open: controlledOpen,
  onOpenChange,
  compact = false,
  appearance = 'chip',
  popoverAlign = 'start',
  defaultAgent,
}: {
  /** The project's default agent: the list keeps it beside the primary agents. */
  defaultAgent?: string | null;
  /** The trigger shows the agent's tile alone, no caret; the name is its tooltip. */
  compact?: boolean;
  agents: Agent[];
  selectedAgent: string | null;
  onSelect: (agentName: string | null) => void;
  disabled?: boolean;
  triggerLabelClassName?: string;
  /**
   * Why there is nothing to pick — shown as the tooltip on the inert trigger.
   *
   * Set only for a roster that loaded EMPTY because this user holds no agent
   * grant. An empty list with no hint is the ordinary not-loaded-yet state and
   * says nothing, because there is nothing true to say yet.
   */
  unavailableHint?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * `chip` is the composer's borderless toolbar chip. `field` is a form field:
   * the full-width `h-9` box every `SelectTrigger` in a form draws, so the
   * picker reads as one more field instead of a chip inside a frame.
   */
  appearance?: 'chip' | 'field';
  /** Which edge of the trigger the list lines up with. A field at the right of a settings row opens at its end. */
  popoverAlign?: 'start' | 'end';
}) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const t = useTranslations('threads');
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;
  const [search, setSearch] = useState('');

  const { offered, primaryAgents, startable, label, agentLabels } = useComposerAgentChoices(agents, selectedAgent, defaultAgent);

  // A `flash` state, a `prevAgentRef` feeding it, two effects and a 400ms
  // timer used to live here. Nothing ever READ `flash` — it was written on
  // every agent change and rendered nowhere, so the whole apparatus bought a
  // re-render and a timer per selection and showed the user nothing.

  useEffect(() => {
    if (!open) setSearch('');
  }, [open]);

  const filteredPrimary = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return primaryAgents;
    // A search reaches background agents too: the list hides them, it never locks them away.
    return startable.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        (agentLabels?.[a.name] ?? '').toLowerCase().includes(q) ||
        (a.title ?? '').toLowerCase().includes(q) ||
        (a.description || '').toLowerCase().includes(q),
    );
  }, [primaryAgents, startable, search, agentLabels]);

  const filteredMeta = useMemo(
    () => filteredPrimary.filter((a) => isMyKortixAgentName(a.name)),
    [filteredPrimary],
  );
  const filteredProject = useMemo(
    () => filteredPrimary.filter((a) => !isMyKortixAgentName(a.name)),
    [filteredPrimary],
  );
  // The place's agents, in its order, then every other agent.
  const featured = useContext(FeaturedAgentsContext);
  const filteredFeatured = useMemo(
    () =>
      (featured?.names ?? []).flatMap((name) => {
        const agent = filteredPrimary.find((a) => a.name === name);
        return agent ? [agent] : [];
      }),
    [featured, filteredPrimary],
  );

  // Keyed off the FULL list, never the filtered one: deriving it from
  // `filteredPrimary` would make the field that is doing the filtering vanish
  // the moment a query narrowed the list past the threshold, taking the
  // user's own query with it.
  // Also whenever the list hides a background agent: search is the way to it.
  const showSearch = startable.length >= SEARCH_MIN_AGENTS || startable.length > primaryAgents.length;

  // The trigger names the agent that will RUN, which is `selectedAgent` even
  // when the roster does not (yet) contain it: a session bound to `kortix`
  // must read "Kortix" while the roster query is still in flight, not whatever
  // happens to be first in someone else's list. The `primaryAgents[0]`
  // fallback stays only for a truly unresolved selection (no name at all),
  // matching the resolver's own first-accessible pre-selection.
  const displayedName = resolveDisplayedAgentName(startable, selectedAgent);
  const displayName = displayedName ? label(displayedName) : agentDisplayLabel(offered, selectedAgent);
  // The trigger leads with the agent's pixel mark, the same face it has on the
  // Agents page and in every row below. Only for a real agent: a placeholder
  // name such as a trigger's `default` would get a mark of its own, and that
  // face would belong to no agent.
  const triggerMark =
    displayedName && startable.some((agent) => agent.name === displayedName) ? (
      <AgentMark slug={displayedName} />
    ) : null;
  const field = appearance === 'field';
  const fieldTrigger = (caret: boolean, props: { disabled?: boolean; 'aria-label'?: string }) => (
    <button type="button" className={cn(triggerVariants(), 'h-9 w-full')} {...props}>
      <span className="flex min-w-0 items-center gap-2">
        {triggerMark}
        <span className="truncate">{displayName}</span>
      </span>
      {caret ? <CaretDownIcon className={cn(TRIGGER_CARET_CLASS, 'size-4')} /> : null}
    </button>
  );

  /**
   * One agent: its mark and its name on one line, and a check when it is the
   * one in use (the same mark the `chat_input` picker's `ChoiceRow` draws). No description: the name is what a user scans for,
   * and a second line per row doubled the list's height for text nobody reads
   * while switching. My Kortix still sorts first, behind a separator.
   */
  const renderAgentItem = (agent: Agent) => {
    const isSelected =
      selectedAgent === agent.name || (!selectedAgent && agent === primaryAgents[0]);
    return (
      <CommandItem
        key={agent.name}
        value={`agent-${agent.name}`}
        className={cn('gap-2', isSelected && 'bg-primary/[0.06]')}
        onSelect={() => {
          onSelect(agent.name);
          setOpen(false);
        }}
      >
        <AgentMark slug={agent.name} size={14} />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm">{label(agent.name)}</span>
        {isSelected ? <CheckIcon aria-hidden className="text-foreground size-3.5 shrink-0" /> : null}
      </CommandItem>
    );
  };

  /**
   * Nothing to pick from.
   *
   * The SAME trigger as the loaded state and as the model picker beside it —
   * same variant, size, radius, label slot and caret — just inert and muted.
   * It is deliberately not a wide pill, a banner, or an icon of its own: an
   * empty picker is still a picker, and the composer's bottom rail is a row of
   * sibling controls, not a place to put a notice. The reason lives in the
   * tooltip, and on the send button's tooltip, which is where a user who wants
   * it goes.
   *
   * The tooltip hangs off a `<span>` rather than the button: a disabled button
   * takes no pointer events, so a `Hint` wrapped straight around it would never
   * open — in exactly the state where its words matter.
   */
  if (primaryAgents.length === 0) {
    const trigger = field ? (
      fieldTrigger(false, { disabled: true, 'aria-label': unavailableHint ?? undefined })
    ) : (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled
        aria-label={unavailableHint ?? undefined}
      >
        <span className={cn('max-w-[100px] truncate', triggerLabelClassName)}>{displayName}</span>
        <CaretDownIcon className="size-3" />
      </Button>
    );
    if (!unavailableHint) return trigger;
    return (
      <Hint side="top" label={unavailableHint}>
        <span className="inline-flex">{trigger}</span>
      </Hint>
    );
  }

  /**
   * An inert picker: this host offered the roster but the control is read-only
   * (a settings form the caller cannot write). The trigger stays — the agent
   * that would run must remain visible — but it stops pretending to be
   * interactive: no caret (the one cue that read as "opens a menu"), the muted
   * text every inert control on this rail wears, and the disabled attribute.
   */
  if (disabled) {
    if (field) return fieldTrigger(false, { disabled: true });
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled
      >
        {triggerMark}
        <span className={cn('max-w-[100px] truncate', triggerLabelClassName)}>{displayName}</span>
      </Button>
    );
  }

  const trigger = (
    <CommandPopoverTrigger>
      {field ? (
        fieldTrigger(true, { 'aria-label': t('selectAgent') })
      ) : (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={compact ? `${t('selectAgent')}: ${displayName}` : t('selectAgent')}
      >
        {compact ? (
          // The mark alone: the name is the tooltip and the menu's checked row.
          // A placeholder name has no mark, so it shows as text.
          triggerMark ?? <span className={cn('max-w-[100px] truncate', triggerLabelClassName)}>{displayName}</span>
        ) : (
          <>
            {triggerMark}
            <span className={cn('max-w-[100px] truncate', triggerLabelClassName)}>{displayName}</span>
            <CaretDownIcon
              className={cn(
                'size-3 transition-transform duration-moderate ease-out',
                open && 'rotate-180',
              )}
            />
          </>
        )}
      </Button>
      )}
    </CommandPopoverTrigger>
  );

  return (
    <CommandPopover open={open} onOpenChange={setOpen}>
      {compact ? (
        <Hint side="top" label={displayName}>
          {trigger}
        </Hint>
      ) : (
        trigger
      )}

      {/* `min(...)`, not a hard `300px`: on a 320px viewport a fixed 300px
          popover plus the trigger's own inset pushed the panel off-screen.
          Same shape `mention-menu.tsx` uses. */}
      <CommandPopoverContent
        side="top"
        align={popoverAlign}
        sideOffset={8}
        className="w-[min(16rem,calc(100vw-1.5rem))]"
      >
        {/*
          A search field over four agents is a control that costs a row of
          chrome to save nobody any time — the whole list is already on screen
          and readable in one glance. It only earns its place once the list
          outgrows the popover and scanning turns into scrolling.

          It stays MOUNTED either way, just visually hidden, and that is
          deliberate: cmdk drives arrow-key navigation from a keydown handler
          on its own root, and the input is the only focusable descendant
          inside it. Unmounting it would leave focus on the popover content
          — the parent — where keydown never reaches cmdk at all, so
          the arrow keys would silently stop working on exactly the short
          lists this is meant to simplify.
        */}
        <div className={showSearch ? undefined : 'sr-only'}>
          <CommandInput
            compact
            placeholder={tHardcodedUi.raw(
              'componentsSessionSessionChatInput.line231JsxAttrPlaceholderSearchAgents',
            )}
            value={search}
            onValueChange={setSearch}
          />
        </div>

        <CommandList className="max-h-[320px]">
          {/*
            ONE group, no heading — and the group is not optional dressing.
            `CommandPopoverContent` forces `[data-slot=command-list]:py-0` and
            gives `[data-slot=command-group]` its `py-1`, so the GROUP is what
            carries this popover's vertical inset. Dropping it (and padding the
            list instead) loses that fight on specificity — a descendant
            selector beats a plain class — and the rows end up flush against
            the popover's top and bottom edges.

            The heading is what goes, not the group. The row's own badge
            carries the type, so a heading would repeat it — and with no meta
            agents (the common case) it captioned a single group with a lone
            "Agents" label that told the reader nothing they could not see.
            Meta agents are ordered first, so the grouping still reads without
            being announced.
          */}
          {filteredFeatured.length > 0 && featured ? (
            // Two groups, so each earns its heading: the place's agents, then the rest.
            <>
              <CommandGroup
                forceMount
                heading={featured.label}
                className="[&_[cmdk-group-items]]:flex [&_[cmdk-group-items]]:flex-col [&_[cmdk-group-items]]:gap-px"
              >
                {filteredFeatured.map((agent) => renderAgentItem(agent))}
              </CommandGroup>
              {filteredPrimary.length > filteredFeatured.length && (
                <CommandGroup
                  forceMount
                  heading={featured.restLabel}
                  className="[&_[cmdk-group-items]]:flex [&_[cmdk-group-items]]:flex-col [&_[cmdk-group-items]]:gap-px"
                >
                  {filteredPrimary
                    .filter((agent) => !filteredFeatured.includes(agent))
                    .map((agent) => renderAgentItem(agent))}
                </CommandGroup>
              )}
            </>
          ) : filteredPrimary.length > 0 && (
            // `gap-px` between rows: a selected row and a hovered row next to it
            // otherwise draw one merged grey block.
            <CommandGroup
              forceMount
              className="[&_[cmdk-group-items]]:flex [&_[cmdk-group-items]]:flex-col [&_[cmdk-group-items]]:gap-px"
            >
              {filteredMeta.map((agent) => renderAgentItem(agent))}
              {filteredMeta.length > 0 && filteredProject.length > 0 && (
                <CommandSeparator className="my-1" />
              )}
              {filteredProject.map((agent) => renderAgentItem(agent))}
            </CommandGroup>
          )}

          {/* No results */}
          {filteredPrimary.length === 0 && search.trim() && (
            <div className="text-muted-foreground py-8 text-center text-xs">
              {tHardcodedUi.raw(
                'componentsSessionSessionChatInput.line273JsxTextNoAgentsMatchLdquo',
              )}
              {search.trim()}
              {tHardcodedUi.raw('componentsSessionSessionChatInput.line273JsxTextRdquo')}
            </div>
          )}
        </CommandList>
      </CommandPopoverContent>
    </CommandPopover>
  );
}
