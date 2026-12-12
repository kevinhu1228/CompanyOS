'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { CaretRightIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { useTranslations } from '../../i18n';
import { ProjectPageHeader } from '../../internal/layout/project-page-header';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../primitives/input-group';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link, useUiRouter } from '../../providers/ui-provider';
import { PixelMarkTile } from '../../internal/components/bot-mark';
import {
  BOT_TEMPLATE_FEATURED,
  BOT_TEMPLATE_GROUPS,
  BOT_TEMPLATES,
  botTemplateMarkSlug,
  findBotTemplate,
  matchesBotTemplate,
  type BotTemplate,
  type BotTemplateGroup,
} from './bot-templates';
import { CreateBotDialog } from './create-bot-dialog';

type Filter = 'all' | BotTemplateGroup;

/**
 * `/workspaces/<id>/bot-templates` (flag `kortix_bot`): every Bot template.
 *
 * One header row (Bots › Bot templates), then one content column: the fact
 * line with the search field at its right, the category filter (All plus
 * each template group), three Featured cards and the grid of all templates.
 * A search or a category hides Featured: the grid then holds the matches.
 * Create on a card opens "New bot" at its form, filled from that template.
 * The grid is 1 column, 2 from a 576px column and 3 from 896px.
 */
export function BotTemplatesPage({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const router = useUiRouter();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [creating, setCreating] = useState(false);
  const [startTemplateId, setStartTemplateId] = useState<string | null>(null);

  const shown = useMemo(
    () =>
      BOT_TEMPLATES.filter(
        (template) => (filter === 'all' || template.group === filter) && matchesBotTemplate(template, query),
      ),
    [filter, query],
  );

  if (!flag.isLoading && !flag.enabled) {
    return <FeatureGateScreen featureKey="kortix_bot" featureName={t('title')} description={t('description')} />;
  }

  const botsHref = uiRoutes().bots?.(projectId) ?? null;
  const featured = BOT_TEMPLATE_FEATURED.map(findBotTemplate).filter((tpl): tpl is BotTemplate => !!tpl);
  const browsing = filter === 'all' && !query.trim();
  const create = (templateId: string) => {
    setStartTemplateId(templateId);
    setCreating(true);
  };

  const header = (
      <ProjectPageHeader
        title={t('templates.title')}
        breadcrumb={
          botsHref ? (
            <>
              <Link
                href={botsHref}
                prefetch
                className="text-muted-foreground hover:text-foreground duration-fast shrink-0 text-sm transition-colors"
              >
                {t('title')}
              </Link>
              <CaretRightIcon aria-hidden className="text-muted-foreground cn-rtl-flip size-3 shrink-0" />
            </>
          ) : null
        }
      />
  );
  // While the flag loads: the header and one spinner, never a blank page.
  if (flag.isLoading) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
        {header}
        <div aria-busy className="flex justify-center py-16">
          <Loading className="size-5" />
        </div>
      </div>
    );
  }

  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="@container/templates mx-auto w-full max-w-5xl space-y-8 px-3 pt-6 pb-16">
          <div className="space-y-4">
            <div className="flex flex-col gap-3 @xl/templates:flex-row @xl/templates:items-center @xl/templates:justify-between">
              <p className="text-muted-foreground text-sm text-pretty">
                {t('templates.fact', { count: BOT_TEMPLATES.length })}
              </p>
              <InputGroupSearch className="@xl/templates:w-64 @xl/templates:shrink-0">
                <InputGroupSearchIcon>
                  <MagnifyingGlassIcon />
                </InputGroupSearchIcon>
                <InputGroupSearchInput
                  size="md"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t('create.searchPlaceholder')}
                  aria-label={t('create.searchPlaceholder')}
                  autoComplete="off"
                />
                {query ? (
                  <InputGroupSearchClear aria-label={t('create.clearSearch')} onClick={() => setQuery('')} />
                ) : null}
              </InputGroupSearch>
            </div>
            <Tabs value={filter} onValueChange={(next) => setFilter(next as Filter)} className="gap-0">
              {/* `-ml-2.5` cancels the first trigger's `px-2.5`: "All" starts on the content edge. */}
              <TabsList
                variant="secondary"
                size="sm"
                aria-label={t('templates.categories')}
                className="-ml-2.5 max-w-full justify-start gap-0.5 overflow-x-auto"
              >
                <TabsTrigger value="all" className="w-fit flex-none px-2.5">
                  {t('templates.all')}
                </TabsTrigger>
                {BOT_TEMPLATE_GROUPS.map((group) => (
                  <TabsTrigger key={group} value={group} className="w-fit flex-none px-2.5">
                    {t(`create.groups.${group}`)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>

          {browsing ? (
            <section aria-labelledby="bot-templates-featured" className="space-y-3">
              <h2 id="bot-templates-featured" className="text-foreground text-sm font-medium">
                {t('templates.featured')}
              </h2>
              <ul className="grid grid-cols-1 gap-4 @xl/templates:grid-cols-2 @4xl/templates:grid-cols-3">
                {featured.map((template) => (
                  <FeaturedCard key={template.id} template={template} showGroup onCreate={() => create(template.id)} />
                ))}
              </ul>
            </section>
          ) : null}

          <section aria-labelledby="bot-templates-all" className="space-y-3">
            <h2 id="bot-templates-all" className="text-foreground text-sm font-medium">
              {filter === 'all' ? t('templates.allTemplates') : t(`create.groups.${filter}`)}
            </h2>
            {shown.length > 0 ? (
              <ul className="grid grid-cols-1 gap-4 @xl/templates:grid-cols-2 @4xl/templates:grid-cols-3">
                {shown.map((template) => (
                  <TemplateCard key={template.id} template={template} showGroup={filter === 'all'} onCreate={() => create(template.id)} />
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground py-10 text-center text-sm">{t('create.noMatch')}</p>
            )}
          </section>
        </div>
      </div>
      <CreateBotDialog
        projectId={projectId}
        open={creating}
        onOpenChange={setCreating}
        startTemplateId={startTemplateId}
        onCreated={(bot) => {
          const href = uiRoutes().bots?.(projectId, bot.bot_id);
          if (href) router.push(href);
        }}
      />
    </div>
  );
}

/**
 * The name, the description (3 lines at most), the category and Create: the
 * body of both cards. `showGroup` false: the list is filtered to that
 * category, and the heading above already names it.
 */
function CardBody({ template, showGroup, onCreate }: { template: BotTemplate; showGroup: boolean; onCreate: () => void }) {
  const t = useTranslations('botPage');
  return (
    <>
      <div className="min-w-0 space-y-1">
        <h3 className="text-foreground truncate text-base font-medium">{template.name}</h3>
        <p className="text-muted-foreground line-clamp-3 text-sm text-pretty">{template.description}</p>
      </div>
      <div className={cn('mt-auto flex items-center gap-2 pt-1', showGroup ? 'justify-between' : 'justify-end')}>
        {showGroup ? (
          <Badge variant="muted" size="sm" className="font-sans tracking-normal">
            {t(`create.groups.${template.group}`)}
          </Badge>
        ) : null}
        <Button
          variant="outline"
          aria-label={t('templates.createFrom', { name: template.name })}
          onClick={onCreate}
        >
          {t('templates.create')}
        </Button>
      </div>
    </>
  );
}

/** A Featured card: a large mark on a muted band, then the card body. */
function FeaturedCard({ template, showGroup, onCreate }: { template: BotTemplate; showGroup: boolean; onCreate: () => void }) {
  return (
    <li className="border-border flex flex-col overflow-hidden rounded-xl border">
      <div className="bg-muted flex h-40 items-center justify-center">
        <PixelMarkTile slug={botTemplateMarkSlug(template)} size={42} tile={72} />
      </div>
      <div className="flex flex-1 flex-col gap-3 p-4">
        <CardBody template={template} showGroup={showGroup} onCreate={onCreate} />
      </div>
    </li>
  );
}

/** A grid card: the small mark, then the card body. */
function TemplateCard({ template, showGroup, onCreate }: { template: BotTemplate; showGroup: boolean; onCreate: () => void }) {
  return (
    <li className="border-border flex flex-col gap-3 rounded-xl border p-4">
      <PixelMarkTile slug={botTemplateMarkSlug(template)} size={21} tile={32} />
      <CardBody template={template} showGroup={showGroup} onCreate={onCreate} />
    </li>
  );
}
