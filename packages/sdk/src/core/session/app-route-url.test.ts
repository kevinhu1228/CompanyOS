import { describe, expect, test } from 'bun:test';
import { isAppRouteUrl } from './url';

describe('isAppRouteUrl', () => {
  test('a workspace page of the local web app is an app route, not a sandbox port to proxy', () => {
    // A Bot links an artifact as the web app's own URL; on a local stack the app is on localhost.
    expect(isAppRouteUrl('http://localhost:13200/workspaces/ws_1/artifacts/a_1')).toBe(true);
    expect(isAppRouteUrl('http://localhost:3000/workspaces/ws_1/bot/b_1')).toBe(true);
    expect(isAppRouteUrl('http://127.0.0.1:3000/workspaces')).toBe(true);
  });

  test('a dev server the agent runs stays a sandbox URL', () => {
    expect(isAppRouteUrl('http://localhost:5173/')).toBe(false);
    expect(isAppRouteUrl('http://localhost:3000/pricing')).toBe(false);
    expect(isAppRouteUrl('https://example.com/workspaces/x')).toBe(false);
  });
});
