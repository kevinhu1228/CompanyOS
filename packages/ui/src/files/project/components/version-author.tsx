'use client';

import type { ProjectCommit } from '@kortix/sdk';

import { AgentMark } from '../../../internal/components/agent-mark';
import { cn } from '../../../lib/utils';
import { KortixLogo } from '../../../primitives/kortix-logo';
import { UserAvatar } from '../../../primitives/user-avatar';

/** Who saved a config volume version. A git commit names none. */
type AuthorKind = ProjectCommit['author_kind'];

/** The avatar slot per size: `UserAvatar`'s box (`xs` 18px, `sm` 22px), and the agent tile that fills it. */
const SLOT = {
  xs: { box: 'size-5', tile: 18 },
  sm: { box: 'size-6', tile: 22 },
} as const;

/**
 * A version's author in an avatar slot: an agent's pixel mark, the Kortix logo
 * for Kortix itself (an import, the volume's creation), else a person's avatar,
 * as a git commit's author has always been drawn.
 */
export function VersionAuthorAvatar({
  kind,
  name,
  email,
  size,
  className,
}: {
  kind: AuthorKind;
  name: string;
  email: string;
  size: keyof typeof SLOT;
  className?: string;
}) {
  if (kind === 'agent') {
    return <AgentMark slug={name} size={14} tile={SLOT[size].tile} label={name} className={className} />;
  }
  if (kind === 'system') {
    return (
      <span className={cn('flex shrink-0 items-center justify-center', SLOT[size].box, className)}>
        <KortixLogo variant="icon" size={12} aria-hidden />
      </span>
    );
  }
  return <UserAvatar email={email} name={name} size={size} className={className} />;
}

/**
 * A version's author in a meta line: an agent's name after its pixel mark,
 * Kortix's after the Kortix logo, a person's name alone (a meta line draws no
 * avatar).
 */
export function VersionAuthorName({ kind, name }: { kind: AuthorKind; name: string }) {
  if (kind !== 'agent' && kind !== 'system') return <>{name}</>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {kind === 'agent' ? (
        <AgentMark slug={name} size={14} tile={SLOT.xs.tile} label={name} />
      ) : (
        <KortixLogo variant="icon" size={12} aria-hidden />
      )}
      <span className="truncate">{name}</span>
    </span>
  );
}
