/**
 * @kortix/ui/apps — Live App frames, the frame pool and the App view model.
 */
export {
  AppPreview,
  AppPreviewOverlay,
  PREVIEW_SPINNER_DELAY_MS,
  PREVIEW_TILE_ASPECT,
  PREVIEW_VIEWPORT_HEIGHT,
  PREVIEW_VIEWPORT_WIDTH,
  framePlacement,
  previewScale,
  scheduleSlowPreview,
} from './app-preview';
export {
  claimFrame,
  ensureFrame,
  frameKey,
  framesKeepAlive,
  pruneFrames,
  reloadFrame,
  requestFrameFullscreen,
  restyleFrame,
  useFrameStatus,
  type FramePlacement,
} from './app-preview-pool';
export {
  ANONYMOUS_MODES,
  DEPLOYMENT_COPY,
  appCan,
  appCommand,
  appHost,
  appSizeLabel,
  DeployCommand,
  appStatus,
  appTabLabel,
  cardPreviewApp,
  childApps,
  deployNotice,
  gridApps,
  hiddenApps,
  appTriggers,
  backgroundSummary,
  localizedAppCopy,
} from './app-shared';
export { isKortixAppUrl } from './kortix-app-url';
// The web viewer's bar and address pill: the open App's title bar is built from them.
export { ADDRESS_PILL_CLASS, SESSION_BAR_CLASS } from '../internal/layout/panel-chrome';
