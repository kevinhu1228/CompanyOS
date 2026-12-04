/**
 * The small preview at the start of a Library row (KRTX-5421): the top of the
 * item's page, laid out at a desktop width and scaled into a 16:10 tile, as
 * web's gallery cards and the mobile Apps cards frame it.
 *
 * The tile always shows the item's kind glyph at the same size. The page
 * draws over it only once it has loaded and holds something
 * (`PREVIEW_CONTENT_JS`): an item with no page (a PDF, an App with no
 * preview), an empty page, a failed or slow load (`PREVIEW_TIMEOUT_MS`) or a
 * killed web process keeps the glyph. No broken image, no layout shift.
 *
 * Cost: the page mounts a frame only for rows on screen (`live`). At most
 * `PREVIEW_CONCURRENCY` frames load at once (`slots`); a frame that has drawn
 * gives its slot to the next row and stays while its row is on screen.
 *
 * An artifact page loads from its signed `view_url` as the viewer does
 * (`ArtifactWebView`): no Authorization header and only its own content
 * directory. An App loads through the same cached access session as its Apps
 * card.
 *
 * Cookies: on iOS an artifact preview is `incognito`, its own store. Android
 * has one process-wide store and `incognito` empties it on every mount
 * (react-native-webview calls `CookieManager.removeAllCookies`), which would
 * sign out every App WebView while the list scrolls. So on Android the page
 * shares the store and refuses third-party cookies; it still reaches no
 * Kortix cookie: the content server sends every page as a CSP sandbox (an
 * opaque origin on the API host, `artifacts/content-routes.ts`), and the API
 * host's one cookie, `__preview_session`, is HttpOnly, SameSite=Lax and
 * scoped to `/v1/p/`.
 */

import * as React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import type { App, Artifact } from '@kortix/sdk';
import { useAppAccess } from '@kortix/sdk/react';

import { Icon } from '@/components/ui/icon';
import {
  artifactContentPrefix,
  artifactPreviewUrl,
  decideArtifactNavigation,
} from '@/lib/artifacts/artifacts';
import type { AppIcon } from '@/lib/icons';
import {
  PREVIEW_ASPECT,
  PREVIEW_CONTENT_JS,
  PREVIEW_INJECTED_JS,
  PREVIEW_TIMEOUT_MS,
  allowPreviewNavigation,
  appPreviewState,
  previewKey,
  type PreviewSlots,
} from '@/lib/projects/app-preview';
import { decidePreviewNavigation } from '@/lib/utils/html-embed';
import { resolveLocalUrl } from '@/lib/utils/resolve-local-url';

const THUMBNAIL_WIDTH = 56;

/** One preview per saved state: an edit loads again (an App: per release, `previewKey`). */
const artifactPreviewKey = (artifact: Artifact) => `${artifact.artifact_id}:${artifact.updated_at}`;

interface PreviewProps {
  /** The row is on screen and its page is in front: a frame may mount. */
  live: boolean;
  /** Preview keys that drew nothing: those rows keep their glyph until a pull to refresh. */
  failed: ReadonlySet<string>;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}

export function ArtifactThumbnail({
  artifact,
  icon,
  live,
  failed,
  slots,
  onFail,
}: PreviewProps & { artifact: Artifact; icon: AppIcon }) {
  const url = artifactPreviewUrl(artifact);
  const key = artifactPreviewKey(artifact);
  return (
    <Tile icon={icon}>
      {live && url && !failed.has(key) ? (
        <ArtifactPreview key={key} id={key} url={url} slots={slots} onFail={onFail} />
      ) : null}
    </Tile>
  );
}

export function AppThumbnail({
  app,
  projectId,
  icon,
  live,
  failed,
  slots,
  onFail,
}: PreviewProps & { app: App; projectId: string; icon: AppIcon }) {
  const key = previewKey(app);
  return (
    <Tile icon={icon}>
      {live && appPreviewState(app) === 'live' && !failed.has(key) ? (
        <AppPreview
          key={key}
          id={key}
          app={app}
          projectId={projectId}
          slots={slots}
          onFail={onFail}
        />
      ) : null}
    </Tile>
  );
}

/** The fixed tile: the glyph, and the page over it once it has drawn. Decorative: the row names the item. */
function Tile({ icon, children }: { icon: AppIcon; children: React.ReactNode }) {
  return (
    <View
      testID="library-thumbnail"
      className="items-center justify-center overflow-hidden rounded-md bg-muted"
      style={{ width: THUMBNAIL_WIDTH, aspectRatio: PREVIEW_ASPECT }}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden>
      <Icon as={icon} size={18} className="text-muted-foreground" />
      {children}
    </View>
  );
}

/**
 * A load turn: the row waits for one of the page's slots, and gives it back
 * once its page has drawn (the frame stays) or when it leaves the screen.
 */
function useLoadTurn(slots: PreviewSlots, id: string) {
  const [drawn, setDrawn] = React.useState(false);
  React.useEffect(() => {
    if (drawn) return;
    slots.want(id);
    return () => slots.drop(id);
  }, [drawn, slots, id]);
  const granted = React.useSyncExternalStore(slots.subscribe, () => slots.granted(id));
  const onDrawn = React.useCallback(() => setDrawn(true), []);
  return { mayLoad: drawn || granted, onDrawn };
}

function ArtifactPreview({
  id,
  url,
  slots,
  onFail,
}: {
  id: string;
  url: string;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}) {
  const turn = useLoadTurn(slots, id);
  const fail = React.useCallback(() => onFail(id), [id, onFail]);
  if (!turn.mayLoad) return null;
  return <PreviewFrame url={resolveLocalUrl(url)} artifact onDrawn={turn.onDrawn} onFail={fail} />;
}

function AppPreview({
  id,
  app,
  projectId,
  slots,
  onFail,
}: {
  id: string;
  app: App;
  projectId: string;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}) {
  const turn = useLoadTurn(slots, id);
  const fail = React.useCallback(() => onFail(id), [id, onFail]);
  // The same cached access session the Apps card and web's card use.
  const access = useAppAccess(projectId, app.app_id, { policy: false, session: turn.mayLoad });
  const sessionFailed = turn.mayLoad && access.session.isError;
  React.useEffect(() => {
    if (sessionFailed) fail();
  }, [sessionFailed, fail]);
  const url = turn.mayLoad ? access.session.data?.url : undefined;
  return url ? (
    <PreviewFrame url={url} artifact={false} onDrawn={turn.onDrawn} onFail={fail} />
  ) : null;
}

/**
 * The page, scaled into the tile (`PREVIEW_INJECTED_JS`), taking no input.
 * Hidden until `PREVIEW_CONTENT_JS` reports content. After the first load no
 * top-frame navigation runs (`allowPreviewNavigation`).
 */
function PreviewFrame({
  url,
  artifact,
  onDrawn,
  onFail,
}: {
  url: string;
  artifact: boolean;
  onDrawn: () => void;
  onFail: () => void;
}) {
  // Read once: a refetched access session mints a new URL, and following it
  // would reload a preview that is already showing.
  const [source] = React.useState(() => ({ uri: url }));
  const prefix = artifact ? artifactContentPrefix(url) : null;
  const [shown, setShown] = React.useState(false);
  const shownRef = React.useRef(false);
  const loadedRef = React.useRef(false);
  const onFailRef = React.useRef(onFail);
  onFailRef.current = onFail;

  React.useEffect(() => {
    const timer = setTimeout(() => {
      if (!shownRef.current) onFailRef.current();
    }, PREVIEW_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);

  const failNow = () => onFailRef.current();
  // An artifact stays in its content directory; an App's first load follows
  // its access redirects. Nothing opens outside: a refused URL just stops.
  const allowed = (target: string, isTopFrame: boolean | undefined) =>
    (artifact
      ? !!prefix && decideArtifactNavigation(target, prefix, { isTopFrame }) === 'allow'
      : decidePreviewNavigation(target, { mode: 'browser' }) === 'allow') &&
    allowPreviewNavigation(loadedRef.current, isTopFrame);
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <WebView
        source={source}
        style={{ flex: 1, backgroundColor: 'transparent', opacity: shown ? 1 : 0 }}
        injectedJavaScriptBeforeContentLoaded={PREVIEW_INJECTED_JS}
        injectedJavaScript={PREVIEW_CONTENT_JS}
        onMessage={(event) => {
          if (shownRef.current) return;
          if (event.nativeEvent.data === 'empty') failNow();
          if (event.nativeEvent.data !== 'content') return;
          shownRef.current = true;
          setShown(true);
          onDrawn();
        }}
        javaScriptEnabled
        scalesPageToFit
        scrollEnabled={false}
        bounces={false}
        overScrollMode="never"
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        mediaPlaybackRequiresUserAction
        mediaCapturePermissionGrantType="deny"
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        allowsLinkPreview={false}
        textInteractionEnabled={false}
        geolocationEnabled={false}
        // Never `incognito` on Android: it empties the shared cookie store
        // (the file comment says why the page stays isolated without it).
        incognito={artifact && Platform.OS === 'ios'}
        thirdPartyCookiesEnabled={!artifact}
        // `*`: every navigation reaches the guard, not `Linking.openURL`.
        originWhitelist={['*']}
        onShouldStartLoadWithRequest={(request) => allowed(request.url, request.isTopFrame)}
        onLoad={() => {
          loadedRef.current = true;
        }}
        onError={failNow}
        onHttpError={failNow}
        onContentProcessDidTerminate={failNow}
        onRenderProcessGone={failNow}
      />
    </View>
  );
}
