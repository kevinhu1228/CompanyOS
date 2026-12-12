'use client';

/**
 * The one agent editor's General row: the agent's name, description and
 * one line of fact, then its switches (Properties). Everything else has its
 * own row in the nav: Instructions, People, Channels, Files, Identity.
 *
 *   ┌ ▣  Scout                                   [Edit] ┐
 *   │    Finds leads and drafts the first email.        │
 *   │    Team agent · In sidebar                        │
 *   └ Properties (Enabled, In sidebar, Space) · Source  ┘
 *
 * Edit turns the name,
 * description and color into fields in place; they write the editor's draft,
 * so the Save bar saves them with everything else.
 */

import type { AgentConfigBlock, ProjectConfigSummary } from '@kortix/sdk';
import { type KeyboardEvent, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { EditorSectionStyleProvider } from '../sections/view/agent-editor-primitives';
import type { AgentDraft } from '../sections/view/agent-editor';
import { AgentColorField, OverviewSettings } from './agent-overview';

type Agent = ProjectConfigSummary['agents'][number];

/** `BOT_LIMITS` / `AGENT_TITLE_MAX_LENGTH` in `@kortix/api-contract`. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/** The agent's name as the editor shows it: the draft's `title`, else the served title, else the slug's display name. */
export function draftTitle(block: AgentConfigBlock): string | undefined {
  const title = (block as { title?: unknown }).title;
  return typeof title === 'string' ? title : undefined;
}

export function AgentGeneral({
  projectId,
  agent,
  config,
  block,
  name,
  editor,
  canEditIdentity,
  canEditSettings,
  builtin,
  meta,
  showSpace,
  sourcePath,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  /** The draft (an editor) or the served block (a reader). */
  block: AgentConfigBlock;
  /** The agent's display name, from the draft. */
  name: string;
  editor: AgentDraft;
  /** Name, description and color write the draft (config and Bot saves alike). */
  canEditIdentity: boolean;
  /** Enabled, In sidebar and Space write the draft: only the kortix.yaml save carries them. */
  canEditSettings: boolean;
  builtin: boolean;
  /** The one muted line under the description. */
  meta: string;
  showSpace: boolean;
  sourcePath: string;
}) {
  const t = useTranslations('agentSettings.general');
  const description = editor.oc.description ?? block.behavior?.description ?? agent.description ?? '';
  const color = editor.oc.color ?? undefined;

  return (
    <EditorSectionStyleProvider value="panel">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-10">
        <IdentityHero
          slug={agent.name}
          name={name}
          nameValue={draftTitle(block) ?? name}
          description={description}
          color={color}
          builtin={builtin}
          meta={meta}
          editable={canEditIdentity}
          onName={(next) => editor.set('title' as keyof AgentConfigBlock, next as never)}
          onDescription={(next) => editor.setOc('description', next || undefined)}
          onColor={(next) => editor.setOc('color', next)}
        />

        {builtin ? (
          <p className="text-muted-foreground text-sm text-pretty">{t('builtinNote', { name })}</p>
        ) : (
          <OverviewSettings
            agent={agent}
            config={config}
            block={block}
            editor={canEditSettings ? editor : undefined}
            showSpace={showSpace}
            sourcePath={sourcePath}
            projectId={projectId}
            identityElsewhere
          />
        )}
      </div>
    </EditorSectionStyleProvider>
  );
}

/**
 * The agent's face: its mark at 64px, its name, its description and one
 * line of fact. Edit opens the name, the description and the color as fields
 * in the same place; Done (or Escape in a field) closes them. The fields write
 * the draft at once, so nothing here saves on its own.
 */
export function IdentityHero({
  slug,
  name,
  nameValue,
  description,
  color,
  builtin,
  meta,
  editable,
  onName,
  onDescription,
  onColor,
}: {
  slug: string;
  /** The name to show: trimmed, never blank. */
  name: string;
  /** The name field's value: the draft as typed, so a space or an empty field stays. */
  nameValue: string;
  description: string;
  color: string | undefined;
  builtin: boolean;
  meta: string;
  editable: boolean;
  onName: (next: string) => void;
  onDescription: (next: string) => void;
  onColor: (next: string | undefined) => void;
}) {
  const t = useTranslations('agentSettings.general');
  const [editing, setEditing] = useState(false);
  const mark = <BotMarkTile bot={{ bot_id: slug, color: color ?? null, builtin }} size={42} tile={64} />;

  if (editing) {
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        setEditing(false);
      }
    };
    return (
      <div className="flex items-start gap-4" data-testid="agent-identity-edit">
        {mark}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <Input
            autoFocus
            autoComplete="off"
            aria-label={t('name')}
            placeholder={t('namePlaceholder')}
            value={nameValue}
            maxLength={NAME_MAX}
            className="font-medium"
            onChange={(event) => onName(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <Input
            autoComplete="off"
            aria-label={t('description')}
            placeholder={t('descriptionPlaceholder')}
            value={description}
            maxLength={DESCRIPTION_MAX}
            onChange={(event) => onDescription(event.target.value.replace(/\n/g, ' '))}
            onKeyDown={onKeyDown}
          />
          <AgentColorField value={color} onChange={onColor} />
        </div>
        <Button variant="secondary" onClick={() => setEditing(false)}>
          {t('done')}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-4" data-testid="agent-identity">
      {mark}
      <div className="flex min-w-0 flex-1 flex-col gap-1 pt-1.5">
        <h2 className="text-foreground truncate text-xl font-medium">{name}</h2>
        <p className={cn('text-sm text-pretty', description ? 'text-foreground' : 'text-muted-foreground')}>
          {description || (editable ? t('addDescription') : t('noDescription'))}
        </p>
        {meta ? <p className="text-muted-foreground text-xs tabular-nums">{meta}</p> : null}
      </div>
      {editable ? (
        <Button variant="secondary" onClick={() => setEditing(true)}>
          {t('edit')}
        </Button>
      ) : null}
    </div>
  );
}
