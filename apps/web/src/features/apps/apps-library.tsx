'use client';

import { useTranslations } from '@/i18n/use-translations';
import type { App, Artifact, ArtifactKind } from '@kortix/sdk';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';
import {
  AppWindowIcon,
  BrowserIcon,
  FilePdfIcon,
  FileTextIcon,
  PresentationChartIcon,
  SquaresFourIcon,
  TableIcon,
  type Icon,
} from '@phosphor-icons/react';

/**
 * The library (`/apps`, named Library) shows everything agents make: the
 * Apps they deploy and the artifacts they publish, one gallery with a tab per
 * kind. A PDF is a document: it sits under Docs and keeps its own label.
 */
export type { ArtifactKind };
export const LIBRARY_TABS = ['all', 'doc', 'slides', 'sheet', 'page', 'app'] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];

/** What one card or row shows: an App, or an artifact of one kind. */
export type LibraryKind = ArtifactKind | 'app';
export type LibraryItem = { type: 'app'; app: App } | { type: 'artifact'; artifact: Artifact; kind: ArtifactKind };

/** One glyph per kind, the same in the empty states, the list rows and the Create menu. */
export const KIND_ICON: Record<LibraryKind, Icon> = {
  app: AppWindowIcon,
  doc: FileTextIcon,
  pdf: FilePdfIcon,
  slides: PresentationChartIcon,
  sheet: TableIcon,
  page: BrowserIcon,
};

/** The glyph a tab's empty state draws: its kind's, and the grid for All. */
export const TAB_ICON: Record<LibraryTab, Icon> = { ...KIND_ICON, all: SquaresFourIcon };

/** The picked tab takes the default button's fill; the rest stay transparent. Shared by `/apps` and `/apps/new`. */
export const LIBRARY_TAB_ACTIVE = 'data-[state=active]:bg-action data-[state=active]:text-action-foreground';

const ARTIFACT_KINDS: readonly ArtifactKind[] = ['slides', 'sheet', 'doc', 'pdf', 'page'];

/**
 * The artifact's kind. A current server sends `kind` (set on publish, else
 * derived); an older one omits it, so the same derivation runs here: a doc is
 * a Doc, a `.pdf` entry is a PDF, any other page is a Page.
 */
export function artifactKind(artifact: Artifact): ArtifactKind {
  if (artifact.kind && ARTIFACT_KINDS.includes(artifact.kind)) return artifact.kind;
  if (artifact.type === 'doc') return 'doc';
  return artifact.entry.toLowerCase().endsWith('.pdf') ? 'pdf' : 'page';
}

export function itemKind(item: LibraryItem): LibraryKind {
  return item.type === 'app' ? 'app' : item.kind;
}

/** The tab an item is listed under: its kind's, and Docs for a PDF. */
export function itemTab(item: LibraryItem): Exclude<LibraryTab, 'all'> {
  const kind = itemKind(item);
  return kind === 'pdf' ? 'doc' : kind;
}

export function itemName(item: LibraryItem): string {
  return item.type === 'app' ? item.app.name : item.artifact.title;
}

export function itemKey(item: LibraryItem): string {
  return item.type === 'app' ? `app:${item.app.app_id}` : `artifact:${item.artifact.artifact_id}`;
}

export function itemTimes(item: LibraryItem): { created: string; updated: string } {
  const source = item.type === 'app' ? item.app : item.artifact;
  return { created: source.created_at, updated: source.updated_at };
}

/**
 * The tab row: All, then every kind, always. A kind with nothing in it keeps
 * its tab and shows its own empty state, so the row never shifts as the lists
 * load or a delete empties a kind.
 */
export function LibraryTabs({
  value,
  onValueChange,
  tabs = LIBRARY_TABS,
}: {
  value: LibraryTab;
  onValueChange: (next: LibraryTab) => void;
  /** The tabs this project offers: every kind where artifacts exist, All and Apps elsewhere. */
  tabs?: readonly LibraryTab[];
}) {
  const t = useTranslations('appsList');
  return (
    <Tabs value={value} onValueChange={(next) => onValueChange(next as LibraryTab)} className="min-w-0">
      {/* Six tabs outgrow a phone: the row scrolls sideways inside a padded
          wrapper (an `overflow-x-auto` on the list itself clips the active pill). */}
      <div className="-m-1 [scrollbar-width:none] overflow-x-auto p-1">
        <TabsList variant="secondary" size="xs" aria-label={t('tabsLabel')} className="w-max">
          {tabs.map((tab) => (
            <TabsTrigger key={tab} value={tab} data-testid={`apps-tab-${tab}`} size="xs" className={LIBRARY_TAB_ACTIVE}>
              {t(`tabs.${tab}`)}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
    </Tabs>
  );
}
