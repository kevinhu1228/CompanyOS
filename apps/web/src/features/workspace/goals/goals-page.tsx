'use client';

import { useLocale, useTranslations } from '@/i18n/use-translations';
import type { ProjectGoal } from '@kortix/sdk';
import { useProjectConfig, useProjectGoals } from '@kortix/sdk/react';
import { useUiViewerId } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { CountBadge } from '@kortix/ui/count-badge';
import { EmptyArt } from '@kortix/ui/empty-art';
import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { InputGroupSearch, InputGroupSearchClear, InputGroupSearchIcon, InputGroupSearchInput } from '@kortix/ui/input-group';
import { Skeleton } from '@kortix/ui/skeleton';
import { SortMenu, useStoredSort } from '@kortix/ui/sort-menu';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';
import {
  ALL_SPACES,
  goalAssignedTo,
  GoalCriteriaProgress,
  goalHref,
  goalIconState,
  goalNeedsAttention,
  goalNeedsYou,
  goalPaused,
  goalProgress,
  GoalStatusIcon,
  ProjectPageHeader,
  spaceFilterLabel,
  SpaceFilterTabs,
  spaceScope,
  useGoalClock,
  useGoalPerson,
  useGoalStateText,
  useSpaceFilter,
  useSpacesEnabled,
} from '@kortix/ui/workspace';
import { MagnifyingGlassIcon, PlusIcon, TargetIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { GoalStarter } from './goal-starter';
import { NewGoalModal } from './new-goal-modal';

type GoalSort = 'activity' | 'name' | 'created';
const GOAL_SORTS: GoalSort[] = ['activity', 'name', 'created'];

/** Goals in the picked order; each group below keeps it. */
function sortGoals(goals: ProjectGoal[], sort: GoalSort): ProjectGoal[] {
  const sorted = [...goals];
  if (sort === 'name') {
    return sorted.sort((a, b) => a.record.title.localeCompare(b.record.title, undefined, { sensitivity: 'base' }));
  }
  const at = (goal: ProjectGoal) => (sort === 'created' ? goal.record.created_at : goal.record.updated_at);
  return sorted.sort((a, b) => at(b).localeCompare(at(a)));
}

/**
 * /workspaces/[id]/goals — every goal the API lets the viewer read (their own,
 * the ones assigned to them, the ones in folders shared with them, all of
 * them for a project admin), grouped by who acts
 * next: the goals that need the viewer, the ones with a problem, the ones the
 * agent is working, the paused ones, and the closed ones. Each row says in
 * one sentence where the goal stands and what happens next
 * (`useGoalStateText`, the same sentence the goal's page leads with), and
 * re-reads every 60 seconds (`useProjectGoals`), so an overdue wake shows up
 * without a reload. "Assigned to me" keeps the goals assigned to the viewer.
 */
export function GoalsPage({ projectId }: { projectId: string }) {
  const t = useTranslations('goals');
  const tSpaces = useTranslations('spaces');
  const goals = useProjectGoals(projectId);
  const config = useProjectConfig(projectId);
  // A goal sits in its bound space, else its agent's space, else Project-wide.
  // Spaces are Work in progress: with `chat` off every goal is project-wide.
  const spacesOn = useSpacesEnabled(projectId);
  const { spaces, groups, spaceOf } = spaceScope(
    goals.data ?? [],
    config,
    spacesOn,
    (goal: ProjectGoal) => goal.goal,
  );
  const labels = new Map(groups.map((group) => [group.name, group.label]));
  const [space, setSpace] = useSpaceFilter(projectId);
  const viewerId = useUiViewerId();
  const [mine, setMine] = useState(false);
  // `?new=1` (the sidebar panel's +) opens New goal on arrival; the parameter then leaves the URL.
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const askedNew = searchParams.get('new') === '1';
  const [creating, setCreating] = useState(askedNew);
  // Also when the page is already open: each new `?new=1` opens it once.
  const [seenNew, setSeenNew] = useState(askedNew);
  if (askedNew !== seenNew) {
    setSeenNew(askedNew);
    if (askedNew) setCreating(true);
  }
  useEffect(() => {
    if (!askedNew) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete('new');
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [askedNew, pathname, router, searchParams]);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useStoredSort<GoalSort>('kortix:goals-sort', GOAL_SORTS, 'activity');
  const tSort = useTranslations('listSort');
  const tCommon = useTranslations('common');
  const sortLabel: Record<GoalSort, string> = {
    activity: tSort('lastActivity'),
    name: tSort('name'),
    created: tSort('created'),
  };
  const query = search.trim().toLowerCase();
  const all = sortGoals(
    (goals.data ?? []).filter(
      (goal) =>
        (space === ALL_SPACES || spaceOf(goal) === space) &&
        (!mine || goalAssignedTo(goal, viewerId)) &&
        (!query ||
          goal.record.title.toLowerCase().includes(query) ||
          goal.record.summary.toLowerCase().includes(query)),
    ),
    sort,
  );
  const spaceLabel = (goal: ProjectGoal) =>
    spacesOn && space === ALL_SPACES ? labels.get(spaceOf(goal)) : undefined;
  const needsYou = all.filter(goalNeedsYou);
  const attention = all.filter(goalNeedsAttention);
  const paused = all.filter(goalPaused);
  const working = all.filter(
    (g) =>
      g.health.state !== 'closed' && !goalNeedsYou(g) && !goalNeedsAttention(g) && !goalPaused(g),
  );
  const closed = all.filter((g) => g.health.state === 'closed');
  const hasGoals = (goals.data ?? []).length > 0;
  const newGoal = (
    <Button
      size="sm"
      className="gap-1.5"
      onClick={() => setCreating(true)}
      data-testid="goals-new"
    >
      <PlusIcon className="size-3.5 shrink-0" aria-hidden />
      {t('newGoal')}
    </Button>
  );

  return (
    <div className="flex h-svh flex-col overflow-hidden">
      <ProjectPageHeader title={t('title')}>
        {hasGoals ? (
          <>
            <SortMenu
              value={sort}
              onValueChange={setSort}
              options={GOAL_SORTS.map((mode) => ({ value: mode, label: sortLabel[mode] }))}
              label={tSort('sortBy', { mode: sortLabel[sort] })}
            />
            {newGoal}
          </>
        ) : null}
      </ProjectPageHeader>
      <NewGoalModal projectId={projectId} open={creating} onOpenChange={setCreating} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col gap-8 px-4 py-6 pb-20 md:px-8">
          {goals.isError ? (
            <ErrorState
              size="sm"
              title={t('loadError')}
              action={
                <Button size="sm" variant="outline" onClick={() => goals.refetch()}>
                  {t('retry')}
                </Button>
              }
            />
          ) : goals.isLoading ? (
            <div className="flex flex-col gap-2">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-14 w-full rounded-md" />
              ))}
            </div>
          ) : !hasGoals ? (
            <section
              className="flex flex-col gap-6 pt-4 md:pt-10"
              aria-labelledby="goals-start-title"
              data-testid="goals-empty"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <h2
                  id="goals-start-title"
                  className="text-foreground text-lg font-medium text-balance"
                >
                  {t('galleryTitle')}
                </h2>
                <p className="text-muted-foreground text-sm text-pretty">
                  {t('galleryDescription')}
                </p>
              </div>
              <GoalStarter projectId={projectId} />
            </section>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Tabs
                  value={mine ? 'mine' : 'all'}
                  onValueChange={(value) => setMine(value === 'mine')}
                >
                  <TabsList aria-label={t('assignedToMe')}>
                    <TabsTrigger value="all">{t('allGoals')}</TabsTrigger>
                    <TabsTrigger value="mine">{t('assignedToMe')}</TabsTrigger>
                  </TabsList>
                </Tabs>
                <SpaceFilterTabs
                  spaces={spaces}
                  groups={groups}
                  value={space}
                  onValueChange={setSpace}
                />
                <InputGroupSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none">
                  <InputGroupSearchIcon>
                    <MagnifyingGlassIcon />
                  </InputGroupSearchIcon>
                  <InputGroupSearchInput
                    placeholder={t('search')}
                    aria-label={t('search')}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    variant="popover"
                    size="sm"
                  />
                  {search ? <InputGroupSearchClear aria-label={tCommon('clear')} onClick={() => setSearch('')} /> : null}
                </InputGroupSearch>
              </div>
              {all.length === 0 ? (
                <EmptyState
                  size="sm"
                  media={<EmptyArt icon={TargetIcon} />}
                  title={
                    query
                      ? t('noMatch')
                      : mine
                      ? t('noneAssigned')
                      : t('spaceEmpty', {
                          space: spaceFilterLabel(space, spaces, tSpaces('projectWide')),
                        })
                  }
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setSearch('');
                        if (mine) setMine(false);
                        else setSpace(ALL_SPACES);
                      }}
                    >
                      {t('showAll')}
                    </Button>
                  }
                />
              ) : null}
              <GoalGroup
                projectId={projectId}
                title={t('needsYou')}
                goals={needsYou}
                spaceLabel={spaceLabel}
                countTone="waiting"
              />
              <GoalGroup
                projectId={projectId}
                title={t('needsAttention')}
                goals={attention}
                spaceLabel={spaceLabel}
              />
              <GoalGroup
                projectId={projectId}
                title={t('working')}
                goals={working}
                spaceLabel={spaceLabel}
              />
              <GoalGroup
                projectId={projectId}
                title={t('pausedGroup')}
                goals={paused}
                spaceLabel={spaceLabel}
              />
              <GoalGroup
                projectId={projectId}
                title={t('closed')}
                goals={closed}
                spaceLabel={spaceLabel}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function GoalGroup({
  projectId,
  title,
  goals,
  spaceLabel,
  countTone = 'neutral',
}: {
  projectId: string;
  title: string;
  goals: ProjectGoal[];
  countTone?: 'waiting' | 'neutral';
  /** The space of a row: only while every space is shown. */
  spaceLabel: (goal: ProjectGoal) => string | undefined;
}) {
  if (goals.length === 0) return null;
  return (
    <section className="flex flex-col gap-1" aria-label={title}>
      <h2 className="text-muted-foreground flex items-center gap-1.5 px-3 text-xs font-medium">
        {title}
        <CountBadge count={goals.length} tone={countTone} />
      </h2>
      <ul className="flex flex-col">
        {goals.map((goal) => (
          <GoalRow
            key={goal.goalId}
            projectId={projectId}
            goal={goal}
            space={spaceLabel(goal)}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * One goal: the outcome, where it stands or the question it waits on, who it
 * is for, and criteria met. No state chip: the group heading and the sentence
 * already say it.
 */
function GoalRow({
  projectId,
  goal,
  space,
}: {
  projectId: string;
  goal: ProjectGoal;
  space?: string;
}) {
  const t = useTranslations('goals');
  const locale = useLocale();
  const now = useGoalClock();
  const stateText = useGoalStateText();
  const personOf = useGoalPerson(projectId);
  const viewerId = useUiViewerId();
  const doc = goal.goal;
  const forWhom = !doc?.assigned_user
    ? null
    : goalAssignedTo(goal, viewerId)
      ? t('forYou')
      : personOf(doc.assigned_user) && personOf(doc.assigned_user) !== t('anotherMember')
        ? t('forPerson', { person: personOf(doc.assigned_user) ?? '' })
        : t('forMember');
  const progress = goalProgress(doc);
  const meta = [
    typeof doc?.agent === 'string' ? doc.agent : null,
    forWhom,
    space,
    goal.scope === 'company' ? t('scope.company') : null,
  ].filter(Boolean);

  return (
    <li>
      <Link
        href={goalHref(projectId, goal) ?? '#'}
        className="hover:bg-hover flex items-start gap-3 rounded-md px-3 py-2.5"
        data-testid="goal-row"
      >
        <GoalStatusIcon
          state={goalIconState(goal)}
          progress={progress.total ? progress.met / progress.total : 0}
          className="mt-0.5"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-foreground truncate text-sm">{doc?.objective ?? goal.slug}</span>
          {/* The sentence gives way first: who it is for stays readable beside a long question. */}
          <span className="text-muted-foreground flex min-w-0 text-xs">
            <span className="min-w-0 truncate">{stateText(goal, locale, now)}</span>
            {meta.length ? (
              <span className="shrink-0 whitespace-nowrap">{`\u00a0· ${meta.join(' · ')}`}</span>
            ) : null}
          </span>
        </span>
        <span className="hidden shrink-0 self-center sm:inline-flex">
          {/* The icon's pie draws the progress; the row keeps the number. */}
          <GoalCriteriaProgress goal={goal} ring={false} />
        </span>
      </Link>
    </li>
  );
}
