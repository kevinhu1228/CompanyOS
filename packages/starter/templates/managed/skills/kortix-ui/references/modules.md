# @kortix/ui module entries

One curated barrel per module. Every name below is public API (semver). Each piece needs
`<UiProvider>` and a `QueryClientProvider` at the root; a missing `UiHostComponents` slot hides its control.
`SessionThread`, `SessionWorkspace` and `ProjectHome` mount `SessionIdsProvider` and the SDK workspace scope
themselves. Any other block that reads a workspace needs both around it: `KortixProjectProvider`
(`@kortix/sdk/react`) and `SessionIdsProvider` (`@kortix/ui`); the composer example shows it.

Deep paths (`@kortix/ui/internal/*`, `@kortix/ui/<module>/<path>`) exist only for the files in
`scripts/deep-exports.json` and carry no semver: import the entry.

Examples are render-body snippets (imports shown). Supply the props named in each section
and call hooks inside a React component; separate screens are not simultaneous mounts.
The original full-component examples were checked in Vite + React 19 with packed tarballs
and a live API (0 console errors; terminal/panel inside `SessionWorkspace`).
`src/skill.test.ts` fails when an entry exports a name this file does not list.

## `@kortix/ui/icons`

Source: `src/icons/index.ts`. The glyphs the library draws with its own markup.

Props: each glyph takes SVG props.

```tsx
import { Button } from '@kortix/ui';
import { Close } from '@kortix/ui/icons';
<Button variant="ghost" size="icon" aria-label="Close" onClick={onClose}><Close /></Button>
```

Names: `Close`, `Copy`, `SidebarGlyph`, `SolidRightArrow`

## `@kortix/ui/theme`

Source: `src/theme/index.ts`. White-label theming: tokens to CSS, a themed subtree, the session wallpapers.
The colored wallpapers are data (`src/theme/wallpaper-gradients.ts`): a `GradientConfig` is a pattern, a finish
and a palette; `normalizeCustomWallpaper` and `normalizePresetOverrides` clean a saved setting.

Props: `ThemeScope`: `theme`, `className`, any `div` prop. `themeToCss(theme, selector?)`. Every key: `theming.md`.

```tsx
import { ThemeScope } from '@kortix/ui/theme';
<ThemeScope theme={{ light: { blue: '#7c3aed', ring: '#7c3aed' }, radius: '1rem' }} className="bg-background">{children}</ThemeScope>
```

Names: `THEME_COLOR_VARS`, `themeToCss`, `themeToCssVars`, `KortixTheme`, `ThemeColor`, `ThemeColors`, `ThemeCssVars`, `ThemeDurationStep`, `ThemeEasing`, `ThemeShadowStep`, `ThemeTextStep`, `ThemeScope`, `ThemeScopeProps`, `DEFAULT_WALLPAPER_ID`, `WALLPAPERS`, `getWallpaperById`, `Wallpaper`, `getSelectableWallpaper`, `PickerWallpaper`, `PickerWallpaperId`, `GRADIENT_PRESETS`, `GRADIENT_PATTERNS`, `GRADIENT_FINISHES`, `GRADIENT_MIN_COLORS`, `GRADIENT_MAX_COLORS`, `GradientConfig`, `GradientPattern`, `GradientFinish`, `GradientWallpaperId`, `gradientColors`, `CUSTOM_PALETTES`, `CUSTOM_COLOR_PRESETS`, `DEFAULT_CUSTOM_WALLPAPER`, `CustomWallpaperConfig`, `customGradientConfig`, `normalizeCustomWallpaper`, `nextCustomColor`, `randomCustomColors`, `randomCustomWallpaper`, `PresetOverride`, `PresetOverrides`, `normalizePresetOverrides`, `presetWithOverride`, `DEFAULT_WALLPAPER_OPACITY`, `OPACITY_LIMITS`

## `@kortix/ui/i18n`

Source: `src/i18n/index.ts`. Translations: next-intl-compatible hooks over the host adapter or the bundled English catalog.

Props: `useTranslations(namespace)` returns `t` (`t.rich`, `t.markup`, `t.raw`, `t.has`); `useLocale()`.

```tsx
import { useLocale, useTranslations } from '@kortix/ui/i18n';
const t = useTranslations('sidebar');
<span lang={useLocale()}>{t('sessionList.empty')}</span>
```

Names: `createTranslator`, `UiI18nHost`, `localizeUiCatalog`, `translateUiCatalogText`, `useLocalizedUiCatalog`, `UiMessages`, `defaultUiMessages`, `UiUseTranslations`, `UiTranslator`, `useTranslations`, `useLocale`

## `@kortix/ui/markdown`

Source: `src/markdown/index.tsx`. Assistant and document markdown: code, math, links, GenUI fences, frontmatter.

Props: `UnifiedMarkdown`: `content`, `trust` (`'agent'` for model text), `variant` (`'document'` for a file), `documentPath`, `isStreaming`, `genui` (render `openui` fences as GenUI blocks), `className`.

```tsx
import { UnifiedMarkdown } from '@kortix/ui/markdown';
<UnifiedMarkdown content={text} trust="agent" />
```

Code outside markdown: `CodeHighlight` (`code`, `language`) draws one highlighted block without the markdown parser; `INLINE_CODE` is the class string of an inline code chip.

Short agent-written strings: `InlineCodeText` (`text`) draws `code spans` as inline chips with no block elements, safe in a menu row. `splitInlineCode` splits a line into `InlineCodeSegment`s, `plainTextFromMarkdown` returns the plain words, `shortSummary` (`input`, `max` = 160) the first sentence for an `aria-describedby`.

Names: `markdownPolicy`, `MarkdownPolicy`, `MarkdownTrust`, `MarkdownVariant`, `UnifiedMarkdown`, `UnifiedMarkdownProps`, `CopyOverlay`, `CodeHighlight`, `HighlightedCode`, `INLINE_CODE`, `CopyButton`, `MarkdownWithFrontmatter`, `languageLabel`, `normalizeLanguage`, `InlineCodeText`, `InlineCodeSegment`, `plainTextFromMarkdown`, `shortSummary`, `splitInlineCode`

## `@kortix/ui/genui`

Source: `src/markdown/genui/index.ts`. Typed UI blocks inside assistant markdown: the block renderer, the component set, telemetry, copy-as-text.

Props: none to mount: `UnifiedMarkdown` with `genui` renders `openui` fences as blocks (the session thread sets it). Without `genui`, a fence is a code block. The viewer's preference (`useGenuiEnabled`, default on) can turn the blocks off.

```tsx
import { mayHoldGenui } from '@kortix/ui/genui';
import { UnifiedMarkdown } from '@kortix/ui/markdown';
<UnifiedMarkdown content={text} trust="agent" genui className={mayHoldGenui(text) ? 'min-h-24' : undefined} />
```

Names: `GenuiFenceBoundary`, `GenuiTelemetryContext`, `GenuiTelemetryScope`, `GenuiPending`, `genuiComponents`, `GenuiMessageBlock`, `GenuiBlock`, `copyGenuiText`, `genuiCopyText`, `mayHoldGenui`, `useGenuiCopyMessages`, `GenuiForceEnabledContext`, `useGenuiEnabled`

## `@kortix/ui/diff`

Source: `src/diff/index.ts`. One file diff (split or unified).

Props: `DiffView`: `patch` (a unified diff of one file), or `before` + `after` (`{ name, contents }`).

```tsx
import { DiffView } from '@kortix/ui/diff';
<DiffView before={{ name: 'config.yaml', contents: 'mode: draft\n' }} after={{ name: 'config.yaml', contents: 'mode: live\n' }} />
```

Names: `DiffView`

## `@kortix/ui/changes`

Source: `src/changes/index.ts`. A file-by-file change list and its vocabulary.

Props: `ChangeList`: `entries` (`ChangeEntry[]`), `layout` (`'unified'` or `'split'`), `expanded`, `onRowOpenChange`. `useChangeExpansion(entries)` returns them.

```tsx
import { ChangeList, useChangeExpansion, type ChangeEntry } from '@kortix/ui/changes';
const patch = '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-Draft\n+Live\n';
const entries: ChangeEntry[] = [{ path: 'README.md', kind: 'modified', additions: 1, deletions: 1, patch }];
const { expanded, setRow } = useChangeExpansion(entries);
<ChangeList entries={entries} layout="unified" expanded={expanded} onRowOpenChange={setRow} />
```

Names: `ChangeList`, `ChangeSummary`, `DiffLayoutToggle`, `ExpandAllButton`, `useChangeExpansion`, `CHANGE_KIND`, `DIFF_LAYOUT_LABEL`, `PROPOSED_CHANGE_STATE`, `changeKind`, `diffViewportClass`, `entryFromCommitFile`, `entryFromVcsFile`, `fileCount`, `initiallyExpanded`, `proposedChangeTimeline`, `shouldReseedExpansion`, `splitPath`, `splitUnifiedPatch`, `totalChanges`, `ChangeEntry`, `ChangeKind`, `ChangeTotals`, `DiffLayout`, `ProposedChangeStatus`

## `@kortix/ui/files`

Source: `src/files/index.ts`. Browse and edit files. Workspace files are the git-backed repo; sandbox files are a live session workspace.

Mount: Workspace files: inside `ProjectFilesProvider` (`value`: `projectId`, the git `ref`, optional `defaultBranch`). Sandbox files: inside a mounted `useSession`. `FilePreviewHost`: once, on a page with no session side panel; a file open (`openPreview`) shows there. `SessionThread` mounts it already. `DriveUploadTray`: once per workspace shell; it lists the Drive uploads in flight and stays mounted across pages.

Props: `ProjectFilesView` (`@kortix/ui/workspace`): `projectId`. It fills its parent (`h-full`): the parent sets the height, or only the header shows. `FileExplorerPage`: `embedded`. `SandboxFileExplorer`: `embedded`, `shareContext`, `leading`. `FilePreviewHost`: none.

```tsx
import { FilePreviewHost } from '@kortix/ui/files';
import { ProjectFilesView } from '@kortix/ui/workspace';
<div className="h-dvh"><ProjectFilesView projectId={projectId} /></div>
<FilePreviewHost /> // Once on pages without a side panel.
```

Names: `saveDriveFile`, `useDismissDriveConflict`, `useDriveAvailability`, `useDriveConflicts`, `useDriveFolder`, `useFolderAccess`, `useFolderPrincipals`, `useInvalidateDrives`, `useProjectDrive`, `useShareFolder`, `useUnshareFolder`, `FilesStoreProvider`, `getFileIcon`, `FilePreviewHost`, `ChangeRequestDetailDialog`, `DiffRenderer`, `DriveExplorer`, `DriveUploadTray`, `FileExplorerPage`, `FileThumbnail`, `ProjectFilesProvider`, `useProjectContext`, `FileExplorerSourceProvider`, `ExplorerQueryResult`, `FileExplorerSource`, `gitRefExplorerSource`, `useChangeRequestRecovery`, `changeRequestKeys`, `openChangeRequestListQuery`, `useChangeRequestDiff`, `useChangeRequestMergePreview`, `useCloseChangeRequest`, `useMergeChangeRequest`, `useRequestChangesOnChangeRequest`, `useSelectedVersion`, `workspaceFileSource`, `useWorkspaceSearch`, `SandboxFileExplorer`, `CodeEditor` (the CodeMirror editor, loaded as its own chunk on first render). Files storage: `DriveStorageSummary` (a workspace's storage against its limit, with folder-mount warnings), `StorageMeter`, `StorageNotice`, `StorageTone`, `storageTone`, `formatStorageBytes`, `useDriveUsage`, `useDriveLimitMessage` (the readable message of a storage refusal), `useFolderMountNotice`. Drive URLs: `drivePathToParam`, `drivePathFromParam` (the folder in view as Drive's `?path=` value; the caller's own folder is `~`), `driveUrlWithPath`

## `@kortix/ui/file-viewer`

Source: `src/files/viewer/index.ts`. Render any file kind (pdf, docx, xlsx, csv, pptx, zip, images, code) from a byte source.

Mount: `FileViewer` with `content` needs no provider, no SDK client and no `QueryClientProvider`; with a `shareContext` it needs both (its Copy link reads the session). `FileContentRenderer`: inside `FileSourceProvider` (where the bytes come from).

Props: `FileViewer`: `content`, `fileName`, optional `path`, `onClose`, `refresh`, `className`. `HTML_PREVIEW_IFRAME_CLASS` is the class list of the HTML preview's iframe, for a host that draws its own. `FileContentRenderer`: `filePath`, `showHeader`, `readOnly`, `targetLine`, `onSaved`. `FileSource`: `id`, `useFileContent`, `useBinaryBlob`, `download`, `upload`, optional `save`, `bytesOnly`. `FileAnnotationsProvider` (`diagnosticsFor(filePath)`) adds diagnostics the LSP store does not hold, such as `kortix.yaml` issues; `useFileAnnotations(filePath)` reads them, none outside a provider.

```tsx
import { FileViewer } from '@kortix/ui/file-viewer';
<FileViewer content={text} fileName="notes.md" />
```

Names: `FileContentRenderer`, `FileContentRendererProps`, `FilePreviewModal`, `FilePreviewModalProps`, `FilePreviewState`, `FileSourceProvider`, `useFileSource`, `BinaryBlobResult`, `FileContent`, `FileContentResult`, `FilePatch`, `FilePatchHunk`, `FileSource`, `HtmlPreview`, `PreviewFitProvider`, `isUsableIntrinsicSize`, `SaveAsPdfButton`, `framePolicy`, `getFileCategory`, `getLanguageFromExt`, `FileCategory`, `FrameContent`, `FramePolicy`, `FileViewer`, `ShowCarouselItem`, `FileAnnotationsProvider`, `useFileAnnotations`

## `@kortix/ui/terminal`

Source: `src/terminal/index.ts`. The session terminal (one ambient shell per session).

Mount: Inside a mounted `useSession` (the PTY client comes from `@kortix/sdk/react`).

Props: `SessionTerminal`: `sessionId` (from `useSession(...).runtimeSessionId`), `projectId`, `projectSessionId`, `hidden`.

```tsx
import { SessionTerminal } from '@kortix/ui/terminal';
<div className="h-96"><SessionTerminal sessionId={runtimeSessionId} projectId={projectId} projectSessionId={sessionId} /></div>
```

Names: `SessionTerminal`, `shouldPaintFatalCard`, `shouldPaintTerminalCard`

## `@kortix/ui/browser`

Source: `src/browser/index.ts`. The sandbox browser tab.

Mount: Inside a mounted `useSession`.

Props: `BrowserLanding`: `projectId`, `recents`, `onOpen(url)`, `empty`. `SessionBrowser`: `tabId`, `projectId`, `projectSessionId` (a tab of the session panel).

```tsx
import { BrowserLanding } from '@kortix/ui/browser';
<BrowserLanding projectId={projectId} recents={[]} onOpen={onOpen} />
```

Names: `BrowserLanding`, `SessionBrowser`

## `@kortix/ui/apps`

`requestFrameFullscreen` requests fullscreen for an app frame.

Source: `src/apps/index.ts`. Live App frames, the frame pool and the App view model.

Props: `AppPreview`: `app`, `url`, `interactive`, `className`.

```tsx
import { isKortixAppUrl } from '@kortix/ui/apps';
<a href={url}>{isKortixAppUrl(url) ? 'Open App' : url}</a>
```

Names: `AppPreview`, `AppPreviewOverlay`, `PREVIEW_SPINNER_DELAY_MS`, `PREVIEW_TILE_ASPECT`, `PREVIEW_VIEWPORT_HEIGHT`, `PREVIEW_VIEWPORT_WIDTH`, `framePlacement`, `previewScale`, `scheduleSlowPreview`, `ensureFrame`, `frameKey`, `framesKeepAlive`, `pruneFrames`, `reloadFrame`, `ANONYMOUS_MODES`, `DEPLOYMENT_COPY`, `appCan`, `appCommand`, `appHost`, `appStatus`, `appTabLabel`, `cardPreviewApp`, `childApps`, `deployNotice`, `gridApps`, `localizedAppCopy`, `isKortixAppUrl`

The frame pool: `ensureFrame` creates a parked frame, `claimFrame` (`key`, `slot`, `placement`) shows it in `slot` and returns the release, `restyleFrame` restyles the current claim, `useFrameStatus` (`key`) reads `loading`, `loaded` or `failed`; `FramePlacement` is a slot's class, style and `interactive`. The open App's title bar classes: `SESSION_BAR_CLASS` (the session's top bar) and `ADDRESS_PILL_CLASS` (the web viewer's address pill). The Apps page: `hiddenApps` (neither a card nor a tab), `appTriggers` (the triggers that call an App and the ones its events start), `backgroundSummary` (running, asleep, undeployed, external counts), `appSizeLabel` ("2 vCPU · 4 GB · 20 GB"), `DeployCommand` (`code`: a shell command with a copy button).

## `@kortix/ui/artifacts`

Source: `src/artifacts/index.ts`. Kortix Artifacts in any host: the frame policy and link parsing (server-safe), the pooled page frame, and the session views. Artifact frames share the `@kortix/ui/apps` frame pool; their keys start with `ARTIFACT_FRAME_PREFIX`.

Props: `ArtifactFrame`: `frameKey` (`artifactFrameKey(artifact, version)`), `src`, `title`, `preview` (no input), `className`. `ShowArtifactCard`: `url`, `fallback` (drawn when the viewer cannot open it). `ArtifactPanelPreview`: `url`, `onClose`.

```tsx
import { parseArtifactUrl } from '@kortix/ui/artifacts';
const artifact = parseArtifactUrl(url);
<a href={url}>{artifact ? `Artifact ${artifact.artifactId}` : url}</a>
```

Names: `ARTIFACT_FRAME_ALLOW`, `ARTIFACT_FRAME_PREFIX`, `ARTIFACT_IFRAME_SANDBOX`, `artifactFrameKey`, `parseArtifactUrl`, `printArtifact` (a doc's print view in a hidden frame: Export as PDF), `ArtifactFrame`, `ensureArtifactFrame`, `ArtifactPanelPreview`, `ShowArtifactCard`

## `@kortix/ui/composer`

Source: `src/session/composer/index.ts`. The message composer: drop-in inputs, chrome, tiptap editor parts and the send pipeline.

Mount: Inside a mounted session (`ComposerChatInput` also works on a workspace home, before a session exists).

Props: `ComposerChatInput`: `projectId`, `onSend(text, files, options, attachments)`, optional `sessionId`, `isBusy`, `disabled`, `placeholder`, `prefill`, slots (`aboveSlot`, `inputSlot`, `toolbarSlot`).

```tsx
import { KortixProjectProvider } from '@kortix/sdk/react';
import { SessionIdsProvider } from '@kortix/ui';
import { ComposerChatInput } from '@kortix/ui/composer';
<KortixProjectProvider projectId={projectId}>
  <SessionIdsProvider projectId={projectId}>
    <ComposerChatInput projectId={projectId} onSend={(text) => onAsk(text)} />
  </SessionIdsProvider>
</KortixProjectProvider>
```

Names: `ComposerAboveCard`, `ComposerCard`, `AgentSelector`, `agentDisplayLabel`, `captureAttachmentSubmission`, `runComposerSend`, `AttachmentSubmission`, `COMMAND_CHIP_ATTRIBUTE`, `COMMAND_CHIP_LABEL_ATTRIBUTE`, `COMMAND_CHIP_SELECTOR`, `COMMAND_CHIP_VALUE`, `draftWillRunCommand`, `planCommandAttachments`, `planUnresolvedCommandChip`, `readCommandChipLabel`, `COMPOSER_INPUT_SLOT_CLASS`, `COMPOSER_SHELL_CLASS`, `Composer`, `ComposerChatInput`, `ComposerOptions`, `ComposerDropZone`, `ComposerUnderbar`, `DraftScope`, `ComposerEditor`, `ComposerEditorHandle`, `baseExtensions`, `MentionChip`, `MentionNode`, `baseSuggestion`, `MenuController`, `ReasoningEffortSelector`, `SessionChatInput`, `SessionChatInputProps`, `useFirstPromptPreviewStore`, `useSessionComposerPrefillStore`, `createSubmitLatch`, `AttachedFile`

## `@kortix/ui/session`

Source: `src/session/index.ts`. The conversation: the drop-in thread, turns, tool rows, prompts, status, pickers, session operations.

Mount: Pass the `useSession(projectId, sessionId)` result: `<SessionThread session={session} />`. Importing the entry registers the built-in tool rows.

Props:
- `SessionThread`: `session` (required), `hideHeader`, `readOnly`, `composerPlaceholder`, `quote`, `firstPrompt`, `density`, `className`. Without a side panel on the page, file and preview opens show in a dialog. `firstPrompt`: the prompt of a session the host just created; the thread shows it, with the agent's Thinking row, while the computer boots, then hands it to the transcript. `density="compact"`: tighter conversation gutters for a narrow column, such as a side sheet; the composer keeps its own.
- `ToolRegistry.register(name, Row)`: `Row` gets `ToolProps` (`call`: `name`, `input`, `status`, `result`); `BasicTool` draws the standard row.
- `ModelSelector`, `AgentSelector`: the composer's model and agent pickers. They are controlled (`models`/`agents`, the selection, `onSelect`), so a form outside a session uses them too.

```tsx
import { useSession } from '@kortix/sdk/react';
import { SessionThread } from '@kortix/ui/session';
<SessionThread session={useSession(projectId, sessionId)} hideHeader className="h-dvh" />
```

Names: `SchedulingPauseNotice`, `SessionSchedulingPauseCard`, `SessionSchedulingPauseCardProps`, `schedulingPauseNotice`, `SessionThread`, `SessionThreadProps`, `UserMessage`, `ThrottledMarkdown`, `UnifiedMarkdown`, `UnifiedMarkdownProps`, `ToolPartRenderer`, `ToolRegistry`, `BasicToolProps`, `ToolComponent`, `ToolProps`, `BasicTool`, `GenericTool`, `SessionChatInput`, `SessionChatInputProps`, `AgentSelector`, `ModelSelector`, `ModelSelectorProps`, `ModelReasoningControls`, `SessionPermissionPrompt`, `QuestionPrompt`, `QuestionPromptHandle`, `TurnErrorDisplay`, `SessionBusyIndicator`, `SessionStartingLoader`, `SessionStatus`, `UNTITLED_SESSION_LABEL`, `getSessionDisplayTitle`, `groupChangeRequestsBySession`, `hasSessionAwaitingTitle`, `isAwaitingTitle`, `projectSessionsRefetchInterval`, `resolveSessionListViewState`, `sessionLastActivityAt`, `sessionTitleHasLanded`, `shortRelative`, `sortSessionsByLastActivity`, `starterSectionOf`, `SessionDeleteModal`, `isLegacyMigratedSession`, `matchesSourceFilters`, `matchesStatusFilters`, `sessionDisplayLabel`, `sessionSource`, `SessionSourceFilter`, `useRenameSession`, `useSessionListActions`, `CompactModal`, `ProviderFailureRecovery`, `useModelConnectionGate`, `ApprovalAgentContext`, `ApprovalDecisionActions`, `ApprovalParameters`, `approvalReviewable`, `useApprovalWaitingText`, `SessionApprovalNotice`, `createScopedSession`, `SandboxLoadingBoundary`, `SessionNoticeBanner`, `SessionConnectingBanner`, `ChatMinimap`, `SessionChat`, `useAgentRunLayout`, `AgentRunLayout`, `AgentRunRowProps`, `SessionTurn`, `TranscriptTurnRow`, `TurnAssistantBlock`, `ToolSurfaceContext`, `partOutcome`, `ToolOutcomeContext`, `ToolOutputFallback`, `ServicePreviewActions`, `ServicePreviewState`, `ServicePreviewViewport`, `ToolActivateContext`, `TurnLiveContext`, `ActivityBurst`, `PlanCard`, `TurnViewport`, `ATTACHMENT_TILE_CAP`, `BUBBLE_SURFACE`, `ChannelOrigin`, `UserMessageBubble`, `mergeSentAttachments`, `normalizeAttachments`, `planAttachmentGrid`, `ChannelMessage`, `NormalizedAttachment`

## `@kortix/ui/session-panel`

Source: `src/session/panel/index.ts`. The session side panel: provider, panel bodies, files, changes and audit views, run read models.

Mount: Inside `SessionPanelProvider` (`sessionId`, `projectId`, `projectSessionId`).

Props: `SessionPanelProvider`: `sessionId` (runtime id), `projectId`, `projectSessionId`, `isSessionBusy`. `ActionPanel` takes none. `openSessionQuickView(view, source, target?)` opens a view (`browser`, `terminal`, `files`, `audit`, `reminders`, `desktop`) in the panel; with no panel mounted, `SessionThread` shows it in a dialog.

```tsx
import { ActionPanel, SessionPanelProvider } from '@kortix/ui/session-panel';
<SessionPanelProvider sessionId={runtimeSessionId} projectId={projectId} projectSessionId={sessionId}>
  <ActionPanel />
</SessionPanelProvider>
```

Names: `ActionPanel`, `AdvancedPanel`, `DiffDialog`, `EasyPanel`, `openSessionQuickView`, `SessionAudit`, `useSessionAudit`, `SessionFiles`, `SessionChanges`, `SessionPanelContext`, `SessionPanelProvider`, `useOptionalSessionPanel`, `SessionPanelValue`, `collectAllToolCalls`, `latestRunMessages`, `deriveRunOutcome`

## `@kortix/ui/workspace`

Source: `src/workspace/index.ts`. `PROJECT_PAGE_HEADER_CLASS` is the shared workspace page-header class. Composed workspace screens: session workspace, workspace sidebar, sessions list, workspace home, permission and route helpers.

Mount: `SessionWorkspace` takes `session` (the `useSession` result): the thread plus the resizable side panel. `children` replaces the thread. `SessionLayout` is the same layout with explicit ids (`sessionId` = runtime id, `projectId`, `projectSessionId`, `bootStage`, `transient`) and the thread as `children`. Workspace screens take `projectId`; `ProjectSessionList` mounts inside a `SidebarProvider`. `ProjectHome` sends by itself (`useProjectHomeSend`: create the session with the prompt, open it); `beforeSend` gates it, `onSend` replaces it.

`AgentChatView` composes `SpaceView` for `agentName`; it accepts the remaining `SpaceViewProps` except target, composer, headerActions and detailsBody.

Props:
- `SessionWorkspace`: `session` (the `useSession` result, required), `children` (replaces the thread), `hideHeader`, `readOnly`, `className`.
- `SessionLayout`: `sessionId` (runtime id), `projectId`, `projectSessionId`, `children` (the thread), `bootStage`, `transient`.
- `ProjectHome`: `projectId`; `beforeSend` (runs first, throw to refuse); `onSend` + `busy` (replace the send); `onboarding` (opt in: a workspace not yet onboarded opens on the onboarding chat and sends "Onboard me" once a model is usable).
- `useProjectHomeSend(projectId, { beforeSend })` returns `{ send, sending }`.
- `ProjectSessionList`, `ProjectSessionsView`, `ProjectFilesView`: `projectId`. `ProjectSidebar`: `projectId`, `menu`, `onOpenSearch` (the header shows Search only with it); its Files, Apps and Customize rows read `projectId`, not the route.

```tsx
import { useSession } from '@kortix/sdk/react';
import { SidebarProvider } from '@kortix/ui/sidebar';
import { ProjectHome, ProjectSessionList, SessionWorkspace } from '@kortix/ui/workspace';
// Separate screens:
<SessionWorkspace session={useSession(projectId, sessionId)} />
<ProjectHome projectId={projectId} beforeSend={async () => {}} />
<SidebarProvider><ProjectSessionList projectId={projectId} /></SidebarProvider>
```

Goals (behind the `goals` flag): `GoalStatusBadge` (a goal's status), `GoalHealthDot` (green running, orange needs attention, grey closed), `useGoalIssueText` (one sentence per health issue), `goalProgress` (met and total criteria), `goalOpenAsks` (asks waiting on a person), `goalNeedsYou` (an open ask or a health issue), `formatGoalTime` (the reminders time format), `goalHref` (the goal's page, or null), `useGoalClock` (the current time, re-read every 30 s), `goalNeedsAttention` (a health issue no person was asked about), `goalLastWake` (when the goal last woke), `goalAssignedTo` (the goal is for this person), `useGoalPerson` (who a goal is for, by name), `useStartGoal` (starts a goal: a session that writes GOAL.md), `goalPaused` (the goal is paused), `useGoalStateText` (a goal state's label), `goalIconState` and `goalStatusIconState` (the `GoalIconState` of a goal or a status), `GoalStatusIcon` (that state's icon), `GoalCriteriaProgress` (met criteria, optionally as a ring), `GoalPersonChip` (the person a goal is for), `goalNextWake` (when the goal wakes next, or null while paused or waiting), `useGoalBlockedNextStep` (the next step a person takes for a blocked goal), `goalCriteriaStatus` (criteria reported met, verified by the verifier, and the total).

Channels and memory (behind the `chat` flag): `SpaceView` (`projectId`, `target`: a `SpaceTarget`, `{ kind: 'channel', slug }` or `{ kind: 'dm', agentName }`; `beforeSend`; `renderFolder` draws a `SpaceFolder`, one space's Files tab, whose entries are `SpaceFile`s; `isHtmlPath` says a tab's file opens as a page; `renderApps`) is a channel or DM page with its threads, files, memory, apps, links and triggers. `ChannelGlyph` (`visibility`) is `#` or a lock. `agentLabel` (`name`) is an agent's display name. `MemoryView` (`projectId`, `layerKey`: `company` or a space id, `place`) is one memory layer's pages; `CompanyMemoryPage` (`projectId`) is the workspace's Company memory. `useMemoryPageHref` (`projectId`) returns `(layer: MemoryLayerRef, pageId) => href | null`: the page's link, null when the host serves no such page.

Spaces (Work in progress, behind the `chat` flag; a space is a channel declared in kortix.yaml `spaces:`): `SPACES_FLAG` is that flag key. `useSpacesEnabled` (`projectId`) is true only while it is on. `spaceScope` (`items`, `config`, `enabled`, `bindingOf`) returns `{ spaces, groups, spaceOf }` for a list page; off, it offers no spaces and every item is workspace-wide. `useActiveSpace` (`projectId`) is the viewer's active space and its setter; off, it reads `null`. `useSpaceFilter` (`projectId`) is a list page's space filter value and setter; off, it is always `ALL_SPACES`. `SpaceFilterTabs` (`spaces`, `groups`, `value`, `onValueChange`) is the filter, and renders nothing without spaces. `spaceFilterLabel` (`value`, `spaces`, `projectWide`) names a filter value for an empty state.

Names: `SpaceView`, `SpaceViewProps`, `SpaceTarget`, `SpaceFolder`, `ChannelGlyph`, `agentLabel`, `MemoryView`, `MemoryViewProps`, `CompanyMemoryPage`, `MemoryLayerRef`, `useMemoryPageHref`, `ProjectPageHeader`, `PROJECT_PAGE_HEADER_CLASS`, `useCapabilityAccess`, `useProjectNavRows`, `SidebarToggle`, `activeCapabilityTab`, `agentHref`, `capabilityTabHref`, `channelsHref`, `remindersHref`, `reviewHref`, `CUSTOMIZE_SECTION_ACCESS`, `CUSTOMIZE_SECTION_GATE_ACTIONS`, `PROJECT_ACTIONS`, `isCustomizeSectionVisible`, `CustomizeSection`, `ProjectAction`, `usePermission`, `usePermissions`, `usePermissionsFor`, `PROJECT_PAGE_ACTIONS`, `useProjectCan`, `useProjectCans`, `useProjectPageCans`, `CanResult`, `formatFireTime`, `nearestFire`, `reminderTitle`, `scheduleLabel`, `ProjectHomeWallpaper`, `ProjectHomeWelcomeBody`, `InstantSessionShell`, `ProjectFilesView`, `ProjectHome`, `ProjectHomeSendOptions`, `useProjectHomeSend`, `UseProjectHomeSendOptions`, `SavedSessionSkeleton`, `SessionLayout`, `SessionWorkspace`, `SessionLayoutProps`, `SessionWorkspaceProps`, `ProjectSessionsView`, `ProjectSessionList`, `ProjectSidebar`, `ShareSessionModal`

## `@kortix/ui/access`

Source: `src/access/index.ts`. Sharing and roles: access dialog, rows, role select, principal picker.

Mount: Takes the resource and its principals as props.

Props: `AccessDialog`: `open`, `onOpenChange`, `accountId`, `scope`, `mode`. `AccessRow`: `title`, `meta`, `leading`, `trailing`, `actions`, `onClick`. `RoleSelect`: `scope`, `accountId`, `value`, `onChange`.

```tsx
import { AccessRow } from '@kortix/ui/access';
<AccessRow title={name} meta={role} />
```

Names: `AccessDialog`, `AccessRow`, `PrincipalPicker`, `RoleSelect`

## `@kortix/ui/customize`

Source: `src/customize/index.ts`. Workspace configuration pages: connectors, agents, triggers, secrets, models, skills, settings.

Mount: Each page takes `projectId`.

Props: every page takes `projectId`; `AgentPage` also takes `agentName`.

```tsx
import { ConnectorsPage, SecretsPage } from '@kortix/ui/customize';
<><ConnectorsPage projectId={projectId} /><SecretsPage projectId={projectId} /></>
```

Names: `AgentPage`, `AgentsPage`, `ConnectorsPage`, `ModelsPage`, `ProjectSettingsPage`, `SecretsPage`, `CapabilityPageShell`, `SkillsPage`, `TriggersPage`
