'use client';

/**
 * An agent's Identity (its capabilities and its own folder): the per-agent
 * switches the Bot API keeps beside kortix.yaml (`agent_profiles`). They save
 * at once through `PATCH /bots/:id` (`useUpdateBot`), never through the
 * editor's Save bar: they are not kortix.yaml keys. Only an agent shown in the
 * sidebar (a Bot) has them.
 */

import { BOT_CAPABILITIES, type Bot, type BotCapability, type FeatureFlagKey } from '@kortix/sdk';
import { useFeatureFlag, useUpdateBot } from '@kortix/sdk/react';
import { useIsMutating } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { driveFolderHref } from '../../files/drives/drive-path-param';

/**
 * The workspace flag each capability ships behind. The flag decides whether
 * the capability exists in the workspace; the agent's own list decides
 * whether this agent may use it. Mirrors the API's `AGENT_CAPABILITY_FLAGS`.
 */
export const BOT_CAPABILITY_FLAGS: Readonly<Record<BotCapability, FeatureFlagKey>> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
};

/**
 * The full list to write after one switch, in `BOT_CAPABILITIES` order. The
 * agent's current list (`bot.capabilities`) is what it may use now: its own
 * list, or every capability whose workspace flag is on while it follows the
 * workspace. The first switch therefore turns "follows the workspace" into an
 * own list that differs by that one capability. Pure.
 */
export function toggleCapability(current: readonly BotCapability[], capability: BotCapability, on: boolean): BotCapability[] {
  const next = new Set(current);
  if (on) next.add(capability);
  else next.delete(capability);
  return BOT_CAPABILITIES.filter((entry) => next.has(entry));
}

/** The capabilities whose workspace flag is on, in `BOT_CAPABILITIES` order. Hooks in a fixed order, one per capability. */
export function useAvailableCapabilities(projectId: string): { available: BotCapability[]; loading: boolean } {
  const flags = {
    vault: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.vault),
    payments: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.payments),
    browser: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.browser),
  } satisfies Record<BotCapability, { enabled: boolean; isLoading: boolean }>;
  return {
    available: BOT_CAPABILITIES.filter((capability) => flags[capability].enabled),
    loading: BOT_CAPABILITIES.some((capability) => flags[capability].isLoading),
  };
}

/** One built-in of the Identity grid: a capability, or the agent's own Drive folder. */
export type IdentityKind = BotCapability | 'drive';

/**
 * The switches Identity shows, in order: each capability whose workspace flag
 * is on. The agent's own folder is in Files, not here. Pure.
 */
export function identityKinds(_bot: Pick<Bot, 'builtin'>, available: readonly BotCapability[]): IdentityKind[] {
  return [...available];
}

/** Whether one built-in is on for the agent. Pure. */
export function identityOn(bot: Pick<Bot, 'capabilities' | 'drive_enabled'>, kind: IdentityKind): boolean {
  return kind === 'drive' ? bot.drive_enabled !== false : (bot.capabilities ?? []).includes(kind);
}

/**
 * Identity: one switch per capability, saved at once through the Bot API (the
 * agent's full `capabilities` list). Every switch is disabled while a write is
 * in flight: each write is a full replacement list, so a second one built
 * before the first settles could erase it.
 */
export function AgentIdentity({ projectId, bot, readOnly = false }: { projectId: string; bot: Bot; readOnly?: boolean }) {
  const t = useTranslations('agentSettings.identity');
  const update = useUpdateBot(projectId);
  const { available, loading } = useAvailableCapabilities(projectId);
  const current = bot.capabilities ?? [];
  // Read from the mutation cache, not this mount's observer: a write from another mount still locks these switches.
  const saving =
    useIsMutating({
      predicate: (mutation) => {
        const vars = mutation.state.variables as { botId?: string; input?: Record<string, unknown> } | undefined;
        return vars?.botId === bot.bot_id && vars.input?.capabilities !== undefined;
      },
    }) > 0;

  if (loading) {
    return (
      <SettingsRowGroup>
        {[0, 1].map((i) => (
          <div key={i} className="flex min-h-14 items-center px-4">
            <Skeleton className="h-4 w-40 rounded-sm" />
          </div>
        ))}
      </SettingsRowGroup>
    );
  }
  const kinds = identityKinds(bot, available);
  if (kinds.length === 0) return null;
  return (
    <div className="space-y-3">
      <SettingsRowGroup>
        {kinds.map((kind) => (
          <SettingsRow key={kind} label={t(`${kind}.title`)} description={t(`${kind}.hint`)}>
            <Switch
              data-testid={`agent-identity-${kind}`}
              aria-label={t(`${kind}.title`)}
              checked={identityOn(bot, kind)}
              disabled={readOnly || saving}
              onCheckedChange={(on) =>
                update.mutate(
                  { botId: bot.bot_id, input: { capabilities: toggleCapability(current, kind as BotCapability, on) } },
                  { onError: () => errorToast(t('failed')) },
                )
              }
            />
          </SettingsRow>
        ))}
      </SettingsRowGroup>
      {bot.capabilities_limited ? null : <p className="text-muted-foreground text-xs text-pretty">{t('followsWorkspace')}</p>}
    </div>
  );
}

/**
 * The agent's own Drive folder (`drive_path`, `/Agents/<slug>`): one switch
 * (`drive_enabled`, saved at once, mounted at `/drives/agent` in every session
 * the agent runs), then the folder's path and "Open folder" (the Files page at
 * that folder). The folder and its files stay when the switch goes off; the
 * agent's sessions only stop mounting it.
 */
export function AgentFolderRows({ projectId, bot, readOnly = false }: { projectId: string; bot: Bot; readOnly?: boolean }) {
  const t = useTranslations('agentSettings.folder');
  const update = useUpdateBot(projectId);
  const enabled = bot.drive_enabled !== false;
  const path = bot.drive_path ?? null;
  const href = path ? driveFolderHref(projectId, path) : null;
  return (
    <SettingsRowGroup>
      <SettingsRow
        label={t('title')}
        description={path ? <span className="font-mono">{path}</span> : t('hint')}
      >
        {href ? (
          <Button asChild variant="ghost">
            <Link href={href}>{t('open')}</Link>
          </Button>
        ) : null}
        <Switch
          aria-label={t('title')}
          checked={enabled}
          disabled={readOnly || update.isPending}
          onCheckedChange={(next) =>
            update.mutate({ botId: bot.bot_id, input: { drive_enabled: next } }, { onError: () => errorToast(t('failed')) })
          }
        />
      </SettingsRow>
    </SettingsRowGroup>
  );
}
