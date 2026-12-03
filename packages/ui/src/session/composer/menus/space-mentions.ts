import { createContext } from 'react';

import type { MentionSection, MenuRow } from './menu-items';

/**
 * The `@` menu inside a space (flag `chat`): People, then Agents, nothing
 * else. A space composer (and its thread's reply composer) provides it
 * through `SpaceMentionContext`; every other composer keeps the session menu
 * (agents, sessions, files) unchanged.
 */

/** A member of the space the menu can mention. */
export interface SpaceMentionPerson {
  userId: string;
  /** The display name: the chip shows it. */
  name: string;
  /** What the message carries after `@`: the email when known, else the display name. */
  token: string;
  /** The quiet second line: the person's role or email. */
  secondary?: string | null;
  avatarUrl?: string | null;
}

/** An agent the menu can mention: a channel's project agents (the default first), or a DM's agent. */
export interface SpaceMentionAgent {
  /** The agent's name (slug): what the message carries. */
  name: string;
  /** The display name ("My Kortix"). */
  label: string;
  description?: string | null;
}

export interface SpaceMentionSource {
  people: SpaceMentionPerson[];
  agents: SpaceMentionAgent[];
  /** Group headings, in the host's words. */
  labels: { people: string; agents: string };
}

export const SpaceMentionContext = createContext<SpaceMentionSource | null>(null);

/** Shown at most, as the menu's height allows about eight rows. */
const LIMIT = 8;

/**
 * How well `query` matches one of `fields`: 3 a prefix, 2 a word prefix,
 * 1 a substring, 0.5 the letters in order (fuzzy), 0 none.
 */
export function mentionScore(query: string, fields: readonly (string | null | undefined)[]): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  let best = 0;
  for (const raw of fields) {
    const field = (raw ?? '').toLowerCase();
    if (!field) continue;
    if (field.startsWith(q)) best = Math.max(best, 3);
    else if (field.split(/[\s._@-]+/).some((word) => word.startsWith(q))) best = Math.max(best, 2);
    else if (field.includes(q)) best = Math.max(best, 1);
    else {
      let at = 0;
      for (const ch of field) if (ch === q[at]) at += 1;
      if (at === q.length) best = Math.max(best, 0.5);
    }
  }
  return best;
}

function ranked<T>(items: readonly T[], score: (item: T) => number): T[] {
  return items
    .map((item, order) => ({ item, order, score: score(item) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((entry) => entry.item);
}

/** The menu's sections for a space: People, then Agents (in the source's order among equal matches). */
export function buildSpaceMentionSections(source: SpaceMentionSource, query: string): MentionSection[] {
  let index = 0;
  const sections: MentionSection[] = [];
  const people = ranked(source.people, (p) => mentionScore(query, [p.name, p.token])).slice(0, LIMIT);
  if (people.length) {
    sections.push({
      kind: 'person',
      heading: source.labels.people,
      items: people.map(
        (p): MenuRow => ({
          index: index++,
          kind: 'person',
          label: p.name,
          value: p.token,
          description: p.secondary ?? undefined,
          avatar: { kind: 'person', key: p.userId, name: p.name, url: p.avatarUrl ?? null },
        }),
      ),
    });
  }
  const agents = ranked(source.agents, (a) => mentionScore(query, [a.label, a.name])).slice(0, LIMIT);
  if (agents.length) {
    sections.push({
      kind: 'agent',
      heading: source.labels.agents,
      items: agents.map(
        (a): MenuRow => ({
          index: index++,
          kind: 'agent',
          label: a.label,
          value: a.name,
          description: a.description ?? undefined,
          avatar: { kind: 'agent', key: a.name, name: a.label, url: null },
        }),
      ),
    });
  }
  return sections;
}
