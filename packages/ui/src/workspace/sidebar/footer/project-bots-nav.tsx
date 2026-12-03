'use client';

import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { RobotIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../../i18n';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { uiRoutes } from '../../../lib/routes';
import { useUiPathname } from '../../../providers/ui-provider';
import { BotNeedsYouBadge, botsNeedingYou } from '../../bots/bot-status';

/**
 * The Bots row of the sidebar without the icon rail (`sidebar_rail` off), with
 * the count of Bots that wait on you. The rail draws its own Bots button, so
 * this row is only for the plain sidebar. Shows only with `kortix_bot` on.
 */
export function ProjectBotsNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar.iconRail');
  const pathname = useUiPathname();
  const on = useFeatureFlag(projectId, 'kortix_bot').enabled;
  const href = on ? (uiRoutes().bots?.(projectId) ?? null) : null;
  const templatesHref = on ? (uiRoutes().botTemplates?.(projectId) ?? null) : null;
  // The Bots page's cache entry (archived included), as the rail reads it: no request of its own.
  const bots = useBots(href ? projectId : null, { archived: true });
  if (!href) return null;
  const needsYou = botsNeedingYou(bots.data ?? []);
  const active = !!pathname && (pathname === href || pathname.startsWith(`${href}/`) || pathname === templatesHref);
  return (
    <ProjectNavRow active={active} label={t('bot')} href={href} prefetch>
      <span className="shrink-0">
        <RobotIcon />
      </span>
      {t('bot')}
      {needsYou > 0 ? (
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <BotNeedsYouBadge count={needsYou} />
        </span>
      ) : null}
    </ProjectNavRow>
  );
}
