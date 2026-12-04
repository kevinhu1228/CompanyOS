'use client';

import type { Bot, BotVisibility } from '@kortix/sdk';
import { useCreateBot } from '@kortix/sdk/react';
import { CaretDownIcon, MagnifyingGlassIcon, PlusIcon } from '@phosphor-icons/react';
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { Modal, ModalContent, ModalDescription, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Textarea } from '../../primitives/textarea';
import { successToast } from '../../primitives/toast';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { PixelMarkTile } from './bot-status';
import { BOT_TEMPLATES, botTemplateMarkSlug, findBotTemplate, matchesBotTemplate, type BotTemplate } from './bot-templates';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;
const INSTRUCTIONS_MAX = 20_000;

/** The first row of the picker: no template, the Bot works out its job from its name. */
export const SCRATCH = 'scratch';
/** The "Show all templates" row: a picker option, so the arrow keys and Enter reach it. */
const MORE = 'more';
/** Templates listed before "Show all templates". A search lists every match. */
const COLLAPSED_COUNT = 6;

type Step = 'pick' | 'form';

/**
 * "New bot", in two steps in one two-pane dialog (about 56rem wide from `lg`).
 *
 * The left pane is a muted preview card: the selected template's mark, name
 * and one line, or a composition of marks for "Start from scratch". It stays
 * on both steps, so the form always shows what it was filled from. Below
 * `lg` the preview hides and the right pane takes the full width.
 *
 * 1. Pick: a search field (focused on open), then one row per option:
 *    "Start from scratch", the first templates and "Show all templates". The
 *    list scrolls in a `FadedScrollArea`. Arrow keys and pointer movement
 *    move the selection (and the preview); Enter or Continue goes on.
 * 2. Form: name, description, instructions and who can use it, filled in
 *    from the template and editable. Back keeps the selection.
 *
 * `startTemplateId` opens the dialog at step 2 with that template (the
 * template library's Create, the shortcuts on the empty Bots page). Every
 * error stays in the dialog. On success the dialog closes and `onCreated`
 * opens the new Bot.
 */
export function CreateBotDialog({
  projectId,
  open,
  onOpenChange,
  onCreated,
  startTemplateId = null,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (bot: Bot) => void;
  startTemplateId?: string | null;
}) {
  const t = useTranslations('botPage.create');
  const id = useId();
  const create = useCreateBot(projectId);
  const pending = create.isPending;

  const [step, setStep] = useState<Step>('pick');
  const [selected, setSelected] = useState<string>(SCRATCH);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  const [visibility, setVisibility] = useState<BotVisibility>('private');
  const [error, setError] = useState<'empty' | 'failed' | null>(null);
  // The row the form was filled from: Back, then Continue on the same row, keeps the edits.
  const [filledFrom, setFilledFrom] = useState<string | null>(null);

  const fill = (templateId: string) => {
    const template = findBotTemplate(templateId);
    setFilledFrom(templateId);
    setName(template?.name ?? '');
    setDescription(template?.description ?? '');
    setInstructions(template?.instructions ?? '');
    setError(null);
  };

  // Each time the dialog opens: step 1, or step 2 with the requested template.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      const start = findBotTemplate(startTemplateId);
      setQuery('');
      setVisibility('private');
      setSelected(start?.id ?? SCRATCH);
      // A template past the first rows opens the full list, so Back shows its row.
      setExpanded(!!start && BOT_TEMPLATES.indexOf(start) >= COLLAPSED_COUNT);
      if (start) fill(start.id);
      else setFilledFrom(null);
      setStep(start ? 'form' : 'pick');
    }
  }

  const close = () => {
    if (pending) return;
    onOpenChange(false);
  };

  const proceed = (templateId: string) => {
    setSelected(templateId);
    if (templateId !== filledFrom) fill(templateId);
    setStep('form');
  };

  const submit = () => {
    if (pending) return;
    if (!name.trim()) return setError('empty');
    create.mutate(
      {
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        visibility,
      },
      {
        onSuccess: (bot) => {
          onOpenChange(false);
          successToast(t('created'));
          onCreated(bot);
        },
        onError: () => setError('failed'),
      },
    );
  };

  // "Show all templates" has no preview: the card keeps the last real row.
  const [previewId, setPreviewId] = useState<string>(SCRATCH);
  if (selected !== MORE && selected !== previewId) setPreviewId(selected);
  const previewTemplate = findBotTemplate(previewId) ?? null;

  return (
    <Modal open={open} onOpenChange={(next) => !next && close()}>
      <ModalContent
        variant="base"
        className="flex max-h-[90dvh] flex-col space-y-0 overflow-hidden lg:h-auto lg:max-w-4xl"
        showCloseButton={!pending}
      >
        <div className="flex min-h-0 flex-1 gap-2 p-2">
          <TemplatePreview template={previewTemplate} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {step === 'pick' ? (
              <TemplatePicker
                projectId={projectId}
                query={query}
                onQueryChange={setQuery}
                expanded={expanded}
                onExpand={() => setExpanded(true)}
                selected={selected}
                onSelect={setSelected}
                onContinue={proceed}
                onLeave={close}
              />
            ) : (
              <form
                className="flex min-h-0 flex-1 flex-col"
                onSubmit={(event) => {
                  event.preventDefault();
                  submit();
                }}
              >
                <PaneHeader title={t('title')} description={t('description')} />
                <FadedScrollArea
                  fadeColor="from-background"
                  fadeSize="6"
                  rootClassName="min-h-0 flex-1"
                  className="h-full min-h-0"
                >
                  <FieldGroup className="gap-5 px-4 pt-1 pb-4">
                    <Field className="gap-1.5">
                      <FieldLabel htmlFor={`${id}-name`}>{t('nameLabel')}</FieldLabel>
                      <Input
                        id={`${id}-name`}
                        autoComplete="off"
                        autoFocus
                        value={name}
                        maxLength={NAME_MAX}
                        placeholder={t('namePlaceholder')}
                        aria-invalid={error === 'empty' ? true : undefined}
                        aria-describedby={error ? `${id}-error` : undefined}
                        disabled={pending}
                        onChange={(event) => {
                          setName(event.target.value);
                          if (error) setError(null);
                        }}
                      />
                    </Field>
                    <Field className="gap-1.5">
                      <FieldLabel htmlFor={`${id}-description`}>{t('descriptionLabel')}</FieldLabel>
                      <Input
                        id={`${id}-description`}
                        autoComplete="off"
                        value={description}
                        maxLength={DESCRIPTION_MAX}
                        placeholder={t('descriptionPlaceholder')}
                        disabled={pending}
                        onChange={(event) => setDescription(event.target.value)}
                      />
                    </Field>
                    <Field className="gap-1.5">
                      <FieldLabel htmlFor={`${id}-instructions`}>{t('instructionsLabel')}</FieldLabel>
                      <Textarea
                        id={`${id}-instructions`}
                        value={instructions}
                        maxLength={INSTRUCTIONS_MAX}
                        minHeight={96}
                        maxHeight={240}
                        placeholder={t('instructionsPlaceholder')}
                        disabled={pending}
                        onChange={(event) => setInstructions(event.target.value)}
                      />
                    </Field>
                    <Field className="gap-1.5">
                      <FieldLabel htmlFor={`${id}-visibility`}>{t('visibilityLabel')}</FieldLabel>
                      <Select
                        value={visibility}
                        onValueChange={(next) => setVisibility(next as BotVisibility)}
                        disabled={pending}
                      >
                        <SelectTrigger id={`${id}-visibility`} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="private">{t('visibilityPrivate')}</SelectItem>
                          <SelectItem value="workspace">{t('visibilityWorkspace')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                    {error ? (
                      <FieldDescription id={`${id}-error`} className="text-destructive" aria-live="polite">
                        {error === 'empty' ? t('nameRequired') : t('failed')}
                      </FieldDescription>
                    ) : null}
                  </FieldGroup>
                </FadedScrollArea>
                <PaneFooter>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setStep('pick')} disabled={pending}>
                    {t('back')}
                  </Button>
                  <Button type="submit" size="sm" disabled={pending} aria-busy={pending || undefined}>
                    {pending ? <Loading className="size-4 shrink-0" /> : null}
                    {t('submit')}
                  </Button>
                </PaneFooter>
              </form>
            )}
          </div>
        </div>
      </ModalContent>
    </Modal>
  );
}

/** The right pane's title and its one fact line. `pr-10` clears the close button. */
function PaneHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="shrink-0 space-y-1 px-4 pt-4 pr-10 pb-4">
      <ModalTitle className="text-lg font-medium">{title}</ModalTitle>
      <ModalDescription className="text-pretty">{description}</ModalDescription>
    </div>
  );
}

/** The right pane's actions at its bottom edge; the main action last. */
function PaneFooter({ children }: { children: ReactNode }) {
  return <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-2">{children}</div>;
}

/** One row of the picker: "Start from scratch", a template, or "Show all templates". */
interface PickerEntry {
  id: string;
  name: string;
  tagline: string | null;
  mark: ReactNode;
}

/** Step 1. Focus stays in the search field; it moves the selection with the arrow keys. */
function TemplatePicker({
  projectId,
  query,
  onQueryChange,
  expanded,
  onExpand,
  selected,
  onSelect,
  onContinue,
  onLeave,
}: {
  projectId: string;
  query: string;
  onQueryChange: (query: string) => void;
  expanded: boolean;
  onExpand: () => void;
  selected: string;
  onSelect: (id: string) => void;
  onContinue: (id: string) => void;
  onLeave: () => void;
}) {
  const t = useTranslations('botPage.create');
  const tBot = useTranslations('botPage');
  const pathname = useUiPathname();
  const listId = useId();
  const optionRefs = useRef(new Map<string, HTMLDivElement>());
  const templatesHref = uiRoutes().botTemplates?.(projectId) ?? null;

  const glyphSlot = (glyph: ReactNode) => (
    <span className="text-muted-foreground flex size-5 shrink-0 items-center justify-center">{glyph}</span>
  );
  const scratch: PickerEntry = {
    id: SCRATCH,
    name: t('scratchName'),
    tagline: t('scratchTagline'),
    mark: glyphSlot(<PlusIcon className="size-4" />),
  };
  const more: PickerEntry = {
    id: MORE,
    name: t('showAll'),
    tagline: null,
    mark: glyphSlot(<CaretDownIcon className="size-4" />),
  };

  const searching = query.trim().length > 0;
  const matches = useMemo(() => BOT_TEMPLATES.filter((tpl) => matchesBotTemplate(tpl, query)), [query]);
  const collapsed = !searching && !expanded && matches.length > COLLAPSED_COUNT;
  const shown = collapsed ? matches.slice(0, COLLAPSED_COUNT) : matches;
  const toEntry = (template: BotTemplate): PickerEntry => ({
    id: template.id,
    name: template.name,
    tagline: template.tagline,
    mark: <PixelMarkTile slug={botTemplateMarkSlug(template)} size={14} tile={20} />,
  });
  // A search hides "Start from scratch" only when it does not match its name.
  const scratchShown = !searching || t('scratchName').toLowerCase().includes(query.trim().toLowerCase());
  const order = [...(scratchShown ? [scratch] : []), ...shown.map(toEntry), ...(collapsed ? [more] : [])];
  // A selection the search hides falls back to the first row, so Enter never continues with a hidden one.
  const current = order.find((entry) => entry.id === selected) ?? order[0] ?? null;

  // A new query selects its first row, so the preview always shows the highlighted row.
  const changeQuery = (next: string) => {
    onQueryChange(next);
    const needle = next.trim().toLowerCase();
    if (!needle || t('scratchName').toLowerCase().includes(needle)) return onSelect(SCRATCH);
    const first = BOT_TEMPLATES.find((tpl) => matchesBotTemplate(tpl, next));
    if (first) onSelect(first.id);
  };

  const move = (to: PickerEntry | undefined) => {
    if (!to) return;
    onSelect(to.id);
    optionRefs.current.get(to.id)?.scrollIntoView({ block: 'nearest' });
  };

  const activate = (entryId: string) => {
    if (entryId === MORE) {
      // The first template the expanded list adds takes the selection.
      onExpand();
      const next = matches[COLLAPSED_COUNT];
      if (next) onSelect(next.id);
      return;
    }
    onSelect(entryId);
    onContinue(entryId);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!current) return;
    const index = order.findIndex((entry) => entry.id === current.id);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(order[Math.min(index + 1, order.length - 1)]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(order[Math.max(index - 1, 0)]);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activate(current.id);
    }
  };

  return (
    <>
      <PaneHeader title={t('pickTitle')} description={t('pickDescription')} />
      <div className="shrink-0 px-4 pb-2">
        <InputGroupSearch>
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            size="sm"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            aria-controls={listId}
            aria-activedescendant={current ? `${listId}-${current.id}` : undefined}
            role="combobox"
            aria-expanded
            aria-autocomplete="list"
            autoComplete="off"
            autoFocus
          />
          {query ? <InputGroupSearchClear aria-label={t('clearSearch')} onClick={() => changeQuery('')} /> : null}
        </InputGroupSearch>
      </div>
      <FadedScrollArea
        fadeColor="from-background"
        fadeSize="6"
        rootClassName="min-h-0 flex-1 lg:h-80 lg:flex-none"
        className="h-full min-h-0"
      >
        <div id={listId} role="listbox" aria-label={t('templatesLabel')} className="space-y-px px-2 pb-2">
          {order.map((entry) => {
            const active = entry.id === current?.id;
            return (
              <div
                key={entry.id}
                id={`${listId}-${entry.id}`}
                ref={(node) => {
                  if (node) optionRefs.current.set(entry.id, node);
                  else optionRefs.current.delete(entry.id);
                }}
                role="option"
                aria-selected={active}
                className={cn(
                  // No transition: the arrow keys move this fill, and keyboard moves never animate.
                  'flex h-9 cursor-pointer items-center gap-2.5 rounded-md px-2',
                  active ? 'bg-active' : 'hover:bg-hover',
                )}
                // Pointer movement, not enter: a list that scrolls under a still pointer keeps the keyboard's row.
                // "Show all templates" has no preview: hovering it keeps the previewed row.
                onPointerMove={() => {
                  if (!active && entry.id !== MORE) onSelect(entry.id);
                }}
                onClick={() => activate(entry.id)}
              >
                {entry.mark}
                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span
                    className={cn(
                      'shrink-0 truncate text-sm',
                      entry.id === MORE ? 'text-muted-foreground' : 'text-foreground',
                    )}
                  >
                    {entry.name}
                  </span>
                  {entry.tagline ? (
                    <span className="text-muted-foreground min-w-0 truncate text-sm">{entry.tagline}</span>
                  ) : null}
                </span>
              </div>
            );
          })}
          {order.length === 0 ? (
            <p className="text-muted-foreground px-2 py-6 text-center text-sm">{t('noMatch')}</p>
          ) : null}
        </div>
      </FadedScrollArea>
      <PaneFooter>
        {templatesHref && pathname !== templatesHref ? (
          <Button asChild variant="ghost" size="sm" className="text-muted-foreground">
            <Link href={templatesHref} prefetch onClick={onLeave}>
              {tBot('viewTemplates')}
            </Link>
          </Button>
        ) : (
          <span />
        )}
        <Button
          type="button"
          size="sm"
          disabled={!current}
          onClick={() => {
            if (current) activate(current.id);
          }}
        >
          {t('continue')}
        </Button>
      </PaneFooter>
    </>
  );
}

/** The marks of "Start from scratch": five template faces, the largest in the middle. */
const SCRATCH_COMPOSITION = [
  { index: 3, size: 14, tile: 32 },
  { index: 6, size: 28, tile: 48 },
  { index: 0, size: 42, tile: 72 },
  { index: 9, size: 28, tile: 48 },
  { index: 12, size: 14, tile: 32 },
] as const;

/**
 * From `lg`: the left pane, a muted card with the selected template's large
 * mark, its name and one line. For "Start from scratch", a composition of
 * marks and what an empty Bot is.
 */
function TemplatePreview({ template }: { template: BotTemplate | null }) {
  const t = useTranslations('botPage.create');
  return (
    <aside
      aria-live="polite"
      className="bg-muted hidden w-5/12 shrink-0 flex-col items-center justify-center gap-6 rounded-lg px-8 py-10 text-center lg:flex"
    >
      {template ? (
        <PixelMarkTile slug={botTemplateMarkSlug(template)} size={56} tile={104} />
      ) : (
        <div aria-hidden className="flex h-26 items-center gap-2">
          {SCRATCH_COMPOSITION.map(({ index, size, tile }) => {
            const face = BOT_TEMPLATES[index % BOT_TEMPLATES.length];
            return face ? <PixelMarkTile key={index} slug={botTemplateMarkSlug(face)} size={size} tile={tile} /> : null;
          })}
        </div>
      )}
      <div className="max-w-72 space-y-1.5">
        <p className="text-foreground text-lg font-medium text-balance">{template ? template.name : t('customTitle')}</p>
        <p className="text-muted-foreground text-sm text-pretty">
          {template ? template.description : t('scratchDescription')}
        </p>
      </div>
    </aside>
  );
}
