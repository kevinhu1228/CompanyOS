'use client';

import type { ProjectSpace } from '@kortix/sdk';
import { useProjectConfig, useProjectSpaceMembers } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { useUiViewerId } from '../../providers/ui-provider';
import type { SpaceMentionSource } from '../../session/composer/menus/space-mentions';
import { agentLabel } from './space-timeline';

/** A display name as one `@` token, as the server reads it: `Ana Lima` → `ana-lima`. */
export function mentionSlug(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9._@+-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * The `@` menu of a space's composers: its people (the viewer left out), then
 * agents. A channel offers every project agent, the project's default first:
 * a channel has no agents of its own, and any agent can be called from it. A
 * DM offers only its agent. A person is mentioned by
 * email when the directory knows it, else by display name: the forms the
 * mention parser reads (`apps/api/src/projects/lib/space-posts.ts`).
 */
export function useSpaceMentionSource(projectId: string, space: ProjectSpace | undefined): SpaceMentionSource | null {
  const t = useTranslations('spaces.mentions');
  const viewerId = useUiViewerId();
  const config = useProjectConfig(projectId);
  const channel = space?.kind === 'channel' ? space : null;
  const members = useProjectSpaceMembers(projectId, channel?.space_id);
  const directory = useAccountMembers(useBillingAccountId());
  const roles = useTranslations('projectSelector.role');

  return useMemo(() => {
    if (!space) return null;
    const byId = new Map((directory.data ?? []).map((member) => [member.user_id, member]));
    const people = (members.data?.members ?? [])
      .filter((member) => member.user_id !== viewerId)
      .map((member) => {
        const known = byId.get(member.user_id);
        const role = known?.account_role;
        return {
          userId: member.user_id,
          name: member.name,
          // The forms the server's parser reads (`resolveMentions`): the email, else the display name as one token.
          token: known?.email ?? mentionSlug(member.name),
          secondary: known?.email ?? (role === 'owner' || role === 'admin' || role === 'member' ? roles(role) : null),
          avatarUrl: member.avatar_url,
        };
      });
    const configAgents = (config?.agents ?? []).filter((agent) => agent.enabled !== false);
    const describe = (name: string) => configAgents.find((agent) => agent.name === name)?.description ?? null;
    const projectDefault = config?.default_agent ?? null;
    const names =
      space.kind === 'dm'
        ? space.dm_agent_name
          ? [space.dm_agent_name]
          : []
        : [...(projectDefault ? [projectDefault] : []), ...configAgents.map((agent) => agent.name).filter((name) => name !== projectDefault)];
    const agents = names.map((name) => ({ name, label: agentLabel(name), description: describe(name) }));
    return { people, agents, labels: { people: t('people'), agents: t('agents') } };
  }, [space, members.data, directory.data, viewerId, config, t, roles]);
}
